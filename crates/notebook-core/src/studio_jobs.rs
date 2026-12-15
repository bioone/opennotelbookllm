//! Shared execution for Studio actions that used to run only inside an HTTP
//! handler. The domain store owns its result and calls Ticket::publish before
//! committing it. The existing jobs table owns the public task receipt.
use crate::{ApiError, AppState, Result, jobs, usage_ledger};
use axum::{Json, http::StatusCode};
use futures_util::FutureExt;
use serde::Serialize;
use serde_json::{Value, json};
use std::{future::Future, panic::AssertUnwindSafe};
use tokio::sync::oneshot;

mod admission;
mod lifecycle;
mod ticket;

pub(crate) use lifecycle::{cancel, cancel_for_notebook, fail, reconcile_on_startup};
pub(crate) use ticket::Ticket;

pub(crate) type Reply = (StatusCode, Json<Value>);
const STEP: &str = "generate";

pub(crate) fn is_studio_kind(kind: &str) -> bool {
    matches!(
        kind,
        "mind_map"
            | "quiz"
            | "learning_deck"
            | "learning_overview"
            | "infographic"
            | "video"
            | "short_video"
            | "cinematic_video"
            | "visual_answer"
            | "podcast_outline"
    )
}

/// The path target is part of the request fingerprint: e.g. two scenes in
/// the same video must not alias even if their HTTP bodies are identical.
pub(crate) async fn submit<T, F, Fut>(
    state: AppState,
    notebook: String,
    kind: &'static str,
    target: Option<String>,
    mut body: Value,
    work: F,
) -> Result<Reply>
where
    F: FnOnce(AppState, Value, Ticket) -> Fut + Send + 'static,
    Fut: Future<Output = Result<Json<T>>> + Send + 'static,
    T: Serialize + Send + 'static,
{
    let command = admission::Command::parse(notebook, kind, target, &mut body)?;
    let background = command.background;
    let (ack, admitted) = oneshot::channel();
    // A dropped HTTP request cannot split durable admission from execution.
    // Only the first submission owns a worker, including on concurrent POSTs.
    let worker = tokio::spawn(async move {
        let (receipt, launch) = command.admit(&state).await?;
        let _ = ack.send(receipt);
        let Some(launch) = launch else {
            return Ok(Value::Null);
        };
        let id = launch.id.clone();
        let mut changes = state.job_cancellations.subscribe();
        let operation = async {
            let _slot = state
                .job_slots
                .acquire()
                .await
                .map_err(|_| ApiError::internal("后台任务队列不可用"))?;
            let ticket = launch.claim(&state).await?;
            let operation = work(state.clone(), body, ticket.clone());
            let Json(entity) = usage_ledger::track(ticket.id(), operation).await?;
            ticket.confirm_commit(&state).await?;
            if background {
                Ok(Value::Null)
            } else {
                Ok(serde_json::to_value(entity)?)
            }
        };
        // Renderers own staged files and encoder shutdown. They observe the
        // same signal in their domain loops and must finish their cleanup.
        // Other requests can immediately release the shared execution slot.
        let run = async {
            if matches!(kind, "video" | "short_video" | "cinematic_video") {
                return operation.await;
            }
            tokio::pin!(operation);
            loop {
                tokio::select! {
                    result = &mut operation => return result,
                    Ok(()) = changes.changed() => {
                        let job_id = id.clone();
                        if state.db_read(move |db| Ok(crate::store::job(db, &job_id)?["status"] == "cancelled")).await? {
                            return Err(stopped());
                        }
                    }
                }
            }
        };
        let outcome = AssertUnwindSafe(run)
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err(ApiError::internal("生成任务意外中断")));
        if let Err(error) = &outcome {
            let message = lifecycle::error_label(error.code);
            state
                .db(move |db| lifecycle::fail(db, &id, message))
                .await?;
        }
        outcome
    });
    if background && let Ok(receipt) = admitted.await {
        return Ok((StatusCode::ACCEPTED, Json(receipt)));
    }
    let value = worker
        .await
        .map_err(|_| ApiError::internal("生成任务异常终止"))??;
    Ok((StatusCode::OK, Json(value)))
}

fn receipt(job: &Value) -> Value {
    json!({
        "job_id": job["id"], "status": job["status"],
        "kind": job["kind"], "notebook_id": job["notebook_id"],
        "result_ref": job["result"]["result_ref"]
    })
}

fn stopped() -> ApiError {
    jobs::conflict("生成任务已取消或结束，未发布新的成果")
}
