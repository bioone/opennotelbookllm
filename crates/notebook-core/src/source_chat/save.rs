//! Save committed source replies as independent notes.
use super::{MAX_TITLE, link_revision, session, stored_outcome, validate_fields};
use crate::{
    ApiError, AppState, Result,
    grounded_reply::{Outcome, REFUSAL},
    jobs, live_chat, note_origins, optional_text, retrieval, store,
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::Value;

pub(super) async fn save(
    State(state): State<AppState>,
    Path((notebook, source, sid, message)): Path<(String, String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    validate_fields(&body, &["request_id", "title", "content"])?;
    if body.get("request_id").is_none() {
        return Err(ApiError::validation("保存资料回答必须提交 request_id"));
    }
    let request_id = live_chat::turn_id(&body, true)?;
    let requested_title = super::title(&body)?;
    let requested_content = optional_text(&body, "content", 2_000_000)?;
    Ok(Json(state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        link_revision(&tx, &notebook, &source)?;
        session(&tx, &source, &sid)?;
        let row = tx.query_row(
            "SELECT question,answer,citations,answer_outcome FROM source_chat_turns WHERE id=?1 AND session_id=?2",
            params![message, sid],
            |row| Ok((
                row.get::<_, String>(0)?, row.get::<_, String>(1)?,
                row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?,
            )),
        ).optional()?.ok_or_else(|| ApiError::missing("资料回答"))?;
        let (question, answer, snapshots, raw_outcome) = row;
        let outcome = stored_outcome(raw_outcome.as_deref())?;
        let snapshots: Vec<Value> = serde_json::from_str(&snapshots)?;
        if snapshots.iter().any(|item| item["source_id"].as_str() != Some(source.as_str()))
            || (outcome == Some(Outcome::Insufficient) && (answer != REFUSAL || !snapshots.is_empty()))
        {
            return Err(ApiError::validation("已保存资料回答的证据快照无效"));
        }
        let title = requested_title.unwrap_or_else(|| question.trim().chars().take(MAX_TITLE).collect());
        let content = requested_content.unwrap_or_else(|| answer.clone());
        let body_hash = retrieval::hash(&content);
        // Source turns and notebook messages have independent ID namespaces.
        let origin = format!("source-chat:{message}");
        let existing = tx.query_row(
            "SELECT n.id,n.notebook_id,n.title,o.origin_message_id,o.saved_body_hash
             FROM note_origins o JOIN notes n ON n.id=o.note_id WHERE o.save_request_id=?1",
            [&request_id],
            |row| Ok((
                row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?,
            )),
        ).optional()?;
        let note_id = match existing {
            Some((note_id, owner, saved_title, saved_origin, saved_hash)) => {
                if owner != notebook || saved_title != title
                    || saved_origin.as_deref() != Some(origin.as_str())
                    || saved_hash.as_deref() != Some(body_hash.as_str())
                {
                    return Err(jobs::conflict("该保存请求已用于不同内容，请使用新的 request_id"));
                }
                note_id
            }
            None => {
                let note = store::create_note(&tx, &notebook, &title, &content, "answer")?;
                let note_id = note["id"].as_str()
                    .ok_or_else(|| ApiError::internal("保存的资料回答笔记缺少 ID"))?
                    .to_owned();
                note_origins::insert(&tx, &note_id, Some(&origin), &answer, &snapshots, &request_id, Some(&body_hash))?;
                note_id
            }
        };
        let detail = store::note_detail(&tx, &note_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?))
}
