//! Durable view of lexical maintenance for the search panel. Every field here
//! is derived from committed SQLite state plus the caller's own worker flag;
//! nothing in this module touches ranking or the published postings.
use super::schema;
use crate::{ApiError, Result, jobs};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{Value, json};

/// A live process worker owns this flag; a stale durable "running" phase from
/// a previous process is reported as interrupted instead.
pub(crate) const RUNNING: &str = "running";
pub(crate) const FAILED: &str = "failed";
pub(crate) const CANCELLED: &str = "cancelled";
const INTERRUPTED_REASON: &str = "上次词法索引维护未完成；后续请求将自动续建";
const REJECTED_REASON: &str = "上次词法索引维护已取消；重启后将自动续建";

#[derive(Serialize)]
pub(crate) struct Status {
    pub format: Option<i64>,
    /// idle | running | interrupted | failed | cancelled | unavailable
    pub phase: String,
    pub building: bool,
    pub maintenance: bool,
    pub index_ready: bool,
    /// Every ready source has readable text rows, so the exhaustive scan can
    /// serve any query even when the postings are stale.
    pub readable: bool,
    /// The lexical half of search always answers: postings when clean, an
    /// in-scope scan otherwise.
    pub lexical_searchable: bool,
    pub pending: usize,
    pub documents: usize,
    pub generation: i64,
    pub reason: Option<String>,
}

pub(crate) fn status(db: &Connection, building: bool) -> Result<Status> {
    if !schema::available(db)? {
        return Ok(Status {
            format: None,
            phase: "unavailable".to_owned(),
            building,
            maintenance: building,
            index_ready: false,
            readable: true,
            lexical_searchable: true,
            pending: 0,
            documents: 0,
            generation: 0,
            reason: Some("词法索引缓存不可用；检索将回退原文扫描".to_owned()),
        });
    }
    schema::ensure_maintenance(db)?;
    let (stored, reason): (String, Option<String>) = db.query_row(
        "SELECT phase,reason FROM lexical_meta WHERE id=1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let format: i64 = db.query_row("SELECT format FROM lexical_meta WHERE id=1", [], |row| {
        row.get(0)
    })?;
    let generation: i64 = db.query_row(
        "SELECT generation FROM lexical_meta WHERE id=1",
        [],
        |row| row.get(0),
    )?;
    let pending: i64 = db.query_row("SELECT count(*) FROM lexical_dirty", [], |row| row.get(0))?;
    let documents: i64 = db.query_row("SELECT count(*) FROM lexical_documents", [], |row| {
        row.get(0)
    })?;
    let readable: bool = db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM sources s WHERE s.status='ready'
             AND NOT EXISTS(SELECT 1 FROM chunks c WHERE c.source_id=s.id))",
        [],
        |row| row.get(0),
    )?;
    let pending = pending.max(0) as usize;
    // A durable cancellation or failure is reported as-is even while the
    // worker is still winding down; a stale "running" without a live worker
    // is an interrupted pass.
    let mut phase = stored;
    if phase != CANCELLED && phase != FAILED {
        if building {
            phase = RUNNING.to_owned();
        } else if phase == RUNNING {
            phase = "interrupted".to_owned();
        }
    }
    let reason = if phase == "interrupted" && reason.is_none() {
        Some(INTERRUPTED_REASON.to_owned())
    } else {
        reason
    };
    Ok(Status {
        format: Some(format),
        phase,
        building,
        maintenance: building || pending > 0,
        index_ready: pending == 0,
        readable,
        lexical_searchable: true,
        pending,
        documents: documents.max(0) as usize,
        generation,
        reason,
    })
}

/// A fresh process can have no live builder: a stored "running" phase belongs
/// to a previous process that stopped, and a stored cancellation does not
/// survive the restart whose prebuild is meant to repair the cache.
pub(crate) fn recover(db: &Connection) -> Result<()> {
    if !schema::available(db)? {
        return Ok(());
    }
    schema::ensure_maintenance(db)?;
    db.execute(
        "UPDATE lexical_meta SET
             phase='interrupted',
             reason=CASE WHEN phase='cancelled' THEN ?1
                         ELSE COALESCE(reason,?2) END
         WHERE id=1 AND phase IN ('running','cancelled')",
        rusqlite::params![REJECTED_REASON, INTERRUPTED_REASON],
    )?;
    Ok(())
}

pub(crate) fn record_failure(db: &Connection, reason: &str) -> Result<()> {
    if !schema::available(db)? {
        return Ok(());
    }
    schema::ensure_maintenance(db)?;
    db.execute(
        "UPDATE lexical_meta SET phase='failed',reason=?1 WHERE id=1",
        [reason],
    )?;
    Ok(())
}

/// Stops the current pass at its next batch boundary. Committed batches stay
/// committed, but they are not served while any scope remains dirty, and the
/// next explicit request resumes from the queue.
pub(crate) fn cancel(db: &Connection, building: bool) -> Result<Value> {
    if !schema::available(db)? {
        return Err(ApiError::internal("词法索引缓存不可用，无法取消维护"));
    }
    schema::ensure_maintenance(db)?;
    let pending: i64 = db.query_row("SELECT count(*) FROM lexical_dirty", [], |row| row.get(0))?;
    if pending == 0 {
        return Err(jobs::conflict("没有正在进行的词法索引维护"));
    }
    db.execute(
        "UPDATE lexical_meta SET phase='cancelled',reason=?1 WHERE id=1",
        ["用户取消了词法索引维护"],
    )?;
    Ok(json!({"cancelled": true, "lexical": status(db, building)?}))
}
