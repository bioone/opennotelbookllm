//! Explicit, per-revision human decisions. Review history travels with the
//! scene audit, not with the mutable live page or a reused audio file.
use super::*;
use crate::jobs::conflict;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Review {
    request_id: String,
    revision_id: String,
    page_id: String,
    decision: String,
}

pub(super) fn describe(scene: &mut Value, evidence: &Value) {
    if scene["content_review"] != "unreviewed" {
        return;
    }
    if let Some(review) = evidence["reviews"].as_array().and_then(|rows| rows.last())
        && review["revision_id"] == scene["revision_id"]
        && review["content_sha256"] == evidence["binding"]["content_sha256"]
        && review["audio_sha256"] == evidence["binding"]["audio_sha256"]
        && matches!(review["decision"].as_str(), Some("approved" | "rejected"))
    {
        scene["content_review"] = review["decision"].clone();
        scene["reviewed_at"] = review["at"].clone();
    }
}

pub(super) fn carry_forward(evidence: &mut Value, previous: &Value) {
    if let Some(history) = previous.get("reviews") {
        evidence["reviews"] = history.clone();
    }
    let binding = &previous["binding"];
    if binding["revision_id"].is_string() {
        if binding["content_sha256"] == evidence["binding"]["content_sha256"]
            && binding["audio_sha256"] == evidence["binding"]["audio_sha256"]
        {
            evidence["binding"] = binding.clone();
        } else {
            // A → B → A is a new revision even if all A's bytes happen to match.
            let next = json!([binding["revision_id"], evidence["binding"]["revision_id"]]);
            evidence["binding"]["revision_id"] = json!(digest(next.to_string().as_bytes()));
        }
    }
}

pub(super) async fn review_scene(
    State(state): State<AppState>,
    Path((render, position)): Path<(String, i64)>,
    Json(input): Json<Review>,
) -> Result<Json<Value>> {
    if !matches!(input.decision.as_str(), "approved" | "rejected")
        || !uuid::Uuid::parse_str(&input.request_id)
            .is_ok_and(|v| v.to_string() == input.request_id)
        || input.revision_id.is_empty()
        || input.page_id.is_empty()
    {
        return Err(ApiError::validation("请提供场景版本、页面和有效审核操作"));
    }
    let lock = state.session_lock(&format!("video:{render}")).await;
    let _guard = lock.lock().await;
    let workspace = state.clone();
    let result = state
        .db(move |db| record(&workspace, db, &render, position, input))
        .await?;
    Ok(Json(result))
}

fn record(
    workspace: &AppState,
    db: &mut rusqlite::Connection,
    render: &str,
    position: i64,
    input: Review,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut audits = scene_revision::audits(&tx, render)?;
    let mut replay = false;
    for (pos, audit) in &audits {
        if let Some(old) = audit.evidence["reviews"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["request_id"] == input.request_id))
        {
            if *pos != position
                || old["revision_id"] != input.revision_id
                || old["decision"] != input.decision
                || audit.page_id != input.page_id
            {
                return Err(conflict("该审核请求已用于其他场景、版本或决定"));
            }
            replay = true;
        }
    }
    let audit = audits
        .get_mut(&position)
        .ok_or_else(|| conflict("场景缺少页面依据，请先重建"))?;
    let mut result = load_video(workspace, &tx, render, &[])?;
    let scene = result["scenes"]
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|scene| scene["position"] == position))
        .ok_or_else(|| ApiError::missing("视频场景"))?;
    if scene["revision_id"] != input.revision_id
        || audit.page_id != input.page_id
        || scene["source_state"] != "current"
        || !matches!(scene["audio_state"].as_str(), Some("valid" | "absent"))
        || !matches!(
            scene["content_review"].as_str(),
            Some("approved" | "rejected" | "unreviewed")
        )
    {
        return Err(conflict("场景版本、来源或旁白音频已变化，请刷新并重新核对"));
    }
    if !replay {
        let binding = &audit.evidence["binding"];
        let at = now();
        let entry = json!({"decision":input.decision,"request_id":input.request_id,"at":at,
                "revision_id":input.revision_id,"content_sha256":binding["content_sha256"],"audio_sha256":binding["audio_sha256"]});
        let history = audit.evidence["reviews"].take();
        let mut history = match history {
            Value::Null => Vec::new(),
            Value::Array(history) => history,
            _ => return Err(conflict("审核记录格式异常，请保留原有版本")),
        };
        history.push(entry);
        audit.evidence["reviews"] = Value::Array(history);
        tx.execute("UPDATE explainer_scenes SET evidence_json=?3,updated_at=?4 WHERE render_id=?1 AND position=?2",
                params![render,position,audit.evidence.to_string(),at])?;
        scene["content_review"] = json!(input.decision);
        scene["reviewed_at"] = json!(at);
    }
    tx.commit()?;
    Ok(result)
}
