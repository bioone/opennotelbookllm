//! Durable quiz revisions, answering drafts and immutable submissions.
use super::{
    generation::{self, GeneratedQuiz},
    model::{self, Answer, GradedQuestion, PublicQuestion, Question},
    wrong,
};
use crate::{ApiError, Result, citation_resolve, id, jobs, now, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

pub(super) const MAX_QUIZZES: usize = 50;
pub(super) const MAX_REVISIONS: usize = 50;
pub(super) const MAX_ATTEMPTS: usize = 200;
pub(super) const MAX_QUESTIONS_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_QUIZ_TITLE_CHARS: usize = 200;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS quizzes(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            current_revision INTEGER NOT NULL CHECK(current_revision>0),
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_quizzes_notebook ON quizzes(notebook_id,updated_at,id);
         CREATE TABLE IF NOT EXISTS quiz_revisions(
            quiz_id TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL CHECK(revision>0),
            questions_json TEXT NOT NULL,
            question_count INTEGER NOT NULL CHECK(question_count>0),
            created_at TEXT NOT NULL,
            PRIMARY KEY(quiz_id,revision)
         );
         CREATE TABLE IF NOT EXISTS quiz_attempts(
            id TEXT PRIMARY KEY,
            quiz_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            version INTEGER NOT NULL CHECK(version>0),
            status TEXT NOT NULL CHECK(status IN ('answering','submitted')),
            answers_json TEXT NOT NULL,
            result_json TEXT,
            answered INTEGER NOT NULL CHECK(answered>=0),
            correct INTEGER CHECK(correct>=0),
            updated_at TEXT NOT NULL,
            FOREIGN KEY(quiz_id,revision) REFERENCES quiz_revisions(quiz_id,revision) ON DELETE CASCADE,
            CHECK((status='answering' AND result_json IS NULL AND correct IS NULL)
               OR (status='submitted' AND result_json IS NOT NULL AND correct IS NOT NULL))
         );
         CREATE INDEX IF NOT EXISTS idx_quiz_attempts_quiz ON quiz_attempts(quiz_id,updated_at,id);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_answering_revision
            ON quiz_attempts(quiz_id,revision) WHERE status='answering';
         UPDATE schema_meta SET version=30;",
    )?;
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct QuizSummary {
    id: String,
    notebook_id: String,
    pub(super) title: String,
    revision: i64,
    question_count: u32,
    updated_at: String,
}

#[derive(Serialize)]
pub(super) struct QuizDetail {
    #[serde(flatten)]
    quiz: QuizSummary,
    attempts: Vec<AttemptSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_plan: Option<Value>,
}

#[derive(Serialize)]
struct AttemptSummary {
    id: String,
    revision: i64,
    version: i64,
    status: String,
    answered: u32,
    total: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    correct: Option<u32>,
    updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AttemptResult {
    pub(super) correct: u32,
    pub(super) total: u32,
    pub(super) feedback: Vec<GradedQuestion>,
}

#[derive(Serialize)]
pub(super) struct AttemptDetail {
    #[serde(flatten)]
    attempt: AttemptSummary,
    quiz_id: String,
    notebook_id: String,
    questions: Vec<PublicQuestion>,
    answers: Vec<Answer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<AttemptResult>,
    /// Present only on a clearly-labeled 再练一次 attempt; it names the source
    /// attempt and the collected question keys it was started from.
    #[serde(skip_serializing_if = "Option::is_none")]
    practice: Option<wrong::PracticeScope>,
}

struct StoredAttempt {
    summary: AttemptSummary,
    answers: Vec<Answer>,
    result: Option<AttemptResult>,
    practice: Option<wrong::PracticeScope>,
}

impl StoredAttempt {
    fn detail(self, notebook_id: &str, quiz_id: &str, questions: &[Question]) -> AttemptDetail {
        AttemptDetail {
            attempt: self.summary,
            quiz_id: quiz_id.to_owned(),
            notebook_id: notebook_id.to_owned(),
            questions: model::public_questions(questions),
            answers: self.answers,
            result: self.result,
            practice: self.practice,
        }
    }
}

const QUIZZES: &str =
    "SELECT q.id,q.notebook_id,q.title,q.current_revision,r.question_count,q.updated_at
    FROM quizzes q JOIN quiz_revisions r ON r.quiz_id=q.id AND r.revision=q.current_revision
    WHERE q.notebook_id=?1";
const ATTEMPT_FIELDS: &str =
    "a.id,a.revision,a.version,a.status,a.answered,r.question_count,a.correct,a.updated_at";
const SCOPED_ATTEMPTS: &str = "FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
    JOIN quiz_revisions r ON r.quiz_id=a.quiz_id AND r.revision=a.revision
    WHERE q.notebook_id=?1 AND q.id=?2";

fn read_quiz(row: &Row<'_>) -> rusqlite::Result<QuizSummary> {
    Ok(QuizSummary {
        id: row.get(0)?,
        notebook_id: row.get(1)?,
        title: row.get(2)?,
        revision: row.get(3)?,
        question_count: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

fn read_attempt(row: &Row<'_>) -> rusqlite::Result<AttemptSummary> {
    Ok(AttemptSummary {
        id: row.get(0)?,
        revision: row.get(1)?,
        version: row.get(2)?,
        status: row.get(3)?,
        answered: row.get(4)?,
        total: row.get(5)?,
        correct: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn load_quiz(db: &Connection, notebook_id: &str, quiz_id: &str) -> Result<QuizSummary> {
    db.query_row(
        &format!("{QUIZZES} AND q.id=?2"),
        params![notebook_id, quiz_id],
        read_quiz,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("测验"))
}

pub(crate) fn list_for_notebook(db: &Connection, notebook_id: &str) -> Result<Vec<QuizSummary>> {
    let mut stmt = db.prepare(&format!("{QUIZZES} ORDER BY q.updated_at DESC,q.id"))?;
    Ok(stmt
        .query_map([notebook_id], read_quiz)?
        .collect::<std::result::Result<_, _>>()?)
}

pub(super) fn checked_list(db: &Connection, notebook_id: &str) -> Result<Vec<QuizSummary>> {
    store::notebook(db, notebook_id)?;
    list_for_notebook(db, notebook_id)
}

fn load_detail(db: &Connection, notebook_id: &str, quiz_id: &str) -> Result<QuizDetail> {
    let quiz = load_quiz(db, notebook_id, quiz_id)?;
    let mut stmt = db.prepare(&format!(
        "SELECT {ATTEMPT_FIELDS} {SCOPED_ATTEMPTS} ORDER BY a.updated_at DESC,a.id"
    ))?;
    let attempts = stmt
        .query_map(params![notebook_id, quiz_id], read_attempt)?
        .collect::<std::result::Result<_, _>>()?;
    let plan: Option<String> = db.query_row(
        "SELECT context_plan_json FROM quiz_revisions WHERE quiz_id=?1 AND revision=?2",
        params![quiz_id, quiz.revision],
        |row| row.get(0),
    )?;
    Ok(QuizDetail {
        quiz,
        attempts,
        context_plan: plan.as_deref().map(serde_json::from_str).transpose()?,
    })
}

pub(super) fn detail(db: &Connection, notebook_id: &str, quiz_id: &str) -> Result<QuizDetail> {
    let tx = db.unchecked_transaction()?;
    load_detail(&tx, notebook_id, quiz_id)
}

pub(super) fn ensure_capacity(db: &Connection, notebook_id: &str) -> Result<()> {
    store::notebook(db, notebook_id)?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM quizzes WHERE notebook_id=?1",
        [notebook_id],
        |row| row.get(0),
    )?;
    if count >= MAX_QUIZZES as i64 {
        return Err(ApiError::validation("这个笔记本已达到 50 份测验"));
    }
    Ok(())
}

pub(super) fn encode_questions(questions: &[Question]) -> Result<String> {
    model::validate_questions(questions)?;
    bounded_json(questions)
}

pub(super) fn bounded_json<T: Serialize + ?Sized>(value: &T) -> Result<String> {
    let encoded = serde_json::to_string(value)?;
    if encoded.len() > MAX_QUESTIONS_BYTES {
        return Err(ApiError::validation("测验内容超出存储上限"));
    }
    Ok(encoded)
}

fn from_saved_json<T: serde::de::DeserializeOwned>(encoded: &str) -> Result<T> {
    if encoded.len() > MAX_QUESTIONS_BYTES {
        return Err(ApiError::internal("已保存的测验内容超出读取上限"));
    }
    Ok(serde_json::from_str(encoded)?)
}

pub(super) fn load_questions(db: &Connection, quiz_id: &str, revision: i64) -> Result<Vec<Question>> {
    let (encoded, total): (String, u32) = db
        .query_row(
            "SELECT questions_json,question_count FROM quiz_revisions WHERE quiz_id=?1 AND revision=?2",
            params![quiz_id, revision],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("测验修订"))?;
    let questions: Vec<Question> = from_saved_json(&encoded)?;
    if questions.len() != total as usize {
        return Err(ApiError::internal("题目数量与测验修订不符"));
    }
    model::validate_questions(&questions)?;
    Ok(questions)
}

fn write_revision(
    db: &Connection,
    quiz_id: &str,
    revision: i64,
    generated: &GeneratedQuiz,
    timestamp: &str,
) -> Result<()> {
    db.execute(
        "INSERT INTO quiz_revisions(quiz_id,revision,questions_json,question_count,created_at,context_plan_json)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            quiz_id,
            revision,
            encode_questions(&generated.questions)?,
            generated.questions.len() as u32,
            timestamp,
            generated.evidence.context_plan.to_string()
        ],
    )?;
    Ok(())
}

pub(super) fn create(
    db: &mut Connection,
    notebook_id: &str,
    title: &str,
    generated: GeneratedQuiz,
    ticket: &crate::studio_jobs::Ticket,
) -> Result<QuizDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_capacity(&tx, notebook_id)?;
    generation::verify_sources(&tx, notebook_id, &generated)?;
    let quiz_id = id();
    let timestamp = now();
    tx.execute(
        "INSERT INTO quizzes(id,notebook_id,title,current_revision,updated_at) VALUES(?1,?2,?3,1,?4)",
        params![quiz_id, notebook_id, title, timestamp],
    )?;
    write_revision(&tx, &quiz_id, 1, &generated, &timestamp)?;
    store::touch(&tx, notebook_id)?;
    let detail = load_detail(&tx, notebook_id, &quiz_id)?;
    ticket.publish(&tx, &quiz_id, Some("1"))?;
    tx.commit()?;
    Ok(detail)
}

fn revision_conflict() -> ApiError {
    jobs::conflict("测验已更新，请重新载入后再生成")
}

pub(super) fn regeneration_base(
    db: &Connection,
    notebook_id: &str,
    quiz_id: &str,
    base_revision: i64,
) -> Result<QuizSummary> {
    let quiz = load_quiz(db, notebook_id, quiz_id)?;
    if quiz.revision != base_revision {
        return Err(revision_conflict());
    }
    if quiz.revision >= MAX_REVISIONS as i64 {
        return Err(ApiError::validation("测验已达到 50 个修订，请新建一份测验"));
    }
    Ok(quiz)
}

pub(super) fn regenerate(
    db: &mut Connection,
    notebook_id: &str,
    quiz_id: &str,
    base_revision: i64,
    generated: GeneratedQuiz,
    ticket: &crate::studio_jobs::Ticket,
) -> Result<QuizDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let quiz = regeneration_base(&tx, notebook_id, quiz_id, base_revision)?;
    generation::verify_sources(&tx, notebook_id, &generated)?;
    let next = quiz.revision + 1;
    let timestamp = now();
    write_revision(&tx, quiz_id, next, &generated, &timestamp)?;
    let changed = tx.execute(
        "UPDATE quizzes SET current_revision=?1,updated_at=?2
         WHERE notebook_id=?3 AND id=?4 AND current_revision=?5",
        params![next, timestamp, notebook_id, quiz_id, base_revision],
    )?;
    if changed != 1 {
        return Err(revision_conflict());
    }
    store::touch(&tx, notebook_id)?;
    let detail = load_detail(&tx, notebook_id, quiz_id)?;
    ticket.publish(&tx, quiz_id, Some(&next.to_string()))?;
    tx.commit()?;
    Ok(detail)
}

fn load_attempt(
    db: &Connection,
    notebook_id: &str,
    quiz_id: &str,
    attempt_id: &str,
) -> Result<StoredAttempt> {
    let (summary, answers, result): (AttemptSummary, String, Option<String>) = db
        .query_row(
            &format!(
                "SELECT {ATTEMPT_FIELDS},a.answers_json,a.result_json {SCOPED_ATTEMPTS} AND a.id=?3"
            ),
            params![notebook_id, quiz_id, attempt_id],
            |row| Ok((read_attempt(row)?, row.get(8)?, row.get(9)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作答记录"))?;
    let answers: Vec<Answer> = from_saved_json(&answers)?;
    let result: Option<AttemptResult> = result.as_deref().map(from_saved_json).transpose()?;
    if summary.answered as usize != answers.len()
        || summary.answered > summary.total
        || (summary.status == "submitted") != result.is_some()
        || summary.correct != result.as_ref().map(|result| result.correct)
        || result.as_ref().is_some_and(|result| {
            result.total != summary.total
                || result.feedback.len() != summary.total as usize
                || result.correct > summary.answered
        })
    {
        return Err(ApiError::internal("已保存的作答与评分记录不一致"));
    }
    let practice = wrong::read_practice(db, quiz_id, attempt_id)?;
    Ok(StoredAttempt {
        summary,
        answers,
        result,
        practice,
    })
}

/// Start a fresh attempt, or return the one already being answered. A
/// 再练一次 request carries the collected question keys; the first window to
/// start the attempt writes the scope and every later window reads it back, so
/// two windows can never advance or relabel the same attempt twice.
pub(super) fn start_attempt(
    db: &mut Connection,
    notebook_id: &str,
    quiz_id: &str,
    practice: Option<(String, Vec<String>)>,
) -> Result<AttemptDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let quiz = load_quiz(&tx, notebook_id, quiz_id)?;
    let questions = load_questions(&tx, quiz_id, quiz.revision)?;
    let practice = match practice {
        Some((source_attempt_id, question_ids)) => {
            let scope = wrong::practice_scope(
                &tx,
                notebook_id,
                quiz_id,
                &source_attempt_id,
                &question_ids,
            )?;
            // Question ids belong to one revision; a regenerated quiz has a new
            // set, so the collected keys cannot silently point at new questions.
            if scope
                .question_ids
                .iter()
                .any(|id| !questions.iter().any(|question| &question.id == id))
            {
                return Err(jobs::conflict("测验已更新，请从当前版本重新练习"));
            }
            Some(scope)
        }
        None => None,
    };
    let active: Option<String> = tx
        .query_row(
            "SELECT id FROM quiz_attempts WHERE quiz_id=?1 AND revision=?2 AND status='answering'
         ORDER BY updated_at DESC,id LIMIT 1",
            params![quiz_id, quiz.revision],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(active) = active {
        let mut attempt = load_attempt(&tx, notebook_id, quiz_id, &active)?;
        // A draft that already holds answers keeps its own identity; only a
        // fresh, unanswered attempt can be labeled as this re-practice.
        if let Some(scope) = practice {
            if attempt.practice.is_none() && attempt.summary.answered == 0 {
                wrong::write_practice(&tx, quiz_id, &active, &scope)?;
                attempt.practice = Some(scope);
            }
        }
        return Ok(attempt.detail(notebook_id, quiz_id, &questions));
    }
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM quiz_attempts WHERE quiz_id=?1",
        [quiz_id],
        |row| row.get(0),
    )?;
    if count >= MAX_ATTEMPTS as i64 {
        return Err(ApiError::validation(
            "这份测验已达到 200 次作答，请新建测验",
        ));
    }
    let attempt_id = id();
    tx.execute(
        "INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,result_json,answered,correct,help_tracked,updated_at)
         VALUES(?1,?2,?3,1,'answering','[]',NULL,0,NULL,1,?4)",
        params![attempt_id, quiz_id, quiz.revision, now()],
    )?;
    if let Some(scope) = &practice {
        wrong::write_practice(&tx, quiz_id, &attempt_id, scope)?;
    }
    let detail = load_attempt(&tx, notebook_id, quiz_id, &attempt_id)?.detail(
        notebook_id,
        quiz_id,
        &questions,
    );
    tx.commit()?;
    Ok(detail)
}

pub(super) fn attempt_detail(
    db: &Connection,
    notebook_id: &str,
    quiz_id: &str,
    attempt_id: &str,
) -> Result<AttemptDetail> {
    let tx = db.unchecked_transaction()?;
    let attempt = load_attempt(&tx, notebook_id, quiz_id, attempt_id)?;
    let questions = load_questions(&tx, quiz_id, attempt.summary.revision)?;
    Ok(attempt.detail(notebook_id, quiz_id, &questions))
}

fn attempt_conflict() -> ApiError {
    jobs::conflict("作答记录已更新，请重新载入后再保存")
}

/// Record one reveal for a question of one attempt. `hint` is the bounded
/// first step; `evidence` and `reasoning` are the progressive steps two and
/// three and return their payload only after the reveal is stored; `answer`
/// stays accepted for callers that tracked it before the steps existed.
/// Evidence binding later trusts only these server-side records, never client
/// state.
pub(super) fn record_help(
    db: &mut Connection,
    notebook_id: &str,
    quiz_id: &str,
    attempt_id: &str,
    question_id: &str,
    kind: &str,
) -> Result<Value> {
    if !matches!(kind, "hint" | "evidence" | "reasoning" | "answer") {
        return Err(ApiError::validation(
            "帮助类型只能是 hint、evidence、reasoning 或 answer",
        ));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row: Option<(String, i64)> = tx
        .query_row(
            "SELECT a.status,a.revision FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
             WHERE a.id=?1 AND a.quiz_id=?2 AND q.notebook_id=?3",
            params![attempt_id, quiz_id, notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (status, revision) = row.ok_or_else(|| ApiError::missing("作答"))?;
    if status != "answering" {
        return Err(ApiError::validation("只有进行中的作答可以记录提示"));
    }
    let questions = load_questions(&tx, quiz_id, revision)?;
    let question = questions
        .iter()
        .find(|question| question.id == question_id)
        .ok_or_else(|| ApiError::missing("题目"))?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES(?1,?2,?3,?4)",
        params![attempt_id, question_id, kind, now()],
    )?;
    tx.commit()?;
    let mut payload = json!({
        "attempt_id": attempt_id,
        "question_id": question_id,
        "kind": kind,
        "recorded": inserted == 1,
    });
    match kind {
        "evidence" => payload["evidence"] = json!(question.citations),
        "reasoning" => payload["explanation"] = json!(question.explanation),
        _ => {}
    }
    Ok(payload)
}

pub(super) fn graded_result(questions: &[Question], answers: &[Answer]) -> Result<AttemptResult> {
    let feedback = model::grade(questions, answers)?;
    let correct = feedback.iter().filter(|item| item.correct).count() as u32;
    if feedback.len() != questions.len() || correct as usize > answers.len() {
        return Err(ApiError::internal("判分结果与作答记录不一致"));
    }
    Ok(AttemptResult {
        correct,
        total: questions.len() as u32,
        feedback,
    })
}

fn write_attempt(
    db: &Connection,
    attempt: &mut StoredAttempt,
    answers: Vec<Answer>,
    result: Option<AttemptResult>,
) -> Result<()> {
    let answering_version = attempt.summary.version;
    let version = answering_version
        .checked_add(1)
        .ok_or_else(|| ApiError::validation("作答版本已达到上限"))?;
    let status = if result.is_some() {
        "submitted"
    } else {
        "answering"
    };
    let answered = answers.len() as u32;
    let correct = result.as_ref().map(|result| result.correct);
    let updated_at = now();
    let changed = db.execute(
        "UPDATE quiz_attempts SET version=?1,status=?2,answers_json=?3,result_json=?4,answered=?5,
            correct=?6,updated_at=?7 WHERE id=?8 AND version=?9 AND status='answering'",
        params![
            version,
            status,
            bounded_json(&answers)?,
            result.as_ref().map(bounded_json).transpose()?,
            answered,
            correct,
            updated_at,
            attempt.summary.id,
            answering_version,
        ],
    )?;
    if changed != 1 {
        return Err(attempt_conflict());
    }
    attempt.summary.version = version;
    attempt.summary.status = status.into();
    attempt.summary.answered = answered;
    attempt.summary.correct = correct;
    attempt.summary.updated_at = updated_at;
    attempt.answers = answers;
    attempt.result = result;
    Ok(())
}

pub(super) enum SaveMode {
    Draft,
    Submit,
}

pub(super) fn save_answers(
    db: &mut Connection,
    notebook_id: &str,
    quiz_id: &str,
    attempt_id: &str,
    base_version: i64,
    answers: Vec<Answer>,
    mode: SaveMode,
) -> Result<AttemptDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut attempt = load_attempt(&tx, notebook_id, quiz_id, attempt_id)?;
    let questions = load_questions(&tx, quiz_id, attempt.summary.revision)?;
    if attempt.result.is_some() {
        if matches!(mode, SaveMode::Submit)
            && model::normalize_answers(&questions, answers)? == attempt.answers
        {
            return Ok(attempt.detail(notebook_id, quiz_id, &questions));
        }
        return Err(jobs::conflict("该作答已交卷，不能再更改"));
    }
    if attempt.summary.version != base_version {
        return Err(attempt_conflict());
    }
    let answers = model::normalize_answers(&questions, answers)?;
    let result = match mode {
        SaveMode::Draft if answers == attempt.answers => {
            return Ok(attempt.detail(notebook_id, quiz_id, &questions));
        }
        SaveMode::Draft => None,
        SaveMode::Submit => Some(graded_result(&questions, &answers)?),
    };
    write_attempt(&tx, &mut attempt, answers, result)?;
    tx.commit()?;
    Ok(attempt.detail(notebook_id, quiz_id, &questions))
}

pub(super) fn resolve_citation(
    db: &Connection,
    assets: &Path,
    notebook_id: &str,
    quiz_id: &str,
    attempt_id: &str,
    question_id: &str,
    label: u64,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let attempt = load_attempt(&tx, notebook_id, quiz_id, attempt_id)?;
    let graded = attempt
        .result
        .ok_or_else(|| jobs::conflict("请先交卷，再查看题目引文"))?;
    let feedback = graded
        .feedback
        .iter()
        .find(|item| item.question_id == question_id)
        .ok_or_else(|| ApiError::missing("已评分的题目"))?;
    let citation = feedback
        .citations
        .iter()
        .find(|citation| citation["label"].as_u64() == Some(label))
        .ok_or_else(|| ApiError::missing("测验引文"))?;
    citation_resolve::resolve_snapshot(&tx, assets, notebook_id, citation)
}
