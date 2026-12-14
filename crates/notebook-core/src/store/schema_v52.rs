//! Expand the ledger without changing old job IDs, costs or notebook limits.
use crate::{Result, usage_ledger};
use rusqlite::Transaction;

pub(super) fn upgrade(tx: &Transaction<'_>) -> Result<()> {
    usage_ledger::migrate_studio(tx)?;
    tx.execute("UPDATE schema_meta SET version=52", [])?;
    Ok(())
}
