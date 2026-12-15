//! Saved, versioned comparison results move from lazy runtime DDL into the
//! numbered migration chain: every workspace gains the ledger and its index on
//! open, and the schema version records that it happened. `CREATE TABLE IF NOT
//! EXISTS` keeps a workspace that already created the tables through the old
//! lazy path compatible without a second definition of the payload.
use crate::Result;
use rusqlite::Transaction;

pub(super) fn upgrade(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS comparison_results(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            current_revision_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_comparison_results_notebook
            ON comparison_results(notebook_id, updated_at DESC);
         CREATE TABLE IF NOT EXISTS comparison_result_revisions(
            id TEXT PRIMARY KEY,
            comparison_id TEXT NOT NULL REFERENCES comparison_results(id) ON DELETE CASCADE,
            revision_number INTEGER NOT NULL CHECK(revision_number>0),
            origin TEXT NOT NULL,
            result_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(comparison_id, revision_number)
         );
         UPDATE schema_meta SET version=53;",
    )?;
    Ok(())
}
