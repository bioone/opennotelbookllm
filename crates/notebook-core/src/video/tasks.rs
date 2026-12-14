//! Studio admission for the deck's narrated render and individual scene updates.
//! Resolve ownership from persisted records, not from renderer-supplied metadata.
use super::*;
use crate::studio_jobs::{self, Reply, Ticket};

/// Keep the durable domain receipt in sync with Task Center cancellation.
/// The original version remains playable and late workers cannot publish it.
pub(crate) fn cancel_job(db: &rusqlite::Connection, id: &str) -> Result<()> {
    db.execute(
        "UPDATE cinematic_operations SET status='cancelled',updated_at=?1
         WHERE id=?2 AND status='running'",
        params![now(),id],
    )?;
    db.execute(
        "UPDATE short_videos SET active_render_id=NULL WHERE active_render_id=?1",
        [id],
    )?;
    Ok(())
}

pub(super) async fn check(state: &AppState, task: &Ticket) -> Result<()> {
    let task = task.clone();
    state.db_read(move |db| task.check(db)).await
}

pub(super) async fn create_video(
    State(state): State<AppState>,
    Path(deck): Path<String>,
    Json(body): Json<Value>,
) -> Result<Reply> {
    let id = deck.clone();
    let book = state
        .db_read(move |db| {
            db.query_row(
                "SELECT notebook_id FROM slide_decks WHERE id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .ok_or_else(|| ApiError::missing("幻灯片"))
        })
        .await?;
    studio_jobs::submit(
        state,
        book,
        "video",
        Some(format!("create:{deck}")),
        body,
        move |state, value, task| async move {
            let body = serde_json::from_value(value)
                .map_err(|_| ApiError::validation("讲解视频的场景参数无效"))?;
            render_requests::create_video(state, deck, body, task).await
        },
    )
    .await
}

pub(super) async fn replace_scene(
    State(state): State<AppState>,
    Path((render, position)): Path<(String, i64)>,
    Json(body): Json<Value>,
) -> Result<Reply> {
    let id = render.clone();
    let book = state
        .db_read(move |db| {
            db.query_row(
                "SELECT notebook_id FROM video_renders WHERE id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .ok_or_else(|| ApiError::missing("视频"))
        })
        .await?;
    studio_jobs::submit(
        state,
        book,
        "video",
        Some(format!("scene:{render}:{position}")),
        body,
        move |state, value, task| async move {
            let body = serde_json::from_value(value)
                .map_err(|_| ApiError::validation("视频场景参数无效"))?;
            render_requests::replace_scene(state, render, position, body, task).await
        },
    )
    .await
}
