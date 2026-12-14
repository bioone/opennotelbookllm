//! Publish the page the reader saw, in the same transaction as the decision.
//! A candidate's page_text is write-once: retries read that snapshot even if
//! the linked web source has since changed. The digest below is for that text,
//! never a retroactive assertion about a legacy import or the current source.
use crate::{ApiError, Result, jobs, retrieval, store};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(crate) fn show_snapshot(item: &mut Value, page_text: Option<String>) {
    if !matches!(item["state"].as_str(), Some("read" | "imported")) {
        return;
    }
    let Some(text) = page_text.filter(|text| !text.trim().is_empty()) else {
        return;
    };
    let digest = retrieval::hash(&text);
    let candidate = item["id"].as_str().unwrap_or_default();
    item["read_revision"] = json!(format!("{candidate}:{digest}"));
    item["body_hash"] = Value::String(digest);
    item["page_text"] = Value::String(text);
}

/// Pre-snapshot clients identify the only read by candidate ID. Clients that
/// send a digest must match it on both the initial decision and a retry.
pub(crate) fn check_read_hash(page_text: &str, expected_body_hash: Option<&str>) -> Result<()> {
    if expected_body_hash.is_some_and(|expected| expected != retrieval::hash(page_text)) {
        return Err(jobs::conflict("候选正文与审阅时不一致，请重新核对"));
    }
    Ok(())
}

/// A URL identifies the current page. When that slot already holds a
/// different body, use the same URL + body identity as portable exchange.
fn web_identity(tx: &Connection, url: &str, incoming: &str) -> Result<store::SourceIdentity> {
    let digest = store::web_url_digest(url)?;
    let canonical = format!("{}{digest}", store::WEB_URL_PREFIX);
    let current: Option<String> = tx
        .query_row(
            "SELECT content_hash FROM sources WHERE identity_key=?1",
            [canonical],
            |row| row.get(0),
        )
        .optional()?;
    let preserve_snapshot = match current {
        Some(hash) => hash != incoming,
        // A previous snapshot may survive deletion of the current source.
        None => tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sources WHERE identity_key=?1)",
            [format!("{}{digest}:{incoming}", store::PORTABLE_WEB_PREFIX)],
            |row| row.get(0),
        )?,
    };
    if preserve_snapshot {
        store::SourceIdentity::portable_web(digest)
    } else {
        store::SourceIdentity::web_url(url)
    }
}

/// Both callers hold an IMMEDIATE transaction and have selected the candidate
/// under the owning run or report. Roll back the entire decision on conflict.
pub(crate) fn approve_read_candidate(
    tx: &Connection,
    notebook_id: &str,
    candidate_id: &str,
    title: &str,
    url: &str,
    page_text: &str,
    expected_body_hash: Option<&str>,
) -> Result<()> {
    if page_text.trim().is_empty() {
        return Err(ApiError::validation("候选正文为空，不能入库"));
    }
    check_read_hash(page_text, expected_body_hash)?;
    let pages = vec![store::Page {
        page: None,
        text: page_text.to_owned(),
    }];
    let incoming = store::content_version_hash("web", &pages)?;
    let identity = web_identity(tx, url, &incoming)?;
    let (source, _) = store::insert_library_source_with_identity(
        tx,
        Some(notebook_id),
        title,
        "web",
        pages,
        Some(store::normalize_web_url(url)?),
        identity,
    )?;
    let source_id = source["id"]
        .as_str()
        .ok_or_else(|| ApiError::internal("已保存的资料缺少 ID"))?;
    // A snapshot source may itself have been refreshed. Reusing its original
    // identity key alone would silently link a different body. Check both
    // the candidate and the actual linked version before marking it imported.
    let changed = tx.execute(
        "UPDATE research_candidates SET state='imported', source_id=?1
         WHERE id=?2 AND state='read' AND page_text=?3 AND canonical_url=?4
           AND EXISTS (
             SELECT 1 FROM sources s JOIN source_versions v ON v.id=s.version_id
             WHERE s.id=?1 AND s.kind='web' AND s.content=?3 AND s.content_hash=?5
               AND v.source_id=s.id AND v.content_hash=s.content_hash
           )",
        params![source_id, candidate_id, page_text, url, incoming],
    )?;
    if changed != 1 {
        return Err(jobs::conflict(
            "网页版本已变化，未导入不一致的正文，请重新核对",
        ));
    }
    Ok(())
}
