//! Documents already own durable scheduling, input pins, journal steps and
//! versioned results. The immediate UI action queues a job due now via the
//! same path, without introducing a second job or a second paid call.
use super::{
    ARTIFACT_JOB, GenerateOptions, generate_and_publish, generation_provider, journal_generation,
    read_generation, schedule,
};
use crate::{ApiError, AppState, Result, id, now, retrieval};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{TransactionBehavior, params};
use serde_json::{Value, json};

pub(super) async fn generate_artifact(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
    Json(body): Json<Value>,
) -> Result<crate::studio_jobs::Reply> {
    match body.get("background") {
        Some(Value::Bool(true)) => {
            let options = GenerateOptions::parse(&body)?;
            let key = match body.get("client_request_id") {
                None => id(),
                Some(Value::String(raw)) => uuid::Uuid::parse_str(raw)
                    .map_err(|_| ApiError::validation("client_request_id 必须是 UUID"))?
                    .to_string(),
                Some(_) => return Err(ApiError::validation("client_request_id 必须是 UUID")),
            };
            let (_, Json(job)) = schedule::enqueue(state, notebook, options, key, None).await?;
            Ok((
                StatusCode::ACCEPTED,
                Json(json!({
                    "job_id":job["id"], "kind":job["kind"], "notebook_id":job["notebook_id"],
                    "status":job["status"], "result":job["result"]
                })),
            ))
        }
        None | Some(Value::Bool(false)) => {
            if body.get("client_request_id").is_some() {
                return Err(ApiError::validation("仅后台任务支持 client_request_id"));
            }
            synchronous(State(state), Path(notebook), Json(body))
                .await
                .map(|value| (StatusCode::OK, value))
        }
        _ => Err(ApiError::validation("background 必须是布尔值")),
    }
}

async fn synchronous(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let options = GenerateOptions::parse(&body)?;
    let prepared = state
        .db_read(move |db| read_generation(db, notebook_id, options, true))
        .await?;
    let provider = generation_provider(&state, &prepared).await?;
    let job_id = id();
    let jid = job_id.clone();
    let nb_for_job = prepared.notebook_id.clone();
    let input_digest = retrieval::hash(&prepared.scope_snapshot.to_string());
    let step_id = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now();
        tx.execute(
            "INSERT INTO jobs(id, kind, status, phase, source_id, notebook_id, created_at, updated_at, progress_done, progress_total, resumable, remote_state)
             VALUES(?1, ?2, 'running', 'provider', NULL, ?3, ?4, ?4, 1, 2, 0, 'none')",
            params![jid, ARTIFACT_JOB, nb_for_job, ts],
        )?;
        let step = journal_generation(&tx, &jid, &input_digest)?;
        tx.commit()?;
        Ok(step)
    }).await?;
    generate_and_publish(&state, prepared, provider, job_id, step_id, None)
        .await
        .map(Json)
}
