//! Observe a durable Ask without owning (or replaying) its provider work.
use super::status;
use crate::{ApiError, AppState, Result, live_chat, store};
use axum::{
    extract::{Path, State},
    response::{
        IntoResponse, Response,
        sse::{KeepAlive, Sse},
    },
};
use futures_util::stream;
use serde_json::{Value, json};

pub(super) async fn subscribe(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response> {
    let updates = state.ask_updates.subscribe(); // Subscribe before the first snapshot.
    let initial = status(&state, Some(id.clone()))
        .await?
        .ok_or_else(|| ApiError::missing("Ask 研究"))?;
    let stream = stream::unfold(
        (state, id, updates, Some(initial), false),
        |(state, id, mut updates, first, done)| async move {
            if done {
                return None;
            }
            let snapshot = match first {
                Some(initial) => Ok(initial),
                None => {
                    updates.changed().await.ok()?;
                    status(&state, Some(id.clone()))
                        .await
                        .and_then(|value| value.ok_or_else(|| ApiError::missing("Ask 研究")))
                }
            };
            let (event, terminal) = match snapshot {
                Ok(receipt) => {
                    let (kind, finished) = match receipt["status"].as_str() {
                        Some("completed") => ("complete", true),
                        Some("cancelled") => ("cancelled", true),
                        Some("failed") => ("failed", true),
                        _ => ("status", false),
                    };
                    (json!({"type":kind,"receipt":receipt}), finished)
                }
                Err(error) => (error_event(error), true),
            };
            Some((
                live_chat::event(event),
                (state, id, updates, None, terminal),
            ))
        },
    );
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}

fn error_event(error: ApiError) -> Value {
    json!({"type":"error","code":error.code,"message":error.message})
}

pub(super) async fn wait_cancel(state: &AppState, id: &str) -> Result<()> {
    let mut updates = state.ask_updates.subscribe();
    loop {
        let id = id.to_owned();
        if state
            .db(move |db| Ok(store::job(db, &id)?["status"] == "cancelled"))
            .await?
        {
            return Ok(());
        }
        updates
            .changed()
            .await
            .map_err(|_| ApiError::internal("研究状态通道已关闭"))?;
    }
}
