//! Resolving one citation from a saved answer against the workspace as it is now.
//!
//! The snapshot is always readable. Opening the *current* material is a separate,
//! replayable server-side check: the note, the notebook, the label and the
//! original answer must belong together, and the cited material must still be
//! visible and byte-for-byte the text the answer cited. Nothing here upgrades a
//! citation on the strength of a matching ID, title, text prefix or page number.
use crate::{
    ApiError, Result, evidence, retrieval, store,
    source_imports::raw_digest,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

/// The three honest outcomes, plus "not visible any more".
/// The largest a managed original can legitimately be, in bytes.
const ORIGINAL_CEILING: u64 = 50 * 1024 * 1024;

pub(crate) const SNAPSHOT_ONLY: &str = "snapshot_only";
pub(crate) const CURRENT_TEXT_MATCH: &str = "current_text_match";
pub(crate) const VERIFIED_ORIGINAL: &str = "verified_original";
pub(crate) const UNAVAILABLE: &str = "unavailable";

fn unavailable(reason: &str, citation: &Value) -> Result<Value> {
    Ok(json!({
        "status": UNAVAILABLE,
        "open_current": false,
        "reason": reason,
        "citation": citation,
    }))
}

fn snapshot_only(reason: &str, citation: &Value, generation_proven: bool) -> Result<Value> {
    Ok(json!({
        "status": SNAPSHOT_ONLY,
        "open_current": false,
        "generation_proven": generation_proven,
        "reason": reason,
        "citation": citation,
    }))
}

/// Whether the answer's recorded scope still covers this material with the same
/// revision. Without a live origin message there is no stamp, so the membership
/// generation the answer was written against cannot be proven.
/// Whether the membership and version the answer was written against still
/// match the live workspace. Merely appearing in the recorded scope is not
/// enough: a source that was edited afterwards is still named there, but its
/// revision has moved, so the generation can no longer be proven.
fn generation_proven(
    db: &Connection,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    cited_id: &str,
    is_note: bool,
) -> bool {
    let Some(message_id) = origin_message_id else {
        return false;
    };
    let Ok(Some(scope)) = evidence::message_scope(db, message_id) else {
        return false;
    };
    if scope.notebook_id() != notebook_id {
        return false;
    }
    if is_note {
        let Some(recorded) = scope.note_revision(cited_id) else {
            return false;
        };
        matches!(evidence::live_note_revision(db, cited_id), Ok(Some(live)) if live == recorded)
    } else {
        let Some(recorded) = scope.source_revision(cited_id) else {
            return false;
        };
        matches!(
            evidence::live_source_revision(db, notebook_id, cited_id),
            Ok(Some(live)) if live == recorded
        )
    }
}

/// Proves the physical original: the source must carry a verified byte identity
/// and the managed file must still hash to it. A legacy row whose identity was
/// never verified stays unproven, however well its text matches.
fn verified_original(db: &Connection, assets: &std::path::Path, source_id: &str) -> bool {
    let Ok(identity) = db.query_row(
        "SELECT identity_key FROM sources WHERE id=?1",
        [source_id],
        |r| r.get::<_, String>(0),
    ) else {
        return false;
    };
    let Some(digest) = identity.strip_prefix(store::PDF_BYTES_PREFIX) else {
        return false;
    };
    let file = assets.join(format!("{source_id}.pdf"));
    match std::fs::symlink_metadata(&file) {
        // A managed original can never exceed the import ceiling, so anything
        // larger is not the file this source published and must not be hashed.
        Ok(meta) if meta.file_type().is_file() && meta.len() <= ORIGINAL_CEILING => {
            raw_digest(&file).is_ok_and(|actual| actual == digest)
        }
        _ => false,
    }
}

fn resolve_source(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    citation: &Value,
) -> Result<Value> {
    let Some(source_id) = citation["source_id"].as_str() else {
        return snapshot_only("引用没有可核对的资料 ID", citation, false);
    };
    let Some(chunk_id) = citation["chunk_id"].as_str() else {
        return snapshot_only("引用没有可核对的片段 ID", citation, false);
    };
    // The source must still be a member of this notebook.
    let member: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
        [notebook_id, source_id],
        |r| r.get(0),
    )?;
    if !member {
        return unavailable("资料已不在当前笔记本中", citation);
    }
    let proven = generation_proven(db, notebook_id, origin_message_id, source_id, false);
    // The chunk must still exist, still belong to that source, and still be the
    // exact text the answer cited.
    let current: Option<(String, String, Option<i64>)> = db
        .query_row(
            "SELECT content,content_hash,page FROM chunks WHERE id=?1 AND source_id=?2",
            [chunk_id, source_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((content, content_hash, page)) = current else {
        return snapshot_only("原片段已不存在", citation, proven);
    };
    if content_hash != citation["content_hash"].as_str().unwrap_or_default()
        || content != citation["content"].as_str().unwrap_or_default()
    {
        return snapshot_only("当前原文与回答时的引用不同", citation, proven);
    }
    if page != citation["page"].as_i64() {
        return snapshot_only("当前页码与回答时的引用不同", citation, proven);
    }
    let original = verified_original(db, assets, source_id);
    let status = if original {
        VERIFIED_ORIGINAL
    } else {
        CURRENT_TEXT_MATCH
    };
    Ok(json!({
        "status": status,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": original,
        "source_id": source_id,
        "chunk_id": chunk_id,
        // A page number is a real locator. Exact in-page geometry arrives with
        // T04, so it is never claimed here.
        "locator": {"page": page, "exact": false},
        "citation": citation,
    }))
}

fn resolve_note(
    db: &Connection,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    citation: &Value,
) -> Result<Value> {
    let Some(note_id) = citation["note_id"].as_str() else {
        return snapshot_only("引用没有可核对的笔记 ID", citation, false);
    };
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1 AND notebook_id=?2)",
        [note_id, notebook_id],
        |r| r.get(0),
    )?;
    if !exists {
        return unavailable("笔记已删除或不在当前笔记本中", citation);
    }
    let proven = generation_proven(db, notebook_id, origin_message_id, note_id, true);
    let recorded = citation["note_revision"].as_str().unwrap_or_default();
    let live = evidence::live_note_revision(db, note_id)?;
    if live.as_deref() != Some(recorded) {
        return snapshot_only("笔记内容已与回答时不同", citation, proven);
    }
    Ok(json!({
        "status": CURRENT_TEXT_MATCH,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": false,
        "note_id": note_id,
        "locator": {"page": null, "exact": false},
        "citation": citation,
    }))
}

fn resolve_insight(
    db: &Connection,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    citation: &Value,
) -> Result<Value> {
    let Some(source_id) = citation["source_id"].as_str() else {
        return snapshot_only("引用没有可核对的资料 ID", citation, false);
    };
    let Some(insight_id) = citation["insight_id"].as_str() else {
        return snapshot_only("引用没有可核对的洞见 ID", citation, false);
    };
    let member: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
        [notebook_id, source_id],
        |r| r.get(0),
    )?;
    if !member {
        return unavailable("资料已不在当前笔记本中", citation);
    }
    let proven = generation_proven(db, notebook_id, origin_message_id, source_id, false);
    let current: Option<String> = db
        .query_row(
            "SELECT content FROM source_insights WHERE id=?1 AND source_id=?2",
            [insight_id, source_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(content) = current else {
        return snapshot_only("洞见已不存在", citation, proven);
    };
    if retrieval::hash(&content) != citation["content_hash"].as_str().unwrap_or_default()
        || content != citation["content"].as_str().unwrap_or_default()
    {
        return snapshot_only("洞见内容已与回答时不同", citation, proven);
    }
    Ok(json!({
        "status": CURRENT_TEXT_MATCH,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": false,
        "source_id": source_id,
        "insight_id": insight_id,
        "locator": {"page": null, "exact": false},
        "citation": citation,
    }))
}

/// Resolves one label of a saved answer. The note must belong to the requested
/// notebook and must actually have been saved from an answer.
pub(crate) fn resolve(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    note_id: &str,
    label: u64,
) -> Result<Value> {
    let owner: Option<String> = db
        .query_row("SELECT notebook_id FROM notes WHERE id=?1", [note_id], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(owner) = owner else {
        return Err(ApiError::missing("笔记"));
    };
    if owner != notebook_id {
        return Err(ApiError::validation("该笔记不属于当前笔记本"));
    }
    let Some(origin) = store::note_origin(db, note_id)? else {
        return Err(ApiError::validation("该笔记不是从回答保存的，没有可核对的引用"));
    };
    let snapshots = origin["snapshots"]
        .as_array()
        .ok_or_else(|| ApiError::internal("笔记来源快照无效"))?;
    let Some(citation) = snapshots
        .iter()
        .find(|item| item["label"].as_u64() == Some(label))
    else {
        return Err(ApiError::missing("引用"));
    };
    let origin_message_id = origin["origin_message_id"].as_str();
    let mut result = match citation["kind"].as_str() {
        Some("note") => resolve_note(db, notebook_id, origin_message_id, citation)?,
        Some("insight") => resolve_insight(db, notebook_id, origin_message_id, citation)?,
        _ => resolve_source(db, assets, notebook_id, origin_message_id, citation)?,
    };
    // T03-C. The exact immutable parse the answer was written against is
    // readable on its own, independent of whatever the source looks like now.
    // A version ID must name a parse of the source this citation actually cites.
    // A tampered snapshot must not be able to borrow another source's text.
    let version = match citation["version_id"].as_str() {
        Some(id) => store::source_version(db, id)?.filter(|version| {
            citation["source_id"].as_str() == version["source_id"].as_str()
        }),
        None => None,
    };
    let version_chunk = version.as_ref().and_then(|version| {
        version["chunks"].as_array().and_then(|chunks| {
            chunks
                .iter()
                .find(|chunk| chunk["id"] == citation["chunk_id"])
                .cloned()
        })
    });
    result["open_version"] = json!(version_chunk.is_some());
    result["version_id"] = citation["version_id"].clone();
    if let Some(chunk) = version_chunk {
        result["version_chunk"] = chunk;
    }
    result["label"] = json!(label);
    result["note_id"] = json!(note_id);
    Ok(result)
}
