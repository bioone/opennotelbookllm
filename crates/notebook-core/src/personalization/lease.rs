//! Per-notebook memory lease: one generation counter, the entry revisions the
//! last observed injection was built from, and the message sequence before
//! which a session replay can no longer be trusted.
//!
//! The lease is persisted in the already-installed generic `app_settings`
//! store (`memory.lease.v1:<notebook_id>`), so no migration is needed. It is
//! what makes "delete an entry, then keep chatting in the same session" safe:
//! the transcript stays visible, but history at or below the recorded floor is
//! never replayed, instead of trying to scrub a marker out of stored text.
use crate::{Result, now, store};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(crate) const KEY_PREFIX: &str = "memory.lease.v1:";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct MemoryLease {
    /// Increments on every recorded revocation. A turn that was built under an
    /// older epoch may echo a revoked entry, so it is sealed when it publishes.
    #[serde(default)]
    pub epoch: i64,
    /// The revision of every stored entry when the lease was last observed.
    /// A missing id or a changed revision is a revocation.
    #[serde(default)]
    pub entry_revs: BTreeMap<String, String>,
    /// Replay uses `seq > history_floor`. 0 means the whole transcript.
    #[serde(default)]
    pub history_floor: i64,
    #[serde(default)]
    pub updated_at: String,
}

pub(crate) fn key(notebook_id: &str) -> String {
    format!("{KEY_PREFIX}{notebook_id}")
}

pub(crate) fn load(db: &Connection, notebook_id: &str) -> Result<MemoryLease> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id))? else {
        return Ok(MemoryLease::default());
    };
    // A damaged lease must not fail a chat. It only loses the proof of which
    // history predates the last revocation; the next recorded revocation
    // installs a fresh boundary.
    Ok(serde_json::from_str(&encoded).unwrap_or_default())
}

pub(crate) fn save(tx: &Connection, notebook_id: &str, lease: &mut MemoryLease) -> Result<()> {
    lease.updated_at = now();
    store::set_setting(tx, &key(notebook_id), &serde_json::to_string(lease)?)
}

/// The highest message sequence this notebook has already produced.
pub(crate) fn current_floor(db: &Connection, notebook_id: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT COALESCE(MAX(m.seq),0) FROM messages m JOIN sessions s ON s.id=m.session_id WHERE s.notebook_id=?1",
        [notebook_id],
        |row| row.get(0),
    )?)
}

/// Record a revocation: advance the epoch and cut replay at the last message
/// this notebook has produced. The caller updates `entry_revs` first.
pub(crate) fn revoke(tx: &Connection, notebook_id: &str, lease: &mut MemoryLease) -> Result<()> {
    lease.epoch += 1;
    lease.history_floor = current_floor(tx, notebook_id)?;
    save(tx, notebook_id, lease)
}

/// Compare the revisions the last observation recorded with the current ones.
/// Anything that was recordable and is now missing or different (deleted,
/// edited, toggled, source changed) is a revocation and moves the floor. New
/// entries are not: history that never saw them is still safe to replay.
///
/// Returns whether the lease changed and was written.
pub(crate) fn reconcile(
    tx: &Connection,
    notebook_id: &str,
    lease: &mut MemoryLease,
    current: &BTreeMap<String, String>,
) -> Result<bool> {
    let revoked = lease
        .entry_revs
        .iter()
        .any(|(id, revision)| current.get(id) != Some(revision));
    if revoked {
        lease.epoch += 1;
        lease.history_floor = current_floor(tx, notebook_id)?;
    }
    let changed = revoked || lease.entry_revs != *current;
    lease.entry_revs = current.clone();
    if changed {
        save(tx, notebook_id, lease)?;
    }
    Ok(changed)
}

/// A revocation that happened while a provider call was in flight must also
/// cover the answer about to be stored: it stays visible in the transcript but
/// is sealed behind the floor, because it may echo the revoked entry.
pub(crate) fn seal_published_turn(
    db: &mut Connection,
    notebook_id: &str,
    observed_epoch: i64,
) -> Result<bool> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut lease = load(&tx, notebook_id)?;
    if lease.epoch == observed_epoch {
        return Ok(false);
    }
    lease.epoch += 1;
    lease.history_floor = current_floor(&tx, notebook_id)?;
    save(&tx, notebook_id, &mut lease)?;
    tx.commit()?;
    Ok(true)
}
