//! Versioned learning objectives and the evidence that links one answered quiz
//! question to them.
//!
//! Evidence is derived server-side at bind time: the attempt, its quiz revision,
//! the question and the help state are read from the database, never from the
//! client. An attempt from before help tracking existed is `unknown` and is
//! never retroactively called independent. Rebinding the same question is
//! idempotent, and editing an objective or regenerating its quiz keeps old
//! evidence readable while marking its current basis stale.
use crate::{ApiError, AppState, Result, id, now, optional_text, required};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

const MAX_TITLE: usize = 200;
const MAX_DESCRIPTION: usize = 2_000;

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS learning_objectives(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            revision INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'active',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_learning_objectives_notebook ON learning_objectives(notebook_id, created_at);
         CREATE TABLE IF NOT EXISTS learning_objective_revisions(
            objective_id TEXT NOT NULL REFERENCES learning_objectives(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(objective_id, revision)
         );
         CREATE TABLE IF NOT EXISTS objective_evidence(
            id TEXT PRIMARY KEY,
            objective_id TEXT NOT NULL REFERENCES learning_objectives(id) ON DELETE CASCADE,
            objective_revision INTEGER NOT NULL,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            attempt_id TEXT NOT NULL,
            quiz_id TEXT NOT NULL,
            quiz_revision INTEGER NOT NULL,
            question_id TEXT NOT NULL,
            evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('independent','assisted','unknown','incorrect')),
            help_seen INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            UNIQUE(objective_id, attempt_id, question_id)
         );
         CREATE INDEX IF NOT EXISTS idx_objective_evidence_objective ON objective_evidence(objective_id, created_at);
         CREATE TABLE IF NOT EXISTS quiz_attempt_help(
            attempt_id TEXT NOT NULL,
            question_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(attempt_id, question_id, kind)
         );",
    )?;
    let tracked: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('quiz_attempts') WHERE name='help_tracked')",
        [],
        |row| row.get(0),
    )?;
    if !tracked {
        tx.execute(
            "ALTER TABLE quiz_attempts ADD COLUMN help_tracked INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives",
            get(list).post(create),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives/{objective_id}",
            get(detail).patch(update),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives/{objective_id}/evidence",
            post(bind),
        )
}

fn load_objective(db: &Connection, notebook_id: &str, objective_id: &str) -> Result<Value> {
    db.query_row(
        "SELECT id,notebook_id,title,description,revision,status,created_at,updated_at
         FROM learning_objectives WHERE id=?1 AND notebook_id=?2",
        params![objective_id, notebook_id],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "notebook_id": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "description": row.get::<_, String>(3)?,
                "revision": row.get::<_, i64>(4)?,
                "status": row.get::<_, String>(5)?,
                "created_at": row.get::<_, String>(6)?,
                "updated_at": row.get::<_, String>(7)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习目标"))
}

/// One evidence row. The SQL columns are fixed so both readers share it:
/// id, attempt_id, quiz_id, quiz_revision, question_id, kind, help_seen,
/// created_at, objective_revision, current quiz revision.
fn map_evidence(row: &rusqlite::Row<'_>, current_revision: i64) -> rusqlite::Result<Value> {
    let quiz_revision: i64 = row.get(3)?;
    let stored_revision: i64 = row.get(8)?;
    let quiz_current: Option<i64> = row.get(9)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "attempt_id": row.get::<_, String>(1)?,
        "quiz_id": row.get::<_, String>(2)?,
        "quiz_revision": quiz_revision,
        "question_id": row.get::<_, String>(4)?,
        "kind": row.get::<_, String>(5)?,
        "help_seen": row.get::<_, i64>(6)? == 1,
        "created_at": row.get::<_, String>(7)?,
        "objective_revision": stored_revision,
        "stale": stored_revision != current_revision || quiz_current != Some(quiz_revision),
    }))
}

const EVIDENCE_SELECT: &str = "SELECT e.id,e.attempt_id,e.quiz_id,e.quiz_revision,e.question_id,e.evidence_kind,e.help_seen,e.created_at,
        e.objective_revision,(SELECT q.current_revision FROM quizzes q WHERE q.id=e.quiz_id)
     FROM objective_evidence e";

fn evidence_rows(db: &Connection, notebook_id: &str, objective_id: &str, current_revision: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(&format!(
        "{EVIDENCE_SELECT} WHERE e.objective_id=?1 AND e.notebook_id=?2 ORDER BY e.created_at, e.id"
    ))?;
    Ok(stmt
        .query_map(params![objective_id, notebook_id], |row| map_evidence(row, current_revision))?
        .collect::<std::result::Result<Vec<_>, _>>()?)
}

fn evidence_one(
    db: &Connection,
    objective_id: &str,
    attempt_id: &str,
    question_id: &str,
    current_revision: i64,
) -> Result<Value> {
    db.query_row(
        &format!("{EVIDENCE_SELECT} WHERE e.objective_id=?1 AND e.attempt_id=?2 AND e.question_id=?3"),
        params![objective_id, attempt_id, question_id],
        |row| map_evidence(row, current_revision),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习证据"))
}

async fn list(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        crate::store::notebook(db, &notebook_id)?;
        let mut stmt = db.prepare(
            "SELECT o.id,o.title,o.description,o.revision,o.status,o.created_at,o.updated_at,
                (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='independent'),
                (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='assisted'),
                (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='unknown')
             FROM learning_objectives o WHERE o.notebook_id=?1 ORDER BY o.created_at DESC,o.id",
        )?;
        Ok(json!(stmt
            .query_map([notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "notebook_id": row.get::<_, String>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "description": row.get::<_, String>(2)?,
                    "revision": row.get::<_, i64>(3)?,
                    "status": row.get::<_, String>(4)?,
                    "created_at": row.get::<_, String>(5)?,
                    "updated_at": row.get::<_, String>(6)?,
                    "independent_count": row.get::<_, i64>(7)?,
                    "assisted_count": row.get::<_, i64>(8)?,
                    "unknown_count": row.get::<_, i64>(9)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?))
    }).await?))
}

async fn create(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let title = required(&body, "title", MAX_TITLE)?;
    let description = optional_text(&body, "description", MAX_DESCRIPTION)?.unwrap_or_default();
    let objective = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let objective_id = id();
        let ts = now();
        tx.execute(
            "INSERT INTO learning_objectives(id,notebook_id,title,description,revision,status,created_at,updated_at)
             VALUES(?1,?2,?3,?4,1,'active',?5,?5)",
            params![objective_id, notebook_id, title, description, ts],
        )?;
        tx.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,1,?2,?3,?4)",
            params![objective_id, title, description, ts],
        )?;
        let objective = load_objective(&tx, &notebook_id, &objective_id)?;
        tx.commit()?;
        Ok(objective)
    }).await?;
    Ok(Json(objective))
}

async fn detail(State(state): State<AppState>, Path((notebook_id, objective_id)): Path<(String, String)>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let objective = load_objective(db, &notebook_id, &objective_id)?;
        let revision = objective["revision"].as_i64().unwrap_or(1);
        let mut stmt = db.prepare(
            "SELECT revision,title,description,created_at FROM learning_objective_revisions WHERE objective_id=?1 ORDER BY revision",
        )?;
        let revisions = stmt
            .query_map([&objective_id], |row| {
                Ok(json!({
                    "revision": row.get::<_, i64>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "description": row.get::<_, String>(2)?,
                    "created_at": row.get::<_, String>(3)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let evidence = evidence_rows(db, &notebook_id, &objective_id, revision)?;
        let mut result = objective;
        result["revisions"] = json!(revisions);
        result["evidence"] = json!(evidence);
        Ok(result)
    }).await?))
}

async fn update(
    State(state): State<AppState>,
    Path((notebook_id, objective_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let base = body["base_revision"].as_i64().ok_or_else(|| ApiError::validation("缺少 base_revision"))?;
    let title = optional_text(&body, "title", MAX_TITLE)?;
    let description = optional_text(&body, "description", MAX_DESCRIPTION)?;
    let objective = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = load_objective(&tx, &notebook_id, &objective_id)?;
        let revision = current["revision"].as_i64().unwrap_or(1);
        if base != revision {
            return Err(crate::jobs::conflict("学习目标已被更新，请刷新后重试"));
        }
        let title = title.unwrap_or_else(|| current["title"].as_str().unwrap_or_default().to_owned());
        let description = description.unwrap_or_else(|| current["description"].as_str().unwrap_or_default().to_owned());
        let next = revision + 1;
        let ts = now();
        tx.execute(
            "UPDATE learning_objectives SET title=?1,description=?2,revision=?3,updated_at=?4 WHERE id=?5 AND notebook_id=?6",
            params![title, description, next, ts, objective_id, notebook_id],
        )?;
        tx.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,?2,?3,?4,?5)",
            params![objective_id, next, title, description, ts],
        )?;
        let objective = load_objective(&tx, &notebook_id, &objective_id)?;
        tx.commit()?;
        Ok(objective)
    }).await?;
    Ok(Json(objective))
}

/// Bind the correct questions of one submitted attempt to this objective.
/// The kind is derived here, not accepted from the client.
async fn bind(
    State(state): State<AppState>,
    Path((notebook_id, objective_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let attempt_id = required(&body, "attempt_id", 100)?;
    let requested = body["question_ids"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    let result = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let objective = load_objective(&tx, &notebook_id, &objective_id)?;
        let objective_revision = objective["revision"].as_i64().unwrap_or(1);
        let attempt: Option<(String, i64, i64, Option<String>, String)> = tx
            .query_row(
                "SELECT a.status,a.revision,a.help_tracked,a.result_json,q.id
                 FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
                 WHERE a.id=?1 AND q.notebook_id=?2",
                params![attempt_id, notebook_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                },
            )
            .optional()?;
        let (status, quiz_revision, help_tracked, result_json, quiz_id) = attempt.ok_or_else(|| ApiError::missing("作答"))?;
        if status != "submitted" {
            return Err(ApiError::validation("只有已提交的作答可以绑定证据"));
        }
        let graded: Value = result_json
            .as_deref()
            .and_then(|raw| serde_json::from_str(raw).ok())
            .ok_or_else(|| ApiError::validation("作答缺少判分结果"))?;
        let answers = graded["feedback"].as_array().cloned().unwrap_or_default();
        let questions = answers
            .iter()
            .filter_map(|item| Some((item["question_id"].as_str()?.to_owned(), item["correct"].as_bool()?)))
            .collect::<Vec<_>>();
        if questions.is_empty() {
            return Err(ApiError::validation("这份作答没有可绑定的题目"));
        }
        let selected = match &requested {
            Some(list) => list.clone(),
            None => questions.iter().map(|(question_id, _)| question_id.clone()).collect(),
        };
        for question_id in &selected {
            if !questions.iter().any(|(existing, _)| existing == question_id) {
                return Err(ApiError::validation("作答中不存在指定的题目"));
            }
        }
        let mut evidence = Vec::new();
        let mut created = 0i64;
        for question_id in &selected {
            let correct = questions.iter().find(|(existing, _)| existing == question_id).map(|(_, correct)| *correct).unwrap_or(false);
            let helped = correct
                && help_tracked != 0
                && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM quiz_attempt_help WHERE attempt_id=?1 AND question_id=?2)",
                    params![attempt_id, question_id],
                    |row| row.get::<_, bool>(0),
                )?;
            let kind = if !correct {
                "incorrect"
            } else if help_tracked == 0 {
                "unknown"
            } else if helped {
                "assisted"
            } else {
                "independent"
            };
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO objective_evidence(id,objective_id,objective_revision,notebook_id,attempt_id,quiz_id,quiz_revision,question_id,evidence_kind,help_seen,created_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    id(),
                    objective_id,
                    objective_revision,
                    notebook_id,
                    attempt_id,
                    quiz_id,
                    quiz_revision,
                    question_id,
                    kind,
                    i64::from(helped),
                    now()
                ],
            )?;
            created += inserted as i64;
            evidence.push(evidence_one(&tx, &objective_id, &attempt_id, question_id, objective_revision)?);
        }
        tx.commit()?;
        Ok(json!({
            "objective_id": objective_id,
            "objective_revision": objective_revision,
            "attempt_id": attempt_id,
            "quiz_revision": quiz_revision,
            "evidence": evidence,
            "created": created,
        }))
    }).await?;
    Ok(Json(result))
}
