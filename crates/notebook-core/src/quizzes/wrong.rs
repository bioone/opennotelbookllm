//! The wrong-answer book: a read-time projection of committed quiz attempts
//! plus the two pieces of mutable user state that cannot be derived (the note
//! on one collected error and the scope of a re-practice attempt).
//!
//! The projection key is always `(attempt_id, question_id)`, so reading,
//! replaying a submission or restarting can never collect the same mistake
//! twice. Only questions the stored result graded as incorrect are collected;
//! an unsubmitted attempt contributes nothing. Notes and practice scopes live
//! in the generic, already-installed `app_settings` store under namespaced
//! keys, so this slice needs no schema migration.
//!
//! Resolution is derived, never asserted by the client: an entry is
//! `resolved_independent` only when a later submitted attempt answered the
//! question correctly with no help event at all. A hint-assisted pass and a
//! card's `known` self-rating are separate signals and never resolve an entry.
use super::model::{self, Answer, Kind, Question};
use super::store::{AttemptResult, MAX_QUESTIONS_BYTES, load_questions};
use crate::{ApiError, Result, now, store};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) const NOTE_PREFIX: &str = "quiz.error_note.v1:";
pub(super) const PRACTICE_PREFIX: &str = "quiz.practice.v1:";
pub(super) const MAX_NOTE_CHARS: usize = 500;
const MAX_RETRIES: usize = 20;
const MAX_ENTRIES: usize = 2_000;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ErrorNote {
    pub(super) note: String,
    pub(super) updated_at: String,
}

/// The collected question keys one re-practice attempt was started from. The
/// first window to start the attempt wins; a second window gets the same scope.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PracticeScope {
    pub(super) source_attempt_id: String,
    pub(super) question_ids: Vec<String>,
    pub(super) created_at: String,
}

fn note_key(attempt_id: &str, question_id: &str) -> String {
    format!("{NOTE_PREFIX}{attempt_id}:{question_id}")
}

fn practice_key(quiz_id: &str, attempt_id: &str) -> String {
    format!("{PRACTICE_PREFIX}{quiz_id}:{attempt_id}")
}

fn stored_note(raw: &str) -> Option<ErrorNote> {
    serde_json::from_str::<ErrorNote>(raw)
        .ok()
        .filter(|note| !note.note.trim().is_empty())
}

/// What one notebook provably owns in the wrong-answer store: notes under an
/// attempt of one of its quizzes and re-practice scopes filed under one of its
/// quizzes. Ownership is always resolved through those rows, never by matching
/// note text.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct WrongCounts {
    pub(crate) notes: usize,
    pub(crate) practice_scopes: usize,
}

/// Keys that cannot be proven owned by any notebook: a note whose attempt no
/// longer exists, or a scope whose quiz no longer exists. They are reported by
/// `orphan_inventory` and are deliberately never deleted here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct WrongOrphans {
    pub(crate) notes: usize,
    pub(crate) practice_scopes: usize,
}

fn setting_keys(db: &Connection, prefix: &str) -> Result<Vec<String>> {
    let mut statement = db.prepare("SELECT key FROM app_settings WHERE key GLOB ?1 ORDER BY key")?;
    Ok(statement
        .query_map([format!("{prefix}*")], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?)
}

fn owned_attempt_ids(db: &Connection, notebook_id: &str) -> Result<HashSet<String>> {
    let mut statement = db.prepare(
        "SELECT a.id FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id WHERE q.notebook_id=?1",
    )?;
    Ok(statement
        .query_map([notebook_id], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<HashSet<_>, _>>()?)
}

fn owned_quiz_ids(db: &Connection, notebook_id: &str) -> Result<HashSet<String>> {
    let mut statement = db.prepare("SELECT id FROM quizzes WHERE notebook_id=?1")?;
    Ok(statement
        .query_map([notebook_id], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<HashSet<_>, _>>()?)
}

/// The attempt id a note key is filed under, or `None` for a malformed key.
fn note_owner(key: &str) -> Option<&str> {
    key.strip_prefix(NOTE_PREFIX)?.split_once(':').map(|(attempt_id, _question_id)| attempt_id)
}

/// The quiz id a re-practice key is filed under, or `None` for a malformed key.
fn practice_owner(key: &str) -> Option<&str> {
    key.strip_prefix(PRACTICE_PREFIX)?.split_once(':').map(|(quiz_id, _attempt_id)| quiz_id)
}

/// Count the rows this notebook provably owns. Used by the delete preview; it
/// never touches the store.
pub(crate) fn count_notebook(db: &Connection, notebook_id: &str) -> Result<WrongCounts> {
    let attempts = owned_attempt_ids(db, notebook_id)?;
    let quizzes = owned_quiz_ids(db, notebook_id)?;
    let notes = setting_keys(db, NOTE_PREFIX)?
        .iter()
        .filter(|key| note_owner(key).is_some_and(|attempt_id| attempts.contains(attempt_id)))
        .count();
    let practice_scopes = setting_keys(db, PRACTICE_PREFIX)?
        .iter()
        .filter(|key| practice_owner(key).is_some_and(|quiz_id| quizzes.contains(quiz_id)))
        .count();
    Ok(WrongCounts { notes, practice_scopes })
}

/// Delete exactly the rows this notebook provably owns, inside the caller's
/// transaction. A key whose owner cannot be resolved is left in place.
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<WrongCounts> {
    let attempts = owned_attempt_ids(tx, notebook_id)?;
    let quizzes = owned_quiz_ids(tx, notebook_id)?;
    let mut counts = WrongCounts::default();
    for key in setting_keys(tx, NOTE_PREFIX)? {
        if note_owner(&key).is_some_and(|attempt_id| attempts.contains(attempt_id)) {
            tx.execute("DELETE FROM app_settings WHERE key=?1", [&key])?;
            counts.notes += 1;
        }
    }
    for key in setting_keys(tx, PRACTICE_PREFIX)? {
        if practice_owner(&key).is_some_and(|quiz_id| quizzes.contains(quiz_id)) {
            tx.execute("DELETE FROM app_settings WHERE key=?1", [&key])?;
            counts.practice_scopes += 1;
        }
    }
    Ok(counts)
}

/// Read-only inventory of unprovable rows for the delete preview.
pub(crate) fn orphan_inventory(db: &Connection) -> Result<WrongOrphans> {
    let attempts: HashSet<String> = {
        let mut statement = db.prepare("SELECT id FROM quiz_attempts")?;
        statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<HashSet<_>, _>>()?
    };
    let quizzes: HashSet<String> = {
        let mut statement = db.prepare("SELECT id FROM quizzes")?;
        statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<HashSet<_>, _>>()?
    };
    let notes = setting_keys(db, NOTE_PREFIX)?
        .iter()
        .filter(|key| note_owner(key).is_none_or(|attempt_id| !attempts.contains(attempt_id)))
        .count();
    let practice_scopes = setting_keys(db, PRACTICE_PREFIX)?
        .iter()
        .filter(|key| practice_owner(key).is_none_or(|quiz_id| !quizzes.contains(quiz_id)))
        .count();
    Ok(WrongOrphans { notes, practice_scopes })
}

/// Every note of one attempt, ordered by question id so an exported bundle is
/// deterministic.
pub(super) fn notes_for_attempt(
    db: &Connection,
    attempt_id: &str,
) -> Result<Vec<(String, ErrorNote)>> {
    let prefix = format!("{NOTE_PREFIX}{attempt_id}:");
    let mut statement =
        db.prepare("SELECT key,value FROM app_settings WHERE key GLOB ?1 ORDER BY key")?;
    let rows = statement
        .query_map([format!("{prefix}*")], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut notes = Vec::new();
    for (key, raw) in rows {
        let Some(question_id) = key.strip_prefix(&prefix) else {
            continue;
        };
        if let Some(note) = stored_note(&raw) {
            notes.push((question_id.to_owned(), note));
        }
    }
    Ok(notes)
}

fn valid_note(note: &str) -> bool {
    !note.contains('\0') && note.chars().count() <= MAX_NOTE_CHARS
}

/// Record, edit or clear the 错因 note on one collected error. The original
/// answers and the grading result are never touched.
pub(super) fn write_note(
    db: &Connection,
    notebook_id: &str,
    attempt_id: &str,
    question_id: &str,
    note: &str,
) -> Result<Value> {
    let note = note.trim();
    if !valid_note(note) {
        return Err(ApiError::validation("错因备注须为不超过 500 字的文本"));
    }
    let quiz_id: Option<String> = db
        .query_row(
            "SELECT a.quiz_id FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
             WHERE a.id=?1 AND a.status='submitted' AND q.notebook_id=?2",
            params![attempt_id, notebook_id],
            |row| row.get(0),
        )
        .optional()?;
    let quiz_id = quiz_id.ok_or_else(|| ApiError::missing("错题"))?;
    let attempt = load_submitted_attempt(db, notebook_id, &quiz_id, attempt_id)?;
    let collected = attempt
        .result
        .feedback
        .iter()
        .any(|feedback| feedback.question_id == question_id && !feedback.correct);
    if !collected {
        return Err(ApiError::missing("错题"));
    }
    let key = note_key(attempt_id, question_id);
    if note.is_empty() {
        db.execute("DELETE FROM app_settings WHERE key=?1", [&key])?;
        return Ok(json!({
            "attempt_id": attempt_id, "question_id": question_id,
            "note": Value::Null, "note_updated_at": Value::Null,
        }));
    }
    let updated_at = now();
    store::set_setting(
        db,
        &key,
        &serde_json::to_string(&ErrorNote {
            note: note.to_owned(),
            updated_at: updated_at.clone(),
        })?,
    )?;
    Ok(json!({
        "attempt_id": attempt_id, "question_id": question_id,
        "note": note, "note_updated_at": updated_at,
    }))
}

/// Restore a note that was exported in a bundle, keeping its original stamp.
pub(super) fn restore_note(
    db: &Connection,
    attempt_id: &str,
    question_id: &str,
    note: &str,
    updated_at: &str,
) -> Result<()> {
    let note = note.trim();
    if note.is_empty() || !valid_note(note) || updated_at.trim().is_empty() || updated_at.contains('\0')
    {
        return Err(ApiError::validation("备份中的错题备注无效"));
    }
    store::set_setting(
        db,
        &note_key(attempt_id, question_id),
        &serde_json::to_string(&ErrorNote {
            note: note.to_owned(),
            updated_at: updated_at.to_owned(),
        })?,
    )?;
    Ok(())
}

pub(super) fn read_practice(
    db: &Connection,
    quiz_id: &str,
    attempt_id: &str,
) -> Result<Option<PracticeScope>> {
    let Some(raw) = store::get_setting(db, &practice_key(quiz_id, attempt_id))? else {
        return Ok(None);
    };
    Ok(serde_json::from_str(&raw).ok())
}

/// First writer wins: a concurrent second window never relabels the attempt.
pub(super) fn write_practice(
    db: &Connection,
    quiz_id: &str,
    attempt_id: &str,
    scope: &PracticeScope,
) -> Result<bool> {
    let inserted = db.execute(
        "INSERT OR IGNORE INTO app_settings(key,value) VALUES(?1,?2)",
        params![practice_key(quiz_id, attempt_id), serde_json::to_string(scope)?],
    )?;
    Ok(inserted == 1)
}

/// Validate the collected keys one 再练一次 request carries. Every key must be
/// an incorrect question of that submitted attempt; the current revision is
/// checked by the caller because that is the revision the new attempt uses.
pub(super) fn practice_scope(
    db: &Connection,
    notebook_id: &str,
    quiz_id: &str,
    source_attempt_id: &str,
    question_ids: &[String],
) -> Result<PracticeScope> {
    let invalid = || ApiError::validation("再练一次需要 1 至 12 道属于该次作答的错题");
    if question_ids.is_empty()
        || question_ids.len() > model::MAX_QUESTIONS
        || question_ids
            .iter()
            .any(|id| id.trim().is_empty() || id.chars().count() > 100 || id.contains('\0'))
    {
        return Err(invalid());
    }
    let mut seen = HashSet::new();
    if question_ids.iter().any(|id| !seen.insert(id.as_str())) {
        return Err(invalid());
    }
    let attempt = load_submitted_attempt(db, notebook_id, quiz_id, source_attempt_id)?;
    for question_id in question_ids {
        let collected = attempt
            .result
            .feedback
            .iter()
            .any(|feedback| &feedback.question_id == question_id && !feedback.correct);
        if !collected {
            return Err(invalid());
        }
    }
    Ok(PracticeScope {
        source_attempt_id: source_attempt_id.to_owned(),
        question_ids: question_ids.to_vec(),
        created_at: now(),
    })
}

struct AttemptRow {
    id: String,
    quiz_id: String,
    quiz_title: String,
    revision: i64,
    updated_at: String,
    answers: Vec<Answer>,
    result: AttemptResult,
    help_tracked: bool,
}

fn bounded_json(raw: &str, what: &str) -> Result<()> {
    if raw.len() > MAX_QUESTIONS_BYTES {
        return Err(ApiError::internal(format!("已保存的{what}超过读取上限")));
    }
    Ok(())
}

fn decode_answers_result(raw_answers: &str, raw_result: &str) -> Result<(Vec<Answer>, AttemptResult)> {
    bounded_json(raw_answers, "作答")?;
    bounded_json(raw_result, "评分记录")?;
    let answers: Vec<Answer> = serde_json::from_str(raw_answers)
        .map_err(|_| ApiError::internal("已保存的作答无法读取"))?;
    let result: AttemptResult = serde_json::from_str(raw_result)
        .map_err(|_| ApiError::internal("已保存的评分记录无法读取"))?;
    Ok((answers, result))
}

/// The book trusts only grading that can be reproduced from the pinned
/// revision, exactly like the attempt reader does.
fn verify_grading(questions: &[Question], answers: &[Answer], result: &AttemptResult) -> Result<()> {
    let regraded = model::grade(questions, answers)
        .map_err(|_| ApiError::internal("已保存的判分与作答不一致"))?;
    if regraded != result.feedback {
        return Err(ApiError::internal("已保存的判分与作答不一致"));
    }
    let correct = regraded.iter().filter(|item| item.correct).count() as u32;
    if result.correct != correct || result.total as usize != questions.len() {
        return Err(ApiError::internal("已保存的判分与作答不一致"));
    }
    Ok(())
}

fn load_submitted_attempt(
    db: &Connection,
    notebook_id: &str,
    quiz_id: &str,
    attempt_id: &str,
) -> Result<AttemptRow> {
    let row: Option<(String, String, i64, String, String, String, i64)> = db
        .query_row(
            "SELECT a.id,q.title,a.revision,a.updated_at,a.answers_json,a.result_json,a.help_tracked
             FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
             WHERE a.id=?1 AND a.quiz_id=?2 AND q.notebook_id=?3 AND a.status='submitted'",
            params![attempt_id, quiz_id, notebook_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    let (id, quiz_title, revision, updated_at, raw_answers, raw_result, help_tracked) =
        row.ok_or_else(|| ApiError::missing("已交卷的作答"))?;
    let (answers, result) = decode_answers_result(&raw_answers, &raw_result)?;
    let questions = load_questions(db, quiz_id, revision)?;
    verify_grading(&questions, &answers, &result)?;
    Ok(AttemptRow {
        id,
        quiz_id: quiz_id.to_owned(),
        quiz_title,
        revision,
        updated_at,
        answers,
        result,
        help_tracked: help_tracked != 0,
    })
}

fn option_texts(question: &Question, ids: &[String]) -> Vec<String> {
    question
        .options
        .iter()
        .filter(|option| ids.contains(&option.id))
        .map(|option| option.text.clone())
        .collect()
}

fn given_answer(question: &Question, answer: Option<&Answer>) -> Value {
    let text = match (question.kind, answer) {
        (Kind::FillBlank, Some(answer)) => answer
            .text
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned),
        (_, Some(answer)) => {
            let selected = answer.selected_ids.clone().unwrap_or_default();
            let texts = option_texts(question, &selected);
            (!texts.is_empty()).then(|| texts.join("、"))
        }
        _ => None,
    };
    match text {
        Some(text) => json!({"answered": true, "text": text}),
        None => json!({"answered": false, "text": "未作答"}),
    }
}

fn expected_answer(question: &Question) -> Vec<String> {
    match question.kind {
        Kind::FillBlank => question.accepted_answers.clone().unwrap_or_default(),
        _ => option_texts(
            question,
            question.correct_option_ids.as_deref().unwrap_or_default(),
        ),
    }
}

fn help_view(steps: &[(String, String)]) -> Value {
    let has = |kind: &str| steps.iter().any(|(existing, _)| existing == kind);
    json!({
        "steps": steps
            .iter()
            .map(|(kind, revealed_at)| json!({"kind": kind, "revealed_at": revealed_at}))
            .collect::<Vec<_>>(),
        "hint_used": has("hint"),
        "evidence_used": has("evidence"),
        "reasoning_used": has("reasoning"),
        "answer_used": has("answer"),
    })
}

/// Only an explicitly recorded help row counts; an attempt from before help
/// tracking existed is unknown and can never be an independent pass.
fn independent_pass(
    attempt: &AttemptRow,
    help: &HashMap<(String, String), Vec<(String, String)>>,
    question_id: &str,
) -> bool {
    attempt.help_tracked && !help.contains_key(&(attempt.id.clone(), question_id.to_owned()))
}

fn read_notes(
    db: &Connection,
    keys: &[(String, String)],
) -> Result<HashMap<(String, String), ErrorNote>> {
    let mut notes = HashMap::new();
    for chunk in keys.chunks(200) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let mut statement = db.prepare(&format!(
            "SELECT key,value FROM app_settings WHERE key IN ({placeholders})"
        ))?;
        let values: Vec<String> = chunk
            .iter()
            .map(|(attempt_id, question_id)| note_key(attempt_id, question_id))
            .collect();
        let rows = statement
            .query_map(rusqlite::params_from_iter(values.iter()), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for (key, raw) in rows {
            let Some(rest) = key.strip_prefix(NOTE_PREFIX) else {
                continue;
            };
            let Some((attempt_id, question_id)) = rest.split_once(':') else {
                continue;
            };
            if let Some(note) = stored_note(&raw) {
                notes.insert((attempt_id.to_owned(), question_id.to_owned()), note);
            }
        }
    }
    Ok(notes)
}

pub(super) fn list(db: &Connection, notebook_id: &str) -> Result<Value> {
    store::notebook(db, notebook_id)?;
    let mut quizzes_statement = db.prepare(
        "SELECT id,title FROM quizzes WHERE notebook_id=?1 ORDER BY updated_at DESC,id",
    )?;
    let quizzes = quizzes_statement
        .query_map([notebook_id], |row| {
            Ok(json!({"id": row.get::<_, String>(0)?, "title": row.get::<_, String>(1)?}))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let mut statement = db.prepare(
        "SELECT a.id,a.quiz_id,q.title,a.revision,a.updated_at,a.answers_json,a.result_json,a.help_tracked
         FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
         WHERE q.notebook_id=?1 AND a.status='submitted'
         ORDER BY a.updated_at,a.id",
    )?;
    let rows = statement
        .query_map([notebook_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, i64>(7)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let mut revisions: HashMap<(String, i64), Vec<Question>> = HashMap::new();
    let mut attempts = Vec::with_capacity(rows.len());
    for (id, quiz_id, quiz_title, revision, updated_at, raw_answers, raw_result, help_tracked) in
        rows
    {
        let (answers, result) = decode_answers_result(&raw_answers, &raw_result)?;
        if !revisions.contains_key(&(quiz_id.clone(), revision)) {
            revisions.insert(
                (quiz_id.clone(), revision),
                load_questions(db, &quiz_id, revision)?,
            );
        }
        verify_grading(&revisions[&(quiz_id.clone(), revision)], &answers, &result)?;
        attempts.push(AttemptRow {
            id,
            quiz_id,
            quiz_title,
            revision,
            updated_at,
            answers,
            result,
            help_tracked: help_tracked != 0,
        });
    }

    let mut help: HashMap<(String, String), Vec<(String, String)>> = HashMap::new();
    let mut help_statement = db.prepare(
        "SELECT h.attempt_id,h.question_id,h.kind,h.created_at FROM quiz_attempt_help h
         JOIN quiz_attempts a ON a.id=h.attempt_id JOIN quizzes q ON q.id=a.quiz_id
         WHERE q.notebook_id=?1 ORDER BY h.created_at,h.rowid",
    )?;
    for row in help_statement.query_map([notebook_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })? {
        let (attempt_id, question_id, kind, at) = row?;
        help.entry((attempt_id, question_id))
            .or_default()
            .push((kind, at));
    }

    let mut order: HashMap<(String, String), Vec<usize>> = HashMap::new();
    for (index, attempt) in attempts.iter().enumerate() {
        for feedback in &attempt.result.feedback {
            order
                .entry((attempt.quiz_id.clone(), feedback.question_id.clone()))
                .or_default()
                .push(index);
        }
    }

    let mut entries: Vec<Value> = Vec::new();
    for (index, attempt) in attempts.iter().enumerate() {
        let questions = &revisions[&(attempt.quiz_id.clone(), attempt.revision)];
        for feedback in &attempt.result.feedback {
            if feedback.correct {
                continue;
            }
            let question = questions
                .iter()
                .find(|question| question.id == feedback.question_id)
                .ok_or_else(|| ApiError::internal("评分记录与测验题目不一致"))?;
            let question_index = questions
                .iter()
                .position(|existing| existing.id == feedback.question_id)
                .ok_or_else(|| ApiError::internal("评分记录与测验题目不一致"))?
                + 1;
            let sequence = &order[&(attempt.quiz_id.clone(), feedback.question_id.clone())];
            let position = sequence
                .iter()
                .position(|existing| *existing == index)
                .ok_or_else(|| ApiError::internal("评分记录顺序不可用"))?;
            let mut resolution = json!({"state": "unresolved", "evidence": Value::Null});
            let mut retries = Vec::new();
            for later in &sequence[position + 1..] {
                let other = &attempts[*later];
                let other_feedback = other
                    .result
                    .feedback
                    .iter()
                    .find(|item| item.question_id == feedback.question_id)
                    .ok_or_else(|| ApiError::internal("评分记录与测验题目不一致"))?;
                if resolution["evidence"].is_null()
                    && other_feedback.correct
                    && independent_pass(other, &help, &feedback.question_id)
                {
                    resolution = json!({
                        "state": "resolved_independent",
                        "evidence": {"attempt_id": other.id, "answered_at": other.updated_at},
                    });
                }
                if let Some(answer) = other
                    .answers
                    .iter()
                    .find(|answer| answer.question_id == feedback.question_id)
                {
                    retries.push(json!({
                        "attempt_id": other.id,
                        "revision": other.revision,
                        "answered_at": other.updated_at,
                        "correct": other_feedback.correct,
                        "help_used": help.contains_key(&(
                            other.id.clone(),
                            feedback.question_id.clone(),
                        )),
                        "answer": given_answer(question, Some(answer)),
                    }));
                }
            }
            if retries.len() > MAX_RETRIES {
                retries.drain(..retries.len() - MAX_RETRIES);
            }
            let steps = help
                .get(&(attempt.id.clone(), feedback.question_id.clone()))
                .cloned()
                .unwrap_or_default();
            entries.push(json!({
                "attempt_id": attempt.id,
                "quiz_id": attempt.quiz_id,
                "quiz_title": attempt.quiz_title,
                "revision": attempt.revision,
                "question_id": feedback.question_id,
                "question_index": question_index,
                "kind": question.kind,
                "prompt": question.prompt,
                "original_answer": given_answer(
                    question,
                    attempt.answers.iter().find(|answer| answer.question_id == feedback.question_id),
                ),
                "correct_answer": expected_answer(question),
                "explanation": feedback.explanation,
                "citations": feedback.citations,
                "graded_at": attempt.updated_at,
                "help": help_view(&steps),
                "resolution": resolution,
                "retries": retries,
                "note": Value::Null,
                "note_updated_at": Value::Null,
            }));
        }
    }
    let truncated = entries.len() > MAX_ENTRIES;
    if truncated {
        entries.drain(..entries.len() - MAX_ENTRIES);
    }
    // Newest mistake first; the state above was computed in submission order.
    entries.reverse();
    let keys: Vec<(String, String)> = entries
        .iter()
        .filter_map(|entry| {
            Some((
                entry["attempt_id"].as_str()?.to_owned(),
                entry["question_id"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let notes = read_notes(db, &keys)?;
    for entry in &mut entries {
        let attempt_id = entry["attempt_id"].as_str().unwrap_or_default();
        let question_id = entry["question_id"].as_str().unwrap_or_default();
        if let Some(note) = notes.get(&(attempt_id.to_owned(), question_id.to_owned())) {
            entry["note"] = json!(note.note);
            entry["note_updated_at"] = json!(note.updated_at);
        }
    }

    let mut seen = HashSet::new();
    let mut sources = Vec::new();
    for entry in &entries {
        for citation in entry["citations"].as_array().into_iter().flatten() {
            let Some(source_id) = citation["source_id"].as_str() else {
                continue;
            };
            if !seen.insert(source_id.to_owned()) {
                continue;
            }
            sources.push(json!({
                "id": source_id,
                "title": citation["source_title"].as_str().unwrap_or_default(),
            }));
        }
    }
    Ok(json!({
        "entries": entries,
        "quizzes": quizzes,
        "sources": sources,
        "truncated": truncated,
    }))
}
