//! Saving a committed answer as a note, together with the evidence that answer
//! actually carried.
//!
//! The snapshots describe only what the original answer attached. They are never
//! rebuilt from `[n]` markers in the body, from text similarity, or from the
//! caller's request, so a later edit cannot silently re-point an old citation.
use crate::{ApiError, Result, id, now, retrieval, store};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(crate) const MAX_SNAPSHOTS: usize = retrieval::MAX_CITATIONS_PER_TURN;
const MAX_ANSWER: usize = 1_000_000;
pub(crate) const MAX_EXCERPT: usize = 1400;
const MAX_TITLE: usize = 500;

fn conflict(message: &str) -> ApiError {
    ApiError {
        status: axum::http::StatusCode::CONFLICT,
        code: "conflict",
        message: message.into(),
    }
}

fn valid_request_id(value: &str) -> Result<()> {
    if !uuid::Uuid::parse_str(value).is_ok_and(|uuid| {
        uuid.get_variant() == uuid::Variant::RFC4122
            && uuid.get_version() == Some(uuid::Version::Random)
            && uuid.to_string() == value
    }) {
        return Err(ApiError::validation("request_id 必须是标准小写 v4 UUID"));
    }
    Ok(())
}

/// Validates one persisted citation snapshot. The stored content hash must match
/// the stored excerpt, so a tampered bundle cannot present invented evidence.
fn validate_snapshot(citation: &Value, seen: &mut std::collections::HashSet<u64>) -> Result<()> {
    let label = citation["label"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or_else(|| ApiError::validation("引用编号无效"))?;
    if !seen.insert(label) {
        return Err(ApiError::validation("引用编号重复"));
    }
    let text = citation["content"]
        .as_str()
        .ok_or_else(|| ApiError::validation("引用快照内容无效"))?;
    // Source Chat previously cited the actual UTF-8 prefix it sent, which
    // can be larger than a notebook-chat chunk. It has no page or chunk ID.
    let valid = match citation["kind"].as_str() {
        Some("source_excerpt") => !text.trim().is_empty()
            && !text.contains('\0')
            && text.len() <= crate::source_chat::INPUT_CEILING
            && citation["page"].is_null()
            && citation["chunk_id"].is_null(),
        Some("insight") => text.chars().count() <= retrieval::CONTEXT_CHAR_BUDGET,
        _ => text.chars().count() <= MAX_EXCERPT,
    };
    if !valid {
        return Err(ApiError::validation("引用快照内容无效"));
    }
    let digest = citation["content_hash"]
        .as_str()
        .ok_or_else(|| ApiError::validation("引用快照缺少内容摘要"))?;
    if digest != retrieval::hash(text) {
        return Err(ApiError::validation("引用快照校验失败，未保存笔记"));
    }
    let page = &citation["page"];
    if !(page.is_null() || page.as_i64().is_some_and(|p| (1..=100_000).contains(&p))) {
        return Err(ApiError::validation("引用页码无效"));
    }
    Ok(())
}

pub(crate) struct SaveRequest {
    pub notebook_id: String,
    pub message_id: String,
    pub title: String,
    pub edited_content: Option<String>,
    pub request_id: String,
}

/// Reads the committed assistant message and its notebook, refusing anything
/// that is not a committed answer in the requested notebook.
fn committed_answer(
    db: &Connection,
    notebook_id: &str,
    message_id: &str,
) -> Result<(String, Value)> {
    let row: Option<(String, String, String, String)> = db
        .query_row(
            "SELECT m.role,m.content,m.citations,s.notebook_id
             FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.id=?1",
            [message_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((role, content, citations, owner)) = row else {
        return Err(ApiError::missing("消息"));
    };
    if role != "assistant" {
        return Err(ApiError::validation("只能保存已提交的回答，不能保存用户提问"));
    }
    if owner != notebook_id {
        return Err(ApiError::validation("该回答不属于当前笔记本，未保存笔记"));
    }
    if content.chars().count() > MAX_ANSWER {
        return Err(ApiError::validation("回答过长，无法保存为笔记"));
    }
    let parsed: Value = serde_json::from_str(&citations)?;
    Ok((content, parsed))
}

pub(crate) fn save(db: &mut Connection, request: SaveRequest) -> Result<Value> {
    valid_request_id(&request.request_id)?;
    let title = request.title.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE {
        return Err(ApiError::validation("笔记标题须为 1 至 500 个字符"));
    }
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

    // A retried save reuses its request ID. The same key with different input is
    // a conflict rather than a silent overwrite.
    if let Some(existing) = tx
        .query_row(
            "SELECT o.note_id,o.origin_message_id,o.original_answer,n.notebook_id,n.title,n.content
             FROM note_origins o JOIN notes n ON n.id=o.note_id WHERE o.save_request_id=?1",
            [&request.request_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?
    {
        let (note_id, origin_message, original_answer, notebook, stored_title, stored_body) =
            existing;
        // Compare the resolved body: omitting `content` means "save the original
        // answer", so a plain retry must still replay.
        let wanted = request
            .edited_content
            .clone()
            .unwrap_or_else(|| original_answer.clone());
        let same = origin_message.as_deref() == Some(request.message_id.as_str())
            && notebook == request.notebook_id
            && stored_title == title
            && stored_body == wanted;
        if !same {
            return Err(conflict("该保存请求已用于不同的内容；请重新保存并使用新的 request_id"));
        }
        let detail = store::note_detail(&tx, &note_id)?;
        tx.commit()?;
        return Ok(json!({"note": detail, "replayed": true}));
    }

    let (original_answer, citations) =
        committed_answer(&tx, &request.notebook_id, &request.message_id)?;
    let citations = citations
        .as_array()
        .cloned()
        .ok_or_else(|| ApiError::validation("回答的引用记录无效"))?;
    if citations.len() > MAX_SNAPSHOTS {
        return Err(ApiError::validation("回答的引用数量超出本版上限"));
    }
    let mut seen = std::collections::HashSet::new();
    for citation in &citations {
        validate_snapshot(citation, &mut seen)?;
    }

    let body = request
        .edited_content
        .clone()
        .unwrap_or_else(|| original_answer.clone());
    let note_id = id();
    let timestamp = now();
    tx.execute(
        "INSERT INTO notes(id,notebook_id,title,content,kind,created_at,updated_at)
         VALUES(?1,?2,?3,?4,'answer',?5,?5)",
        params![note_id, request.notebook_id, title, body, timestamp],
    )?;
    tx.execute(
        "INSERT INTO note_origins(note_id,origin_message_id,original_answer,original_answer_hash,snapshots,save_request_id,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            note_id,
            request.message_id,
            original_answer,
            retrieval::hash(&original_answer),
            serde_json::to_string(&citations)?,
            request.request_id,
            timestamp
        ],
    )?;
    store::touch(&tx, &request.notebook_id)?;
    // This path writes its own note row, so it records the revision too: the
    // body still is the committed answer, and the evidence that answer carried
    // belongs to that revision.
    crate::note_revisions::record(&tx, &note_id)?;
    crate::note_revisions::attach_origin(
        &tx,
        &note_id,
        crate::note_revisions::ORIGIN_ANSWER,
        &origin_snapshot(&original_answer, &citations, &request.request_id, None),
    )?;
    let detail = store::note_detail(&tx, &note_id)?;
    tx.commit()?;
    Ok(json!({"note": detail, "replayed": false}))
}

/// Drops the message link when a session is deleted. The saved note, its
/// original answer and its snapshots all survive. This app deletes chats by
/// session, which cascades to their messages.
pub(crate) fn unlink_session(db: &Connection, session_id: &str) -> Result<()> {
    db.execute(
        "UPDATE note_origins SET origin_message_id=NULL
         WHERE origin_message_id IN (SELECT id FROM messages WHERE session_id=?1)",
        [session_id],
    )?;
    Ok(())
}

/// Records provenance for an Ask note or restores it from a bundle. The
/// original answer and the initially generated note body have separate hashes.
pub(crate) fn insert(
    db: &Connection,
    note_id: &str,
    message_id: Option<&str>,
    original_answer: &str,
    snapshots: &[Value],
    request_id: &str,
    saved_body_hash: Option<&str>,
) -> Result<()> {
    if original_answer.chars().count() > MAX_ANSWER {
        return Err(ApiError::validation("原始回答过长"));
    }
    if saved_body_hash.is_some_and(|hash| {
        hash.len() != 64
            || !hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) {
        return Err(ApiError::validation("初次保存笔记的摘要无效"));
    }
    validate_snapshots(snapshots)?;
    db.query_row("SELECT id FROM notes WHERE id=?1", [note_id], |r| {
        r.get::<_, String>(0)
    })?;
    db.execute(
        "INSERT INTO note_origins(note_id,origin_message_id,original_answer,original_answer_hash,snapshots,save_request_id,created_at,saved_body_hash)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            note_id,
            message_id,
            original_answer,
            retrieval::hash(original_answer),
            serde_json::to_string(snapshots)?,
            request_id,
            now(),
            saved_body_hash
        ],
    )?;
    // The note this provenance belongs to records it on its current revision, so
    // an export of that revision can carry the evidence it was written from.
    crate::note_revisions::record(db, note_id)?;
    crate::note_revisions::attach_origin(
        db,
        note_id,
        crate::note_revisions::ORIGIN_ANSWER,
        &origin_snapshot(original_answer, snapshots, request_id, saved_body_hash),
    )?;
    Ok(())
}

/// The provenance of one revision, in the shape both a bundle and a note
/// revision keep: the original answer, its hash, the evidence snapshots that
/// answer actually carried, and the save request that produced it.
pub(crate) fn origin_snapshot(
    original_answer: &str,
    snapshots: &[Value],
    request_id: &str,
    saved_body_hash: Option<&str>,
) -> Value {
    let mut origin = json!({
        "original_answer": original_answer,
        "original_answer_hash": retrieval::hash(original_answer),
        "snapshots": snapshots,
        "save_request_id": request_id,
    });
    if let Some(saved) = saved_body_hash {
        origin["saved_body_hash"] = json!(saved);
    }
    origin
}

pub(crate) fn validate_snapshots(citations: &[Value]) -> Result<()> {
    if citations.len() > MAX_SNAPSHOTS {
        return Err(ApiError::validation("导入的引用快照数量超出本版上限"));
    }
    let source_excerpts = citations.iter().filter(|item| item["kind"] == "source_excerpt").count();
    if source_excerpts > 1 || (source_excerpts == 1
        && citations.iter().filter_map(|item| item["content"].as_str())
            .map(str::len).sum::<usize>() > crate::source_chat::INPUT_CEILING)
    {
        return Err(ApiError::validation("资料对话的引用快照超过原问答的证据范围"));
    }
    let mut seen = std::collections::HashSet::new();
    for citation in citations {
        validate_snapshot(citation, &mut seen)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(kind: &str, text: &str) -> Value {
        json!({"kind":kind,"label":1,"page":null,"content":text,"content_hash":retrieval::hash(text)})
    }

    #[test]
    fn a_source_chat_excerpt_obeys_the_original_utf8_bound() {
        let limit = crate::source_chat::INPUT_CEILING;
        let mut text = "潮".repeat(limit / 3);
        text.push_str(&"x".repeat(limit % 3));
        assert_eq!(text.len(), limit);
        validate_snapshots(&[snapshot("source_excerpt", &text)]).unwrap();
        text.push('x');
        assert!(validate_snapshots(&[snapshot("source_excerpt", &text)]).is_err());
        assert!(validate_snapshots(&[snapshot("source", &"x".repeat(MAX_EXCERPT + 1))]).is_err());
    }
}
