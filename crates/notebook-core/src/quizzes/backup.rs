//! A portable quiz keeps the question revisions that its attempts were based on.
use super::{
    model::{Answer, Question, normalize_answers, validate_questions},
    store::{
        AttemptResult, MAX_ATTEMPTS, MAX_QUESTIONS_BYTES, MAX_QUIZ_TITLE_CHARS, MAX_QUIZZES,
        MAX_REVISIONS, bounded_json, encode_questions, graded_result,
    },
};
use crate::{
    ApiError, Result, id, required, retrieval,
    transfer::{export_source_citation, remap_source_citation},
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize)]
struct PortableRevision {
    revision: i64,
    questions: Vec<Question>,
    created_at: String,
}

#[derive(Deserialize, Serialize)]
struct PortableAttempt {
    id: String,
    revision: i64,
    version: i64,
    status: String,
    answers: Vec<Answer>,
    result: Option<AttemptResult>,
    answered: u32,
    correct: Option<u32>,
    updated_at: String,
}

fn decode<T: for<'de> Deserialize<'de>>(value: &Value) -> Result<T> {
    T::deserialize(value).map_err(|_| ApiError::validation("备份中的测验或答题记录格式无效"))
}

fn bounded_list<'a>(value: &'a Value, field: &str, max: usize) -> Result<&'a [Value]> {
    value[field]
        .as_array()
        .filter(|rows| rows.len() <= max)
        .map(Vec::as_slice)
        .ok_or_else(|| ApiError::validation(format!("备份中的测验 {field} 数量或格式无效")))
}

fn valid_timestamp(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= 100 && !value.contains('\0')
}

fn rewrite_questions(
    questions: &mut [Question],
    rewrite: &mut impl FnMut(&mut Value) -> Result<()>,
) -> Result<()> {
    for citation in questions.iter_mut().flat_map(|q| &mut q.citations) {
        rewrite(citation)?;
    }
    Ok(())
}

fn rewrite_result(
    result: &mut Option<AttemptResult>,
    rewrite: &mut impl FnMut(&mut Value) -> Result<()>,
) -> Result<()> {
    if let Some(result) = result {
        for citation in result
            .feedback
            .iter_mut()
            .flat_map(|row| &mut row.citations)
        {
            rewrite(citation)?;
        }
    }
    Ok(())
}

fn pinned_questions(revisions: &[PortableRevision], number: i64) -> Result<&[Question]> {
    revisions
        .iter()
        .find(|revision| revision.revision == number)
        .map(|revision| revision.questions.as_slice())
        .ok_or_else(|| ApiError::validation("备份中的答题记录缺少固定的测验版本"))
}

fn validate_attempt(attempt: &mut PortableAttempt, questions: &[Question]) -> Result<()> {
    if attempt.version < 1 || !valid_timestamp(&attempt.updated_at) {
        return Err(ApiError::validation("备份中的答题记录版本或更新时间无效"));
    }
    attempt.answers = normalize_answers(questions, std::mem::take(&mut attempt.answers))?;
    if attempt.answered as usize != attempt.answers.len() {
        return Err(ApiError::validation("备份中的已答题数与保存的答案不一致"));
    }
    match attempt.status.as_str() {
        "answering"
            if attempt.result.is_none()
                && attempt.correct.is_none()
                && (attempt.version > 1 || attempt.answers.is_empty()) =>
        {
            Ok(())
        }
        "submitted" if attempt.version > 1 => {
            let expected = graded_result(questions, &attempt.answers)?;
            if attempt.correct == Some(expected.correct)
                && attempt.result.as_ref() == Some(&expected)
            {
                return Ok(());
            }
            Err(ApiError::validation(
                "备份中的测验得分与固定版本的答案不一致",
            ))
        }
        _ => Err(ApiError::validation("备份中的答题记录状态无效")),
    }
}

fn read_revisions(db: &Connection, quiz_id: &str) -> Result<Vec<PortableRevision>> {
    let mut statement = db.prepare(
        "SELECT revision,questions_json,created_at FROM quiz_revisions
         WHERE quiz_id=?1 ORDER BY revision",
    )?;
    let mut rows = statement.query([quiz_id])?;
    let mut revisions = Vec::new();
    while let Some(row) = rows.next()? {
        let raw: String = row.get(1)?;
        if raw.len() > MAX_QUESTIONS_BYTES {
            return Err(ApiError::internal("测验题目超过可读取大小"));
        }
        let questions = serde_json::from_str::<Vec<Question>>(&raw)?;
        validate_questions(&questions)?;
        revisions.push(PortableRevision {
            revision: row.get(0)?,
            questions,
            created_at: row.get(2)?,
        });
    }
    Ok(revisions)
}

fn read_attempts(db: &Connection, quiz_id: &str) -> Result<Vec<PortableAttempt>> {
    let mut statement = db.prepare(
        "SELECT id,revision,version,status,answers_json,result_json,answered,correct,updated_at
         FROM quiz_attempts WHERE quiz_id=?1 ORDER BY rowid",
    )?;
    let mut rows = statement.query([quiz_id])?;
    let mut attempts = Vec::new();
    while let Some(row) = rows.next()? {
        let answers: String = row.get(4)?;
        let result: Option<String> = row.get(5)?;
        if answers.len() > MAX_QUESTIONS_BYTES
            || result
                .as_ref()
                .is_some_and(|raw| raw.len() > MAX_QUESTIONS_BYTES)
        {
            return Err(ApiError::internal("测验答题记录超过可读取大小"));
        }
        attempts.push(PortableAttempt {
            id: row.get(0)?,
            revision: row.get(1)?,
            version: row.get(2)?,
            status: row.get(3)?,
            answers: serde_json::from_str(&answers)?,
            result: result.as_deref().map(serde_json::from_str).transpose()?,
            answered: row.get(6)?,
            correct: row.get(7)?,
            updated_at: row.get(8)?,
        });
    }
    Ok(attempts)
}

pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT id,title,current_revision,updated_at FROM quizzes WHERE notebook_id=?1 ORDER BY rowid",
    )?;
    let mut rows = statement.query([notebook_id])?;
    let mut output = Vec::new();
    while let Some(row) = rows.next()? {
        let quiz_id: String = row.get(0)?;
        let mut revisions = read_revisions(db, &quiz_id)?;
        let mut attempts = read_attempts(db, &quiz_id)?;
        let mut rewrite = |citation: &mut Value| export_source_citation(db, notebook_id, citation);
        for attempt in &mut attempts {
            let questions = pinned_questions(&revisions, attempt.revision)?;
            validate_attempt(attempt, questions)?;
            rewrite_result(&mut attempt.result, &mut rewrite)?;
        }
        for revision in &mut revisions {
            rewrite_questions(&mut revision.questions, &mut rewrite)?;
        }
        output.push(json!({
            "id": quiz_id,
            "title": row.get::<_, String>(1)?,
            "current_revision": row.get::<_, i64>(2)?,
            "updated_at": row.get::<_, String>(3)?,
            "revisions": revisions,
            "attempts": attempts,
        }));
    }
    Ok(output)
}

pub(crate) fn import_from_bundle(
    db: &Connection,
    notebook_id: &str,
    items: &[Value],
    linked_sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
) -> Result<HashMap<String, String>> {
    if items.len() > MAX_QUIZZES {
        return Err(ApiError::validation("备份中的测验数量超出限制"));
    }
    let mut quiz_ids = HashMap::new();
    for entry in items {
        let old_id = required(entry, "id", 100)?;
        if quiz_ids.contains_key(&old_id) {
            return Err(ApiError::validation("备份中存在重复的测验 ID"));
        }
        let mut rewrite = |citation: &mut Value| {
            remap_source_citation(db, notebook_id, citation, linked_sources, chunks)
        };
        let new_id = import_quiz(db, notebook_id, entry, &mut rewrite)?;
        quiz_ids.insert(old_id, new_id);
    }
    Ok(quiz_ids)
}

fn import_quiz(
    db: &Connection,
    notebook_id: &str,
    entry: &Value,
    rewrite: &mut impl FnMut(&mut Value) -> Result<()>,
) -> Result<String> {
    let title = required(entry, "title", MAX_QUIZ_TITLE_CHARS)?;
    let updated_at = required(entry, "updated_at", 100)?;
    let revisions = bounded_list(entry, "revisions", MAX_REVISIONS)?;
    let current = entry["current_revision"]
        .as_i64()
        .filter(|number| *number > 0 && *number == revisions.len() as i64)
        .ok_or_else(|| ApiError::validation("备份中的测验版本编号无效"))?;
    let attempts = bounded_list(entry, "attempts", MAX_ATTEMPTS)?;
    let quiz_id = id();
    db.execute(
        "INSERT INTO quizzes(id,notebook_id,title,current_revision,updated_at)
         VALUES(?1,?2,?3,?4,?5)",
        params![quiz_id, notebook_id, title, current, updated_at],
    )?;
    let mut original_revisions = Vec::with_capacity(revisions.len());
    for (index, entry) in revisions.iter().enumerate() {
        let revision: PortableRevision = decode(entry)?;
        if revision.revision != (index + 1) as i64 || !valid_timestamp(&revision.created_at) {
            return Err(ApiError::validation("备份中的测验版本或创建时间无效"));
        }
        validate_questions(&revision.questions)?;
        let mut questions = revision.questions.clone();
        rewrite_questions(&mut questions, rewrite)?;
        let encoded = encode_questions(&questions)?;
        db.execute(
            "INSERT INTO quiz_revisions(quiz_id,revision,questions_json,question_count,created_at)
             VALUES(?1,?2,?3,?4,?5)",
            params![
                quiz_id,
                revision.revision,
                encoded,
                questions.len() as i64,
                revision.created_at
            ],
        )?;
        original_revisions.push(revision);
    }
    let mut attempt_ids = HashSet::new();
    let mut drafts = HashSet::new();
    for entry in attempts {
        if !attempt_ids.insert(required(entry, "id", 100)?) {
            return Err(ApiError::validation("备份中存在重复的答题记录 ID"));
        }
        let mut attempt: PortableAttempt = decode(entry)?;
        let questions = pinned_questions(&original_revisions, attempt.revision)?;
        validate_attempt(&mut attempt, questions)?;
        if attempt.status == "answering" && !drafts.insert(attempt.revision) {
            return Err(ApiError::validation(
                "备份中同一测验版本有多份进行中的答题记录",
            ));
        }
        rewrite_result(&mut attempt.result, rewrite)?;
        let result = attempt.result.as_ref().map(bounded_json).transpose()?;
        db.execute(
            "INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,result_json,answered,correct,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                id(), quiz_id, attempt.revision, attempt.version, attempt.status,
                bounded_json(&attempt.answers)?, result, attempt.answered,
                attempt.correct, attempt.updated_at,
            ],
        )?;
    }
    Ok(quiz_id)
}
