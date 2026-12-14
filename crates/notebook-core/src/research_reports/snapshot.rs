//! One consistent read of the material a research report starts from.
//!
//! R3-T03: the evidence excerpts and the identity stamp of the records they
//! came from must be produced from the same database snapshot. When the stamp
//! was captured in a second, separate read, an unlink, edit or reparse landing
//! between the two reads was already recorded in the "expected" state and the
//! publish-time recheck could not tell the difference. Both halves are built
//! here inside the caller's short read transaction; no model or network call
//! runs while it is open.
use super::{MAX_LIBRARY, MAX_LIBRARY_CHARS, clip};
use crate::{ApiError, Result, retrieval};
use axum::http::StatusCode;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashSet;

/// The library material selected for one run, plus the stamp of exactly those
/// records at the moment they were read.
pub(super) struct AcquiredEvidence {
    pub(super) evidence: Vec<Value>,
    pub(super) stamp: Vec<Value>,
}

/// Reads the notebook's own material for `question` and the identity stamp of
/// the records it came from, in one transaction, then rejects the acquisition
/// when a record is already gone or no longer belongs to the notebook. A
/// missing record or a false membership is never an acceptable "expected"
/// state: a run must not start from material it cannot name afterwards.
pub(super) fn acquire(
    db: &Connection,
    notebook_id: &str,
    question: &str,
) -> Result<AcquiredEvidence> {
    let scope =
        serde_json::to_string(&[notebook_id]).map_err(|_| ApiError::internal("研究范围无效"))?;
    let hits = crate::library_search::ask_text_hits(db, Some(&scope), question)?;
    let mut evidence = Vec::new();
    let mut seen_records: HashSet<(String, String)> = HashSet::new();
    for hit in hits.into_iter().take(MAX_LIBRARY) {
        let kind = match hit["kind"].as_str() {
            Some(kind @ ("source" | "note" | "insight")) => kind.to_owned(),
            _ => continue,
        };
        let Some(record_id) = hit["id"].as_str().map(str::to_owned) else {
            continue;
        };
        let content = hit["content"].as_str().unwrap_or_default();
        if content.trim().is_empty() || !seen_records.insert((kind.clone(), record_id.clone())) {
            continue;
        }
        // The title is what the model is shown; a record without one must not
        // be presented as an anonymous excerpt.
        let title = hit["title"].as_str().unwrap_or_default();
        if title.trim().is_empty() {
            continue;
        }
        let ref_number = evidence.len() + 1;
        let excerpt = clip(content, MAX_LIBRARY_CHARS);
        let mut item = json!({
            "ref": ref_number,
            "kind": kind.clone(),
            "record_id": record_id,
            "title": title,
            "excerpt": excerpt,
            "excerpt_hash": retrieval::hash(&excerpt),
            "record_hash": retrieval::hash(content),
            // The pre-T08 digest of the full record; kept so an older reader
            // (and the stored report JSON) keeps its meaning.
            "hash": retrieval::hash(content),
        });
        match kind.as_str() {
            "source" => {
                item["source_id"] = json!(record_id);
                item["source_title"] = json!(title);
                item["chunk_id"] = hit["chunk_id"].clone();
                item["page"] = hit["page"].clone();
            }
            "note" => item["notebook_id"] = hit["notebook_id"].clone(),
            _ => {
                item["source_id"] = hit["source_id"].clone();
                if let Some(source_title) = hit["source_title"].as_str() {
                    item["source_title"] = json!(source_title);
                }
            }
        }
        evidence.push(item);
    }
    let stamp = scope_stamp(db, notebook_id, &evidence)?;
    validate_stamp(&stamp)?;
    Ok(AcquiredEvidence { evidence, stamp })
}

/// Every stamped record must still exist and belong to the notebook. Anything
/// else is an acquisition failure, not a state a run may publish from.
pub(super) fn validate_stamp(stamp: &[Value]) -> Result<()> {
    for entry in stamp {
        let kind = entry["kind"].as_str().unwrap_or("记录");
        let record_id = entry["record_id"].as_str().unwrap_or_default();
        if entry["exists"].as_bool() != Some(true) {
            return Err(ApiError {
                status: StatusCode::CONFLICT,
                code: "conflict",
                message: format!("研究依据（{kind} {record_id}）已不存在，未开始本次研究"),
            });
        }
        if entry["membership"].as_bool() != Some(true) {
            return Err(ApiError {
                status: StatusCode::CONFLICT,
                code: "conflict",
                message: format!("研究依据（{kind} {record_id}）已不属于本笔记本，未开始本次研究"),
            });
        }
    }
    Ok(())
}

/// The identity each cited library record had when it was read: the source's
/// body hash and its membership, an insight's own revision, a note's content
/// and notebook. The same function runs again immediately before the report is
/// stored, so a record that was unlinked, edited or reparsed while the model was
/// answering has a different stamp and the stale run publishes nothing.
pub(super) fn scope_stamp(
    db: &Connection,
    notebook_id: &str,
    evidence: &[Value],
) -> Result<Vec<Value>> {
    let mut stamp = Vec::new();
    for item in evidence {
        let kind = item["kind"].as_str().unwrap_or_default();
        let record_id = item["record_id"].as_str().unwrap_or_default();
        let state = match kind {
            "source" => db
                .query_row(
                    "SELECT s.content_hash, s.version_id,
                            (SELECT ns.chat_revision FROM notebook_sources ns WHERE ns.notebook_id=?2 AND ns.source_id=s.id),
                            s.evidence_revision
                     FROM sources s WHERE s.id=?1",
                    params![record_id, notebook_id],
                    |row| {
                        Ok(json!({
                            "kind": "source",
                            "record_id": record_id,
                            "exists": true,
                            "content_hash": row.get::<_, String>(0)?,
                            // The parse pointer, so a re-extraction that keeps
                            // the same text still changes the stamp.
                            "version_id": row.get::<_, Option<String>>(1)?,
                            "membership": row.get::<_, Option<String>>(2)?.is_some(),
                            "link_revision": row.get::<_, Option<String>>(2)?,
                            "evidence_revision": row.get::<_, String>(3)?,
                        }))
                    },
                )
                .optional()?,
            "insight" => db
                .query_row(
                    "SELECT i.title, i.content,
                            (SELECT ns.chat_revision FROM notebook_sources ns WHERE ns.notebook_id=?2 AND ns.source_id=i.source_id),
                            i.index_revision
                     FROM source_insights i WHERE i.id=?1",
                    params![record_id, notebook_id],
                    |row| {
                        let title: String = row.get(0)?;
                        let content: String = row.get(1)?;
                        Ok(json!({
                            "kind": "insight",
                            "record_id": record_id,
                            "exists": true,
                            "content_hash": retrieval::hash(&format!("{title}\n{content}")),
                            "membership": row.get::<_, Option<String>>(2)?.is_some(),
                            "link_revision": row.get::<_, Option<String>>(2)?,
                            "index_revision": row.get::<_, String>(3)?,
                        }))
                    },
                )
                .optional()?,
            "note" => db
                .query_row(
                    "SELECT n.title, n.content, n.updated_at,
                            n.notebook_id=?2, n.index_revision
                     FROM notes n WHERE n.id=?1",
                    params![record_id, notebook_id],
                    |row| {
                        let title: String = row.get(0)?;
                        let content: String = row.get(1)?;
                        Ok(json!({
                            "kind": "note",
                            "record_id": record_id,
                            "exists": true,
                            "content_hash": retrieval::hash(&format!("{title}\n{content}")),
                            "updated_at": row.get::<_, String>(2)?,
                            "membership": row.get::<_, bool>(3)?,
                            "index_revision": row.get::<_, String>(4)?,
                        }))
                    },
                )
                .optional()?,
            _ => None,
        };
        // A record a run cannot name any more is never an acceptable expected
        // state; keep it in the stamp so acquisition can reject it.
        stamp.push(state.unwrap_or_else(|| {
            json!({
                "kind": kind,
                "record_id": record_id,
                "exists": false,
                "membership": false,
            })
        }));
    }
    Ok(stamp)
}
