//! Durable step checkpoints, event cursors, deferred scheduling, and crash-safe resume (T10).
use crate::{
    ApiError, AppState, Result,
    artifacts::{ARTIFACT_JOB, run_scheduled_generation},
    id, jobs, now, optional_text, retrieval, source_selection, store,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio::task::{Id as TaskId, JoinSet};

type Accepted = (StatusCode, Json<Value>);

pub(crate) const DIGEST_JOB: &str = "notebook_digest";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StepKind {
    LocalDeterministic,
    RemoteIdempotent,
    RemoteUnknown,
}

impl StepKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::LocalDeterministic => "local_deterministic",
            Self::RemoteIdempotent => "remote_idempotent",
            Self::RemoteUnknown => "remote_unknown",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DigestRecipe {
    notebook_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_ids: Option<Vec<String>>,
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs/center", get(job_center))
        .route("/api/jobs/{id}/steps", get(job_steps_detail))
        .route("/api/jobs/{id}/events", get(job_events_detail))
        .route("/api/jobs/{id}/resume", post(resume_job))
        .route("/api/jobs/scheduler/pause", post(pause_scheduler))
        .route("/api/jobs/scheduler/resume", post(resume_scheduler))
        .route("/api/notebooks/{id}/digest-job", post(submit_digest_job))
        .route("/api/notebooks/{id}/digest", get(latest_digest))
}

async fn pause_scheduler(State(state): State<AppState>) -> Result<Json<Value>> {
    let mut paused = state
        .scheduler_paused
        .try_write()
        .map_err(|_| jobs::conflict("到期任务正在执行，请等待任务结束后再试"))?;
    *paused = true;
    Ok(Json(json!({ "ok": true })))
}

async fn resume_scheduler(State(state): State<AppState>) -> Json<Value> {
    let paused = *state.scheduler_paused.read().await;
    if paused {
        *state.scheduler_paused.write().await = false;
    }
    Json(json!({ "ok": true }))
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    let has_not_before: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('jobs') WHERE name='not_before')",
        [],
        |r| r.get(0),
    )?;
    if !has_not_before {
        tx.execute_batch(
            "ALTER TABLE jobs ADD COLUMN idempotency_key TEXT;
             ALTER TABLE jobs ADD COLUMN not_before TEXT;
             ALTER TABLE jobs ADD COLUMN resumable INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE jobs ADD COLUMN remote_state TEXT NOT NULL DEFAULT 'none';",
        )?;
    }
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency
            ON jobs(idempotency_key) WHERE idempotency_key IS NOT NULL;
         CREATE TABLE IF NOT EXISTS workflow_steps(
            id TEXT PRIMARY KEY,
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            step_key TEXT NOT NULL,
            attempt INTEGER NOT NULL DEFAULT 1,
            kind TEXT NOT NULL CHECK(kind IN ('local_deterministic','remote_idempotent','remote_unknown')),
            state TEXT NOT NULL CHECK(state IN ('pending','running','completed','failed','cancelled','unknown_remote')),
            input_digest TEXT NOT NULL,
            output_json TEXT,
            external_request_key TEXT,
            error TEXT,
            started_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(job_id, step_key, attempt)
         );
         CREATE INDEX IF NOT EXISTS idx_workflow_steps_job
            ON workflow_steps(job_id, step_key, attempt);
         CREATE TABLE IF NOT EXISTS job_events(
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            step_key TEXT,
            kind TEXT NOT NULL,
            payload TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_job_events_job
            ON job_events(job_id, seq);
         CREATE TABLE IF NOT EXISTS notebook_digests(
            id TEXT PRIMARY KEY,
            root_job_id TEXT NOT NULL UNIQUE,
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            digest_hash TEXT NOT NULL,
            summary_json TEXT NOT NULL,
            published_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_notebook_digests_notebook
            ON notebook_digests(notebook_id, published_at DESC);
         UPDATE schema_meta SET version=17;",
    )?;
    Ok(())
}

/// Reconcile running step receipts on startup before failing interrupted jobs.
///
/// - `remote_unknown` running steps become `unknown_remote`, and their job gets
///   `remote_state='unknown'` so paid external side effects are never replayed
///   without explicit user confirmation.
/// - `local_deterministic` and `remote_idempotent` running steps become `failed`,
///   while already-`completed` step receipts stay intact for reuse on resume.
/// - Deferred scheduled jobs (`status='queued' AND phase='scheduled' AND not_before IS NOT NULL`)
///   are preserved across restart so the scheduler evaluates them on reopen.
pub(crate) fn reconcile_on_startup(tx: &Connection) -> Result<()> {
    let ts = now();
    tx.execute(
        "UPDATE workflow_steps
         SET state='unknown_remote',
             error=COALESCE(error, '应用退出时远程请求状态未知'),
             updated_at=?1
         WHERE state='running' AND kind='remote_unknown'",
        [&ts],
    )?;
    tx.execute(
        "UPDATE workflow_steps
         SET state='failed',
             error=COALESCE(error, '应用退出时步骤未完成'),
             updated_at=?1
         WHERE state='running' AND kind IN ('local_deterministic','remote_idempotent')",
        [&ts],
    )?;
    // Mark jobs that had an uncertain remote call with remote_state='unknown'.
    tx.execute(
        "UPDATE jobs
         SET remote_state='unknown',
             resumable=CASE WHEN kind=?1 THEN 0
                            WHEN kind IN ('embed','insight','notebook_digest') THEN 1
                            ELSE resumable END
         WHERE status IN ('queued','running')
           AND EXISTS(
             SELECT 1 FROM workflow_steps ws
             WHERE ws.job_id=jobs.id AND ws.state='unknown_remote'
           )",
        [ARTIFACT_JOB],
    )?;
    // Mark interrupted deterministic digest jobs resumable with a clear status.
    tx.execute(
        "UPDATE jobs
         SET status='failed',
             resumable=1,
             error=CASE
                WHEN remote_state='unknown' THEN '远程操作状态未知，已暂停且未自动重试；请核对后手动确认恢复'
                ELSE '应用上次退出时任务尚未发布；已完成步骤已保留，可恢复执行'
             END,
             updated_at=?1
         WHERE kind=?2
           AND status IN ('queued','running')
           AND NOT (status='queued' AND phase='scheduled' AND not_before IS NOT NULL)",
        params![&ts, DIGEST_JOB],
    )?;
    // A due artifact still waiting for a runner remains scheduled. A committed
    // remote step belongs to its original attempt, even if the reply was lost.
    tx.execute(
        "UPDATE jobs
         SET status='failed', resumable=0,
             error=CASE
                WHEN remote_state='unknown' THEN '应用退出时模型请求的结果未知，未自动重试。请先核对模型服务的记录，再重新提交。'
                ELSE '应用上次退出时作品尚未发布，请重新提交。'
             END,
             updated_at=?1
         WHERE kind=?2
           AND status IN ('queued','running')
           AND (not_before IS NOT NULL OR remote_state='unknown')
           AND NOT (status='queued' AND phase='scheduled' AND not_before IS NOT NULL
                    AND remote_state='none')",
        params![&ts, ARTIFACT_JOB],
    )?;
    Ok(())
}

pub(crate) fn emit_event(
    db: &Connection,
    job_id: &str,
    step_key: Option<&str>,
    kind: &str,
    payload: &Value,
) -> Result<i64> {
    db.execute(
        "INSERT INTO job_events(job_id, step_key, kind, payload, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![job_id, step_key, kind, payload.to_string(), now()],
    )?;
    Ok(db.last_insert_rowid())
}

/// Walk `retry_of` links back to the original submission ID.
pub(crate) fn root_job_id(db: &Connection, job_id: &str) -> Result<String> {
    let mut current = job_id.to_owned();
    let mut visited = HashSet::new();
    while visited.insert(current.clone()) {
        let parent: Option<Option<String>> = db
            .query_row("SELECT retry_of FROM jobs WHERE id=?1", [&current], |r| {
                r.get(0)
            })
            .optional()?;
        match parent.flatten() {
            Some(p) => current = p,
            None => break,
        }
    }
    Ok(current)
}

/// Collect the job ID and all of its `retry_of` ancestors (newest to oldest).
fn lineage_ids(db: &Connection, job_id: &str) -> Result<Vec<String>> {
    let mut ids = Vec::new();
    let mut current = Some(job_id.to_owned());
    let mut seen = HashSet::new();
    while let Some(curr) = current {
        if !seen.insert(curr.clone()) {
            break;
        }
        ids.push(curr.clone());
        current = db
            .query_row("SELECT retry_of FROM jobs WHERE id=?1", [&curr], |r| {
                r.get::<_, Option<String>>(0)
            })
            .optional()?
            .flatten();
    }
    Ok(ids)
}

/// Look up an already-completed deterministic/idempotent step receipt across the
/// job's retry lineage whose `input_digest` matches exactly.
pub(crate) fn find_reusable_output(
    db: &Connection,
    job_id: &str,
    step_key: &str,
    input_digest: &str,
) -> Result<Option<(String, Value)>> {
    for candidate in lineage_ids(db, job_id)? {
        let found: Option<(String, String)> = db
            .query_row(
                "SELECT id, output_json FROM workflow_steps
                 WHERE job_id=?1 AND step_key=?2 AND state='completed'
                   AND kind IN ('local_deterministic','remote_idempotent')
                   AND input_digest=?3 AND output_json IS NOT NULL
                 ORDER BY attempt DESC LIMIT 1",
                params![candidate, step_key, input_digest],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((step_id, raw)) = found {
            let value: Value = serde_json::from_str(&raw)?;
            return Ok(Some((step_id, value)));
        }
    }
    Ok(None)
}

pub(crate) fn begin_step(
    db: &Connection,
    job_id: &str,
    step_key: &str,
    kind: StepKind,
    input_digest: &str,
    external_request_key: Option<&str>,
) -> Result<Option<String>> {
    let status: Option<String> = db
        .query_row("SELECT status FROM jobs WHERE id=?1", [job_id], |r| r.get(0))
        .optional()?;
    if status.as_deref() != Some("running") {
        return Ok(None);
    }
    let next_attempt: i64 = db.query_row(
        "SELECT COALESCE(MAX(attempt), 0) + 1 FROM workflow_steps WHERE job_id=?1 AND step_key=?2",
        params![job_id, step_key],
        |r| r.get(0),
    )?;
    let step_id = id();
    let ts = now();
    db.execute(
        "INSERT INTO workflow_steps(id, job_id, step_key, attempt, kind, state, input_digest, external_request_key, started_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, 'running', ?6, ?7, ?8, ?8)",
        params![
            step_id,
            job_id,
            step_key,
            next_attempt,
            kind.as_str(),
            input_digest,
            external_request_key,
            ts
        ],
    )?;
    emit_event(
        db,
        job_id,
        Some(step_key),
        "step_started",
        &json!({ "step_id": step_id, "attempt": next_attempt, "kind": kind.as_str() }),
    )?;
    Ok(Some(step_id))
}

pub(crate) fn complete_step(
    db: &Connection,
    step_id: &str,
    job_id: &str,
    step_key: &str,
    output: &Value,
) -> Result<bool> {
    let status: Option<String> = db
        .query_row("SELECT status FROM jobs WHERE id=?1", [job_id], |r| r.get(0))
        .optional()?;
    if status.as_deref() != Some("running") {
        db.execute(
            "UPDATE workflow_steps SET state='cancelled', updated_at=?1 WHERE id=?2 AND state='running'",
            params![now(), step_id],
        )?;
        return Ok(false);
    }
    db.execute(
        "UPDATE workflow_steps SET state='completed', output_json=?1, updated_at=?2 WHERE id=?3",
        params![output.to_string(), now(), step_id],
    )?;
    emit_event(
        db,
        job_id,
        Some(step_key),
        "step_completed",
        &json!({ "step_id": step_id }),
    )?;
    Ok(true)
}

pub(crate) fn fail_step(
    db: &Connection,
    step_id: &str,
    job_id: &str,
    step_key: &str,
    error: &str,
) -> Result<()> {
    db.execute(
        "UPDATE workflow_steps SET state='failed', error=?1, updated_at=?2 WHERE id=?3",
        params![error, now(), step_id],
    )?;
    emit_event(
        db,
        job_id,
        Some(step_key),
        "step_failed",
        &json!({ "step_id": step_id, "error": error }),
    )?;
    Ok(())
}

pub(crate) fn list_steps(db: &Connection, job_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id, job_id, step_key, attempt, kind, state, input_digest, output_json, external_request_key, error, started_at, updated_at
         FROM workflow_steps WHERE job_id=?1 ORDER BY rowid ASC",
    )?;
    let rows = stmt
        .query_map([job_id], |r| {
            let output = r
                .get::<_, Option<String>>(7)?
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "job_id": r.get::<_, String>(1)?,
                "step_key": r.get::<_, String>(2)?,
                "attempt": r.get::<_, i64>(3)?,
                "kind": r.get::<_, String>(4)?,
                "state": r.get::<_, String>(5)?,
                "input_digest": r.get::<_, String>(6)?,
                "output": output,
                "external_request_key": r.get::<_, Option<String>>(8)?,
                "error": r.get::<_, Option<String>>(9)?,
                "started_at": r.get::<_, String>(10)?,
                "updated_at": r.get::<_, String>(11)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn list_events(db: &Connection, job_id: &str, after_seq: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT seq, job_id, step_key, kind, payload, created_at
         FROM job_events WHERE job_id=?1 AND seq>?2 ORDER BY seq ASC LIMIT 200",
    )?;
    let rows = stmt
        .query_map(params![job_id, after_seq], |r| {
            let payload = serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or_else(|_| json!({}));
            Ok(json!({
                "seq": r.get::<_, i64>(0)?,
                "job_id": r.get::<_, String>(1)?,
                "step_key": r.get::<_, Option<String>>(2)?,
                "kind": r.get::<_, String>(3)?,
                "payload": payload,
                "created_at": r.get::<_, String>(5)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn last_event_id(db: &Connection, job_id: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT COALESCE(MAX(seq), 0) FROM job_events WHERE job_id=?1",
        [job_id],
        |r| r.get(0),
    )?)
}

/// Pure due-job evaluation against an explicit timestamp so fake-clock tests
/// can verify future, due, missed-sleep, and cancelled deferred jobs directly.
pub fn evaluate_due_jobs(db: &Connection, current_iso: &str) -> Result<Vec<String>> {
    Ok(due_jobs(db, current_iso)?
        .into_iter()
        .map(|(id, _)| id)
        .collect())
}

fn due_jobs(db: &Connection, current_iso: &str) -> Result<Vec<(String, String)>> {
    let mut stmt = db.prepare(
        "SELECT id, kind FROM jobs
         WHERE status='queued' AND phase='scheduled'
           AND not_before IS NOT NULL AND not_before <= ?1
           AND kind IN (?2, ?3)
         ORDER BY not_before ASC, rowid ASC LIMIT 50",
    )?;
    let ids = stmt
        .query_map(params![current_iso, DIGEST_JOB, ARTIFACT_JOB], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(ids)
}

pub(crate) fn validate_not_before(raw: Option<String>) -> Result<Option<String>> {
    let Some(s) = raw.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let parsed = chrono::DateTime::parse_from_rfc3339(&s)
        .map_err(|_| ApiError::validation("not_before 必须是有效的 RFC3339 UTC 时间"))?;
    Ok(Some(
        parsed
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    ))
}

fn notebook_scope_digest(
    db: &Connection,
    notebook_id: &str,
    source_ids: Option<&[String]>,
) -> Result<(String, Value)> {
    store::notebook(db, notebook_id)?;
    let chunks = store::scoped_chunks(db, notebook_id, source_ids)?;
    let mut by_source: std::collections::BTreeMap<String, (String, usize, usize, usize)> =
        std::collections::BTreeMap::new();
    let mut chunk_hashes = Vec::with_capacity(chunks.len());
    for c in &chunks {
        let entry = by_source
            .entry(c.source_id.clone())
            .or_insert_with(|| (c.source_title.clone(), 0, 0, 0));
        entry.1 += 1;
        entry.2 += c.content.chars().count();
        if c.page.is_some() {
            entry.3 = entry.3.max(c.page.unwrap_or(0) as usize);
        }
        chunk_hashes.push((c.source_id.as_str(), c.id.as_str(), c.content_hash.as_str()));
    }
    let input_digest = retrieval::hash(&serde_json::to_string(&(notebook_id, &chunk_hashes))?);
    let sources_summary = by_source
        .into_iter()
        .map(|(sid, (title, count, chars, pages))| {
            json!({
                "source_id": sid,
                "title": title,
                "chunk_count": count,
                "char_count": chars,
                "max_page": if pages > 0 { json!(pages) } else { Value::Null },
            })
        })
        .collect::<Vec<_>>();
    let total_chars: usize = chunks.iter().map(|c| c.content.chars().count()).sum();
    let manifest = json!({
        "notebook_id": notebook_id,
        "source_count": sources_summary.len(),
        "chunk_count": chunks.len(),
        "total_chars": total_chars,
        "manifest_digest": input_digest,
        "sources": sources_summary,
    });
    Ok((input_digest, manifest))
}

async fn submit_digest_job(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Accepted> {
    let mut source_ids = source_selection(&body)?;
    if let Some(ids) = &mut source_ids {
        // The same selection in any order is the same request.
        ids.sort();
        ids.dedup();
    }
    let idempotency_key = optional_text(&body, "idempotency_key", 160)?
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let not_before = validate_not_before(optional_text(&body, "not_before", 64)?)?;
    let recipe = DigestRecipe {
        notebook_id: notebook_id.clone(),
        source_ids: source_ids.clone(),
    };
    let recipe_json = serde_json::to_string(&recipe)?;
    let now_ts = now();
    let is_deferred = not_before.as_deref().is_some_and(|t| t > now_ts.as_str());
    let initial_phase = if is_deferred { "scheduled" } else { "queued" };
    let job_id = id();

    let (receipt, should_spawn) = state
        .db({
            let notebook_id = notebook_id.clone();
            let job_id = job_id.clone();
            let not_before = not_before.clone();
            let idempotency_key = idempotency_key.clone();
            move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if let Some(key) = &idempotency_key {
                    let existing: Option<String> = tx
                        .query_row(
                            "SELECT id FROM jobs WHERE idempotency_key=?1",
                            [key],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(existing_id) = existing {
                        let receipt = store::job(&tx, &existing_id)?;
                        if receipt["kind"] != DIGEST_JOB || receipt["notebook_id"] != notebook_id {
                            return Err(jobs::conflict("这个幂等键已用于其他任务"));
                        }
                        // The same key is a promise about the same request: a
                        // changed selection must not silently inherit the old
                        // result. Only the normalized recipe is compared.
                        let existing_recipe: String = tx.query_row(
                            "SELECT recipe FROM jobs WHERE id=?1",
                            [&existing_id],
                            |r| r.get(0),
                        )?;
                        if existing_recipe != recipe_json {
                            return Err(jobs::conflict("这个幂等键已用于不同的资料范围，请更换键或重新发起"));
                        }
                        tx.commit()?;
                        return Ok((receipt, false));
                    }
                }
                // Validate notebook and selection upfront before admitting.
                store::notebook(&tx, &notebook_id)?;
                if let Some(sel) = &source_ids {
                    let _ = store::scoped_chunks(&tx, &notebook_id, Some(sel))?;
                }
                let ts = now();
                tx.execute(
                    "INSERT INTO jobs(id, kind, status, phase, source_id, notebook_id, created_at, updated_at, recipe, scope, idempotency_key, not_before, resumable, remote_state)
                     VALUES(?1, ?2, 'queued', ?3, NULL, ?4, ?5, ?5, ?6, ?4, ?7, ?8, 1, 'none')",
                    params![
                        job_id,
                        DIGEST_JOB,
                        initial_phase,
                        notebook_id,
                        ts,
                        recipe_json,
                        idempotency_key,
                        not_before
                    ],
                )?;
                emit_event(
                    &tx,
                    &job_id,
                    None,
                    if is_deferred { "job_scheduled" } else { "job_queued" },
                    &json!({ "not_before": not_before }),
                )?;
                let receipt = store::job(&tx, &job_id)?;
                tx.commit()?;
                Ok((receipt, !is_deferred))
            }
        })
        .await?;

    if should_spawn {
        spawn_digest_runner(state, job_id);
    }
    Ok((StatusCode::ACCEPTED, Json(receipt)))
}

/// G40 / audit P1 #5: the read side of the digest publication. It returns the
/// latest stored publication exactly as written (summary included); it never
/// recomputes the manifest or starts a job.
async fn latest_digest(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        store::notebook(db, &notebook_id)?;
        let row: Option<(String, String, String, String, String, String, String)> = db
            .query_row(
                "SELECT id, root_job_id, job_id, notebook_id, digest_hash, summary_json, published_at
                 FROM notebook_digests WHERE notebook_id=?1 ORDER BY published_at DESC, rowid DESC LIMIT 1",
                [&notebook_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()?;
        match row {
            Some((id, root_job_id, job_id, notebook_id, digest_hash, summary_json, published_at)) => {
                let summary: Value = serde_json::from_str(&summary_json)?;
                Ok(json!({"digest": {
                    "id": id,
                    "root_job_id": root_job_id,
                    "job_id": job_id,
                    "notebook_id": notebook_id,
                    "digest_hash": digest_hash,
                    "summary": summary,
                    "published_at": published_at,
                }}))
            }
            None => Ok(json!({"digest": null})),
        }
    }).await?))
}

pub(crate) fn spawn_digest_runner(state: AppState, job_id: String) {
    tokio::spawn(async move {
        let result = async {
            let _permit = state
                .job_slots
                .acquire()
                .await
                .map_err(|_| ApiError::internal("后台任务队列不可用"))?;
            execute_digest_job(&state, &job_id).await
        }
        .await;
        record_digest_failure(&state, job_id, result).await;
    });
}

async fn record_digest_failure(state: &AppState, job_id: String, result: Result<()>) {
    if let Err(error) = result {
        let message = error.message;
        let _ = state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if !matches!(
                    store::job(&tx, &job_id)?["status"].as_str(),
                    Some("queued" | "running")
                ) {
                    return Ok(());
                }
                store::set_job(&tx, &job_id, "failed", Some(&message))?;
                emit_event(
                    &tx,
                    &job_id,
                    None,
                    "job_failed",
                    &json!({ "error": message }),
                )?;
                tx.commit()?;
                Ok(())
            })
            .await;
    }
}

/// Runs with one shared job permit held by the caller.
async fn execute_digest_job(state: &AppState, job_id: &str) -> Result<()> {
    // Claim job atomically.
    let jid = job_id.to_owned();
    let recipe_opt: Option<DigestRecipe> = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let row: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT phase, recipe FROM jobs WHERE id=?1 AND kind=?2 AND status='queued'
                     AND (phase<>'scheduled' OR not_before<=?3)",
                    params![jid, DIGEST_JOB, now()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((phase, recipe_str)) = row else {
                return Ok(None);
            };
            let recipe: DigestRecipe = serde_json::from_str(
                recipe_str
                    .as_deref()
                    .ok_or_else(|| ApiError::internal("任务参数缺失"))?,
            )?;
            let claimed_at = now();
            tx.execute(
                "UPDATE jobs SET status='running', phase='prepare', progress_done=0, progress_total=2, updated_at=?1 WHERE id=?2",
                params![claimed_at, jid],
            )?;
            if phase == "scheduled" {
                emit_event(&tx, &jid, None, "schedule_due", &json!({ "due_at": claimed_at }))?;
            }
            emit_event(&tx, &jid, None, "job_claimed", &json!({}))?;
            tx.commit()?;
            Ok(Some(recipe))
        })
        .await?;

    let Some(recipe) = recipe_opt else {
        return Ok(());
    };

    // Step 1: Deterministic local manifest calculation, reusing any completed receipt
    // from this job's retry lineage if the input digest matches.
    let jid = job_id.to_owned();
    let recipe_step1 = recipe.clone();
    let step1_result: Option<(String, Value, bool)> = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let status: String = tx.query_row("SELECT status FROM jobs WHERE id=?1", [&jid], |r| r.get(0))?;
            if status != "running" {
                return Ok(None);
            }
            let (input_digest, fresh_manifest) = notebook_scope_digest(
                &tx,
                &recipe_step1.notebook_id,
                recipe_step1.source_ids.as_deref(),
            )?;
            if let Some((reused_step_id, cached)) =
                find_reusable_output(&tx, &jid, "collect_manifest", &input_digest)?
            {
                emit_event(
                    &tx,
                    &jid,
                    Some("collect_manifest"),
                    "step_reused",
                    &json!({ "reused_step_id": reused_step_id, "input_digest": input_digest }),
                )?;
                tx.execute(
                    "UPDATE jobs SET phase='publish', progress_done=1, progress_total=2, updated_at=?1 WHERE id=?2 AND status='running'",
                    params![now(), jid],
                )?;
                tx.commit()?;
                return Ok(Some((input_digest, cached, true)));
            }
            let Some(step_id) = begin_step(
                &tx,
                &jid,
                "collect_manifest",
                StepKind::LocalDeterministic,
                &input_digest,
                None,
            )? else {
                return Ok(None);
            };
            let output = json!({
                "computed_at": now(),
                "manifest": fresh_manifest,
            });
            if !complete_step(&tx, &step_id, &jid, "collect_manifest", &output)? {
                tx.commit()?;
                return Ok(None);
            }
            tx.execute(
                "UPDATE jobs SET phase='publish', progress_done=1, progress_total=2, updated_at=?1 WHERE id=?2 AND status='running'",
                params![now(), jid],
            )?;
            tx.commit()?;
            Ok(Some((input_digest, output, false)))
        })
        .await?;

    let Some((input_digest, step1_output, reused_collect)) = step1_result else {
        return Ok(());
    };

    // Optional test-only pause hook between committed Step 1 receipt and Step 2 publish
    // so integration tests can SIGKILL the real worker process before publish.
    if let Ok(ms_str) = std::env::var("ON_TEST_PAUSE_BEFORE_PUBLISH_MS")
        && let Ok(ms) = ms_str.parse::<u64>()
        && (1..=30_000).contains(&ms)
    {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }

    // Step 2: Single-publish transaction guarded by UNIQUE(root_job_id) and status='running'.
    let jid = job_id.to_owned();
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let status: Option<String> = tx
                .query_row("SELECT status FROM jobs WHERE id=?1", [&jid], |r| r.get(0))
                .optional()?;
            if status.as_deref() != Some("running") {
                return Ok(());
            }
            let root = root_job_id(&tx, &jid)?;
            // If another attempt in this lineage already published, refuse duplicate publish.
            let already_published: Option<(String, String)> = tx
                .query_row(
                    "SELECT id, summary_json FROM notebook_digests WHERE root_job_id=?1",
                    [&root],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let digest_id = if let Some((existing_id, _)) = already_published {
                existing_id
            } else {
                let Some(step_id) = begin_step(
                    &tx,
                    &jid,
                    "publish_digest",
                    StepKind::LocalDeterministic,
                    &input_digest,
                    None,
                )? else {
                    return Ok(());
                };
                let digest_id = id();
                let published_at = now();
                let manifest = step1_output
                    .get("manifest")
                    .cloned()
                    .unwrap_or_else(|| step1_output.clone());
                tx.execute(
                    "INSERT INTO notebook_digests(id, root_job_id, job_id, notebook_id, digest_hash, summary_json, published_at)
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        digest_id,
                        root,
                        jid,
                        recipe.notebook_id,
                        input_digest,
                        manifest.to_string(),
                        published_at
                    ],
                )?;
                let publish_out = json!({
                    "digest_id": digest_id,
                    "root_job_id": root,
                    "published_at": published_at,
                });
                if !complete_step(&tx, &step_id, &jid, "publish_digest", &publish_out)? {
                    return Ok(());
                }
                digest_id
            };

            let reused_steps: Vec<&str> = if reused_collect {
                vec!["collect_manifest"]
            } else {
                vec![]
            };
            let result = json!({
                "digest_id": digest_id,
                "root_job_id": root,
                "manifest": step1_output.get("manifest").cloned().unwrap_or_else(|| step1_output.clone()),
                "reused_steps": reused_steps,
            });
            tx.execute(
                "UPDATE jobs SET status='completed', phase='done', progress_done=2, progress_total=2, result=?1, resumable=0, updated_at=?2
                 WHERE id=?3 AND status='running'",
                params![result.to_string(), now(), jid],
            )?;
            emit_event(&tx, &jid, None, "job_completed", &json!({ "digest_id": digest_id, "reused_steps": reused_steps }))?;
            tx.commit()?;
            Ok(())
        })
        .await
}

async fn resume_job(
    State(state): State<AppState>,
    Path(parent_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Accepted> {
    let confirm_unknown_remote = body
        .get("confirm_unknown_remote")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let pid = parent_id.clone();
    let (receipt, spawn_kind) = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if let Some(existing) = jobs::retry_receipt(&tx, &pid)? {
                tx.commit()?;
                return Ok((existing, None));
            }
            let job = store::job(&tx, &pid)?;
            let status = job["status"].as_str().unwrap_or_default();
            let kind = job["kind"].as_str().unwrap_or_default().to_owned();
            if status == "completed" {
                return Err(jobs::conflict("该任务已完成发布，无需恢复"));
            }
            if status == "cancelled" {
                return Err(jobs::conflict("已取消的任务不能恢复，请重新提交"));
            }
            if status != "failed" {
                return Err(jobs::conflict("只有已中断或失败的任务可以恢复"));
            }
            let (recipe, scope, remote_state, resumable): (
                Option<String>,
                Option<String>,
                String,
                bool,
            ) = tx.query_row(
                "SELECT recipe, scope, remote_state, resumable FROM jobs WHERE id=?1",
                [&pid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            if remote_state == "unknown" && !confirm_unknown_remote {
                return Err(jobs::conflict(
                    "该任务上次中断时存在状态未知的远程收费操作，已暂停；请先核对外部状态并传 confirm_unknown_remote=true 后再恢复",
                ));
            }
            if kind != DIGEST_JOB {
                if !resumable {
                    return Err(jobs::conflict("该任务类型不支持断点恢复，请使用重试或重新提交"));
                }
                return Err(jobs::conflict("请通过任务重试接口继续该任务"));
            }
            let recipe_str = recipe.ok_or_else(|| jobs::conflict("任务参数缺失，无法恢复"))?;
            let notebook_id = job["notebook_id"]
                .as_str()
                .ok_or_else(|| ApiError::missing("笔记本"))?
                .to_owned();
            store::notebook(&tx, &notebook_id)?;
            // Never publish twice if an ancestor somehow already published.
            let root = root_job_id(&tx, &pid)?;
            let already: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM notebook_digests WHERE root_job_id=?1)",
                [&root],
                |r| r.get(0),
            )?;
            if already {
                return Err(jobs::conflict("该任务链的结果已经发布，不能重复发布"));
            }
            let new_id = id();
            let ts = now();
            tx.execute(
                "INSERT INTO jobs(id, kind, status, phase, source_id, notebook_id, created_at, updated_at, recipe, scope, retry_of, resumable, remote_state)
                 VALUES(?1, ?2, 'queued', 'queued', NULL, ?3, ?4, ?4, ?5, ?6, ?7, 1, 'none')",
                params![new_id, DIGEST_JOB, notebook_id, ts, recipe_str, scope, pid],
            )?;
            emit_event(
                &tx,
                &new_id,
                None,
                "job_resumed",
                &json!({ "retry_of": pid, "confirm_unknown_remote": confirm_unknown_remote }),
            )?;
            let receipt = store::job(&tx, &new_id)?;
            tx.commit()?;
            Ok((receipt, Some(new_id)))
        })
        .await?;

    if let Some(new_id) = spawn_kind {
        spawn_digest_runner(state, new_id);
    }
    Ok((StatusCode::ACCEPTED, Json(receipt)))
}

async fn job_center(State(state): State<AppState>) -> Result<Json<Value>> {
    let jobs = state
        .db_read(|db| {
            let mut stmt = db.prepare(
                "SELECT id FROM jobs
                 ORDER BY status IN ('queued','running') DESC, updated_at DESC, rowid DESC
                 LIMIT 100",
            )?;
            let ids = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let mut list = Vec::with_capacity(ids.len());
            for jid in ids {
                let mut item = store::job(db, &jid)?;
                let (step_count, completed_steps, unknown_steps): (i64, i64, i64) = db.query_row(
                    "SELECT COUNT(*),
                            COALESCE(SUM(CASE WHEN state='completed' THEN 1 ELSE 0 END), 0),
                            COALESCE(SUM(CASE WHEN state='unknown_remote' THEN 1 ELSE 0 END), 0)
                     FROM workflow_steps WHERE job_id=?1",
                    [&jid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                let last_evt = last_event_id(db, &jid)?;
                item["step_summary"] = json!({
                    "total": step_count,
                    "completed": completed_steps,
                    "unknown_remote": unknown_steps,
                });
                item["last_event_id"] = json!(last_evt);
                list.push(item);
            }
            Ok(list)
        })
        .await?;
    Ok(Json(json!({ "jobs": jobs })))
}

async fn job_steps_detail(
    State(state): State<AppState>,
    Path(job_id): Path<String>,
) -> Result<Json<Value>> {
    let result = state
        .db_read(move |db| {
            let job = store::job(db, &job_id)?;
            let steps = list_steps(db, &job_id)?;
            let events = list_events(db, &job_id, 0)?;
            let last_evt = last_event_id(db, &job_id)?;
            let root = root_job_id(db, &job_id)?;
            let lineage_steps = if root != job_id {
                list_steps(db, &root)?
            } else {
                vec![]
            };
            Ok(json!({
                "job": job,
                "root_job_id": root,
                "steps": steps,
                "root_steps": lineage_steps,
                "events": events,
                "last_event_id": last_evt,
            }))
        })
        .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventCursor {
    #[serde(default)]
    after_seq: i64,
}

async fn job_events_detail(
    State(state): State<AppState>,
    Path(job_id): Path<String>,
    Query(cursor): Query<EventCursor>,
) -> Result<Json<Value>> {
    if cursor.after_seq < 0 {
        return Err(ApiError::validation("事件游标必须是非负整数"));
    }
    let result = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let job = store::job(&tx, &job_id)?;
            let events = list_events(&tx, &job_id, cursor.after_seq)?;
            let last_evt = last_event_id(&tx, &job_id)?;
            tx.commit()?;
            // last_event_id is the high water mark, not a safe resume point
            // for a 200-row page. Advance only past rows actually delivered.
            let next = events.last().and_then(|e| e["seq"].as_i64()).unwrap_or(cursor.after_seq);
            Ok(json!({
                "job_id": job_id,
                "status": job["status"],
                "phase": job["phase"],
                "progress": job["progress"],
                "next_after_seq": next,
                "has_more": next < last_evt,
                "events": events,
                "last_event_id": last_evt,
            }))
        })
        .await?;
    Ok(Json(result))
}

/// Start background polling for deferred (`not_before`) jobs when running inside
/// a Tokio runtime. On startup, any missed-sleep past-due jobs are picked up
/// immediately; while the app is closed no wakeup is promised.
pub(crate) fn spawn_scheduler(state: AppState) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(250));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut workers = JoinSet::new();
        let mut in_flight = HashMap::<TaskId, String>::new();
        loop {
            interval.tick().await;
            while let Some(finished) = workers.try_join_next_with_id() {
                match finished {
                    Ok((task, ())) => {
                        in_flight.remove(&task);
                    }
                    Err(error) => {
                        in_flight.remove(&error.id());
                        eprintln!("scheduled job runner interrupted");
                    }
                }
            }
            if state.job_slots.available_permits() == 0
                || state
                    .scheduler_paused
                    .try_read()
                    .map_or(true, |paused| *paused)
            {
                continue;
            }
            let current = now();
            let Ok(due) = state.db_read(move |db| due_jobs(db, &current)).await else {
                continue;
            };
            for (job_id, kind) in due {
                if in_flight.values().any(|id| id == &job_id) {
                    continue;
                }
                let Ok(permit) = state.job_slots.clone().try_acquire_owned() else {
                    break;
                };
                let Ok(scheduler) = state.scheduler_paused.clone().try_read_owned() else {
                    break;
                };
                if *scheduler {
                    break;
                }
                let state = state.clone();
                let dispatched = job_id.clone();
                let worker = workers.spawn(async move {
                    // The main process can pause only when no scheduled worker
                    // holds this guard, even before the worker has claimed its row.
                    let (_permit, _scheduler) = (permit, scheduler);
                    match kind.as_str() {
                        DIGEST_JOB => {
                            let result = execute_digest_job(&state, &dispatched).await;
                            record_digest_failure(&state, dispatched, result).await;
                        }
                        ARTIFACT_JOB => {
                            if let Err(error) = run_scheduled_generation(state, dispatched).await {
                                eprintln!(
                                    "scheduled artifact job could not finish ({})",
                                    error.code
                                );
                            }
                        }
                        _ => {}
                    }
                });
                in_flight.insert(worker.id(), job_id);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_db() -> (Connection, String) {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let nb = store::create_notebook(&db, "T10 Test", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let _ = store::insert_library_source_with_identity(
            &db,
            Some(&nb),
            "Paper A",
            "text",
            vec![store::Page {
                page: None,
                text: "Sample deterministic measurement 42 mM.".into(),
            }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        (db, nb)
    }

    #[test]
    fn deferred_schedule_fake_clock_due_missed_and_cancelled() {
        let (db, nb) = setup_db();
        let recipe = serde_json::to_string(&DigestRecipe {
            notebook_id: nb.clone(),
            source_ids: None,
        })
        .unwrap();
        // Insert two scheduled jobs for 12:00:00Z.
        for jid in ["sched-1", "sched-cancelled"] {
            db.execute(
                "INSERT INTO jobs(id, kind, status, phase, notebook_id, created_at, updated_at, recipe, scope, not_before, resumable, remote_state)
                 VALUES(?1, ?2, 'queued', 'scheduled', ?3, '2026-12-08T11:00:00.000Z', '2026-12-08T11:00:00.000Z', ?4, ?3, '2026-12-08T12:00:00.000Z', 1, 'none')",
                params![jid, DIGEST_JOB, nb, recipe],
            )
            .unwrap();
        }
        // Cancel one before due time.
        db.execute(
            "UPDATE jobs SET status='cancelled' WHERE id='sched-cancelled'",
            [],
        )
        .unwrap();

        // Before not_before: nothing due.
        assert!(evaluate_due_jobs(&db, "2026-12-08T11:59:59.999Z").unwrap().is_empty());

        // Simulated restart while still scheduled must NOT mark scheduled job failed.
        store::initialize(&db).unwrap();
        let status: String = db
            .query_row("SELECT status FROM jobs WHERE id='sched-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "queued");

        // Exact due time: sched-1 becomes due, cancelled stays excluded.
        assert_eq!(
            evaluate_due_jobs(&db, "2026-12-08T12:00:00.000Z").unwrap(),
            vec!["sched-1".to_owned()]
        );

        // Missed sleep (hours later): still due.
        assert_eq!(
            evaluate_due_jobs(&db, "2026-12-08T18:30:00.000Z").unwrap(),
            vec!["sched-1".to_owned()]
        );
    }

    #[test]
    fn artifact_jobs_resume_only_if_no_runner_claimed_the_schedule() {
        let (db, notebook_id) = setup_db();
        let deadline = "2026-12-08T12:00:00.000Z";
        for (id, kind, status, phase) in [
            ("unclaimed", ARTIFACT_JOB, "queued", "scheduled"),
            ("sent", ARTIFACT_JOB, "running", "provider"),
            ("unsupported", "source_import", "queued", "scheduled"),
        ] {
            db.execute(
                "INSERT INTO jobs(id,kind,status,phase,notebook_id,created_at,updated_at,recipe,not_before,resumable)
                 VALUES(?1,?2,?3,?4,?5,?6,?6,'{}',?6,1)",
                params![id, kind, status, phase, notebook_id, deadline],
            )
            .unwrap();
        }
        assert!(
            begin_step(
                &db,
                "sent",
                "generate_sections",
                StepKind::RemoteUnknown,
                "fixture",
                None
            )
            .unwrap()
            .is_some()
        );

        store::initialize(&db).unwrap();
        let pending = store::job(&db, "unclaimed").unwrap();
        assert_eq!(pending["status"], "queued");
        assert_eq!(pending["phase"], "scheduled");
        let sent = store::job(&db, "sent").unwrap();
        assert_eq!(sent["status"], "failed");
        assert_eq!(sent["remote_state"], "unknown");
        assert_eq!(sent["resumable"], false);
        assert!(sent["error"].as_str().unwrap().contains("未自动重试"));
        assert_eq!(
            list_steps(&db, "sent").unwrap()[0]["state"],
            "unknown_remote"
        );
        assert_eq!(
            evaluate_due_jobs(&db, deadline).unwrap(),
            vec!["unclaimed".to_owned()]
        );
    }

    #[test]
    fn remote_unknown_step_pauses_on_restart_and_deterministic_step_is_reusable() {
        let (db, nb) = setup_db();
        let recipe = serde_json::to_string(&DigestRecipe {
            notebook_id: nb.clone(),
            source_ids: None,
        })
        .unwrap();
        db.execute(
            "INSERT INTO jobs(id, kind, status, phase, notebook_id, created_at, updated_at, recipe, scope, resumable, remote_state)
             VALUES('job-1', ?1, 'running', 'provider', ?2, ?3, ?3, ?4, ?2, 1, 'none')",
            params![DIGEST_JOB, nb, now(), recipe],
        )
        .unwrap();
        let (digest, manifest) = notebook_scope_digest(&db, &nb, None).unwrap();
        let s1 = begin_step(&db, "job-1", "collect_manifest", StepKind::LocalDeterministic, &digest, None)
            .unwrap()
            .unwrap();
        assert!(complete_step(&db, &s1, "job-1", "collect_manifest", &manifest).unwrap());
        let _s2 = begin_step(
            &db,
            "job-1",
            "remote_call",
            StepKind::RemoteUnknown,
            &digest,
            Some("ext-req-1"),
        )
        .unwrap()
        .unwrap();

        // Simulate abrupt restart.
        store::initialize(&db).unwrap();

        let job = store::job(&db, "job-1").unwrap();
        assert_eq!(job["status"], "failed");
        assert_eq!(job["remote_state"], "unknown");
        assert_eq!(job["resumable"], true);

        let steps = list_steps(&db, "job-1").unwrap();
        assert_eq!(steps[0]["state"], "completed");
        assert_eq!(steps[1]["state"], "unknown_remote");

        // Child resume job can reuse completed step 1 via lineage.
        db.execute(
            "INSERT INTO jobs(id, kind, status, phase, notebook_id, created_at, updated_at, recipe, scope, retry_of, resumable, remote_state)
             VALUES('job-2', ?1, 'running', 'prepare', ?2, ?3, ?3, ?4, ?2, 'job-1', 1, 'none')",
            params![DIGEST_JOB, nb, now(), recipe],
        )
        .unwrap();
        let reused = find_reusable_output(&db, "job-2", "collect_manifest", &digest).unwrap();
        assert!(reused.is_some());
        assert_eq!(reused.unwrap().1, manifest);
    }
}
