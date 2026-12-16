//! Per-owner corpus statistics for the persistent lexical index.
//!
//! BM25 needs the scope-wide number of indexed passages (`n`) and the total
//! token count (`sum_len`). Recomputing that from `lexical_documents` visits
//! every document row in scope on every query; `owner_stats` keeps one row
//! per `(kind, owner)` and is maintained by the same triggers that publish the
//! postings, so a scope aggregate reads owners, not documents. A scope is a
//! semi-join over the live membership tables (`owner_id IN (...)`), so a
//! source linked to two selected notebooks is counted once.
//!
//! The aggregate is only served while the index has no pending scope rows; a
//! dirty cache falls back to the exhaustive scan instead of ranking on a
//! partial aggregate. `generation` records the newest publication seen in the
//! scope and lets a caller tell a rebuilt scope from a reused one.
use super::Corpus;
use crate::{Result, record_index::Kind, retrieval::lexical_index};
use rusqlite::{Connection, params};
use std::collections::HashSet;

/// One owner set's contribution to the indexed scope.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct OwnerStats {
    /// Newest publication generation among the owners in scope.
    pub generation: i64,
    /// Indexed passages in scope: the BM25 corpus size N.
    pub n: u64,
    /// Indexed tokens in scope: the average-length numerator.
    pub sum_len: u64,
    /// Indexed records (documents): one per source chunk, note or insight.
    pub records: u64,
}

impl OwnerStats {
    /// The corpus BM25 scores against; the same snapshot that supplied the
    /// term frequencies and lengths must supply this.
    pub(crate) fn corpus(&self) -> Corpus {
        Corpus {
            passages: usize::try_from(self.n).unwrap_or(usize::MAX),
            tokens: usize::try_from(self.sum_len).unwrap_or(usize::MAX),
        }
    }

    fn add(&mut self, other: &Self) {
        self.generation = self.generation.max(other.generation);
        self.n += other.n;
        self.sum_len += other.sum_len;
        self.records += other.records;
    }
}

/// Aggregate one kind's owners restricted to the live search scope.
pub(crate) fn scope(db: &Connection, kind: Kind, selection: Option<&str>) -> Result<OwnerStats> {
    let sql = format!(
        "SELECT coalesce(max(generation),0),coalesce(sum(records),0),coalesce(sum(passages),0),coalesce(sum(tokens),0)
         FROM owner_stats WHERE kind=?2 AND {}",
        lexical_index::scope(kind, selection)
    );
    Ok(db.query_row(&sql, params![selection, kind.name()], |row| {
        Ok(OwnerStats {
            generation: row.get::<_, i64>(0)?,
            records: row.get::<_, i64>(1)?.max(0) as u64,
            n: row.get::<_, i64>(2)?.max(0) as u64,
            sum_len: row.get::<_, i64>(3)?.max(0) as u64,
        })
    })?)
}

/// Aggregate every requested kind in a deterministic order. The order matters
/// only for the generation maximum; the sums are exact integers.
pub(crate) fn scoped(
    db: &Connection,
    kinds: &HashSet<Kind>,
    selection: Option<&str>,
) -> Result<OwnerStats> {
    let mut total = OwnerStats::default();
    for kind in Kind::ALL.into_iter().filter(|kind| kinds.contains(kind)) {
        total.add(&scope(db, kind, selection)?);
    }
    Ok(total)
}

/// Mark every document of one postings batch dirty after a validation failure.
/// The next maintenance pass re-tokenizes those records; the current query
/// already fell back to the exhaustive scorer.
pub(crate) fn invalidate_batch(db: &Connection, kind: Kind, batch: i64) -> Result<()> {
    db.execute(
        "INSERT INTO lexical_dirty(kind,record_id,owner_id)
         SELECT kind,record_id,owner_id FROM lexical_documents WHERE kind=?1 AND batch=?2
         ON CONFLICT(kind,record_id) DO NOTHING",
        params![kind.name(), batch],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_aggregate_adds_kinds_without_double_counting() {
        let mut total = OwnerStats::default();
        total.add(&OwnerStats { generation: 3, n: 4, sum_len: 40, records: 2 });
        total.add(&OwnerStats { generation: 5, n: 6, sum_len: 60, records: 3 });
        assert_eq!(total, OwnerStats { generation: 5, n: 10, sum_len: 100, records: 5 });
        assert_eq!(total.corpus().passages, 10);
        assert_eq!(total.corpus().tokens, 100);
    }
}
