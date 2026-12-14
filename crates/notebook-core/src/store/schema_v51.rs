//! Coverage metadata, derived lexical index and research usage share the
//! outer startup transaction. Historical records keep unknown coverage.
use crate::{Result, retrieval, source_guide, studio_evidence, usage_ledger};
use rusqlite::Transaction;

pub(super) fn upgrade(tx: &Transaction<'_>) -> Result<()> {
    studio_evidence::migrate_coverage(tx)?;
    source_guide::migrate_coverage(tx)?;
    usage_ledger::migrate(tx)?;
    retrieval::lexical_index::install(tx)?;
    tx.execute("UPDATE schema_meta SET version=51", [])?;
    Ok(())
}
