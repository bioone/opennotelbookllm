//! A portable quiz keeps the question revisions that its attempts were based on.
use super::{
    model::{Answer, MAX_QUESTIONS, Question, normalize_answers, validate_questions},
    store::{
        AttemptResult, MAX_ATTEMPTS, MAX_QUESTIONS_BYTES, MAX_QUIZ_TITLE_CHARS, MAX_QUIZZES,
        MAX_REVISIONS, bounded_json, encode_questions, graded_result,
    },
    wrong::{self, ErrorNote, MAX_NOTE_CHARS, PracticeScope},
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
struct PortableNote {
    question_id: String,
    note: String,
    updated_at: String,
}

#[derive(Deserialize, Serialize)]
struct PortableHelp {
    question_id: String,
    kind: String,
    created_at: String,
}

fn is_false(value: &bool) -> bool {
    !*value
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
    // A restored attempt keeps its help history so 原答/复答/提示 stay separate;
    // legacy bundles did not carry this flag and stay unknown.
    #[serde(default, skip_serializing_if = "is_false")]
    help_tracked: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    help_steps: Vec<PortableHelp>,
    // Notes are mutable user data; carrying them keeps the book readable after
    // a restore instead of silently dropping the 错因 text.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    wrong_notes: Vec<PortableNote>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    practice: Option<PracticeScope>,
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
            // A note only exists on a collected error, but an answering
            // re-practice attempt legitimately carries its scope.
            if !attempt.wrong_notes.is_empty() {
                return Err(ApiError::validation("备份中的未交卷作答带有错题备注"));
            }
            if let Some(practice) = &attempt.practice {
                validate_practice(practice, questions)?;
            }
            validate_help(attempt, questions)?;
            Ok(())
        }
        "submitted" if attempt.version > 1 => {
            let expected = graded_result(questions, &attempt.answers)?;
            if attempt.correct != Some(expected.correct)
                || attempt.result.as_ref() != Some(&expected)
            {
                return Err(ApiError::validation(
                    "备份中的测验得分与固定版本的答案不一致",
                ));
            }
            for note in &attempt.wrong_notes {
                let collected = expected
                    .feedback
                    .iter()
                    .find(|feedback| feedback.question_id == note.question_id)
                    .ok_or_else(|| ApiError::validation("备份中的错题备注缺少对应题目"))?;
                if collected.correct
                    || note.note.trim().is_empty()
                    || note.note.contains('\0')
                    || note.note.chars().count() > MAX_NOTE_CHARS
                    || !valid_timestamp(&note.updated_at)
                {
                    return Err(ApiError::validation("备份中的错题备注无效"));
                }
            }
            if let Some(practice) = &attempt.practice {
                validate_practice(practice, questions)?;
                if practice.question_ids.iter().any(|question_id| {
                    !expected.feedback.iter().any(|feedback| {
                        &feedback.question_id == question_id && !feedback.correct
                    })
                }) {
                    return Err(ApiError::validation("备份中的再练一次包含非错题题目"));
                }
            }
            validate_help(attempt, questions)?;
            Ok(())
        }
        _ => Err(ApiError::validation("备份中的答题记录状态无效")),
    }
}

/// Help history is preserved only when the attempt says it tracked help, and
/// every step must name a question of the pinned revision.
fn validate_help(attempt: &PortableAttempt, questions: &[Question]) -> Result<()> {
    if !attempt.help_tracked {
        if !attempt.help_steps.is_empty() {
            return Err(ApiError::validation("备份中的提示记录缺少跟踪标记"));
        }
        return Ok(());
    }
    let mut seen = HashSet::new();
    for step in &attempt.help_steps {
        if !matches!(step.kind.as_str(), "hint" | "evidence" | "reasoning" | "answer")
            || !valid_timestamp(&step.created_at)
            || !questions.iter().any(|question| question.id == step.question_id)
            || !seen.insert((step.question_id.as_str(), step.kind.as_str()))
        {
            return Err(ApiError::validation("备份中的提示记录无效"));
        }
    }
    Ok(())
}

/// A re-practice scope must name questions of the pinned revision. When the
/// attempt is already graded the caller additionally requires every key to be
/// one of its collected errors.
fn validate_practice(practice: &PracticeScope, questions: &[Question]) -> Result<()> {
    if !valid_timestamp(&practice.created_at)
        || practice.question_ids.is_empty()
        || practice.question_ids.len() > MAX_QUESTIONS
        || practice.source_attempt_id.trim().is_empty()
    {
        return Err(ApiError::validation("备份中的再练一次范围无效"));
    }
    let mut seen = HashSet::new();
    if practice
        .question_ids
        .iter()
        .any(|id| !seen.insert(id.as_str()) || !questions.iter().any(|question| &question.id == id))
    {
        return Err(ApiError::validation("备份中的再练一次范围无效"));
    }
    Ok(())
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

fn read_help(db: &Connection, attempt_id: &str) -> Result<Vec<PortableHelp>> {
    let mut statement = db.prepare(
        "SELECT question_id,kind,created_at FROM quiz_attempt_help
         WHERE attempt_id=?1 ORDER BY created_at,rowid",
    )?;
    let rows = statement
        .query_map([attempt_id], |row| {
            Ok(PortableHelp {
                question_id: row.get(0)?,
                kind: row.get(1)?,
                created_at: row.get(2)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn read_attempts(db: &Connection, quiz_id: &str) -> Result<Vec<PortableAttempt>> {
    let mut statement = db.prepare(
        "SELECT id,revision,version,status,answers_json,result_json,answered,correct,updated_at,help_tracked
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
        let attempt_id: String = row.get(0)?;
        attempts.push(PortableAttempt {
            id: attempt_id.clone(),
            revision: row.get(1)?,
            version: row.get(2)?,
            status: row.get(3)?,
            answers: serde_json::from_str(&answers)?,
            result: result.as_deref().map(serde_json::from_str).transpose()?,
            answered: row.get(6)?,
            correct: row.get(7)?,
            updated_at: row.get(8)?,
            help_tracked: row.get::<_, i64>(9)? != 0,
            help_steps: read_help(db, &attempt_id)?,
            wrong_notes: wrong::notes_for_attempt(db, &attempt_id)?
                .into_iter()
                .map(|(question_id, ErrorNote { note, updated_at })| PortableNote {
                    question_id,
                    note,
                    updated_at,
                })
                .collect(),
            practice: wrong::read_practice(db, quiz_id, &attempt_id)?,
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
    let mut attempt_map = HashMap::new();
    let mut pending_practice = Vec::new();
    for entry in attempts {
        let old_id = required(entry, "id", 100)?;
        if !attempt_ids.insert(old_id.clone()) {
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
        let attempt_id = id();
        db.execute(
            "INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,result_json,answered,correct,help_tracked,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                attempt_id, quiz_id, attempt.revision, attempt.version, attempt.status,
                bounded_json(&attempt.answers)?, result, attempt.answered,
                attempt.correct, i64::from(attempt.help_tracked), attempt.updated_at,
            ],
        )?;
        for step in &attempt.help_steps {
            db.execute(
                "INSERT OR IGNORE INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES(?1,?2,?3,?4)",
                params![attempt_id, step.question_id, step.kind, step.created_at],
            )?;
        }
        for note in &attempt.wrong_notes {
            wrong::restore_note(db, &attempt_id, &note.question_id, &note.note, &note.updated_at)?;
        }
        if let Some(practice) = &attempt.practice {
            pending_practice.push((attempt_id.clone(), practice.clone()));
        }
        attempt_map.insert(old_id, attempt_id);
    }
    for (attempt_id, practice) in pending_practice {
        let source_attempt_id = attempt_map
            .get(&practice.source_attempt_id)
            .cloned()
            .ok_or_else(|| ApiError::validation("备份中的再练一次缺少来源作答"))?;
        wrong::write_practice(
            db,
            &quiz_id,
            &attempt_id,
            &PracticeScope {
                source_attempt_id,
                question_ids: practice.question_ids,
                created_at: practice.created_at,
            },
        )?;
    }
    Ok(quiz_id)
}
