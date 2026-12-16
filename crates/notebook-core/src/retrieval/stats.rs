//! Recomputed, monotonic timing stages for retrieval and import receipts.
//!
//! The contract is deliberately small. Stages are sequential spans, so their
//! sum can never exceed the wall time of the request they were measured in;
//! whatever is left over is reported as `unaccounted_us` instead of being
//! spread across the stages. Parallel branches are reported as row/coverage
//! counts, never added into the time total, so two branches can never cover
//! the same span twice. If a caller ever supplies overlapping spans, the
//! receipt says `overcounted` instead of hiding it.
//!
//! Nothing here persists a query or a document: the trace only travels in the
//! explicit `explain` receipt.
use serde_json::{Value, json};

/// Bumped when the serialized trace layout changes.
pub(crate) const TRACE_REV: u32 = 1;

/// One sequential span: a stage name and its microsecond duration.
#[derive(Clone, Copy)]
pub(crate) struct StageSpan {
    pub name: &'static str,
    pub micros: u64,
}

/// The trace attached to a search/import receipt. `scope`, `mode`, `rows`,
/// `bytes`, `sql_steps`, `wait_us` and `ready` describe what the request was
/// and how much work it did; the stages describe where the time went.
#[derive(Clone)]
pub(crate) struct SearchTrace {
    pub scope: Value,
    pub mode: String,
    pub rows: u64,
    pub bytes: u64,
    pub sql_steps: u64,
    /// Time waited before the first measured stage (scheduling/pool wait).
    pub wait_us: u64,
    /// The index was ready for this query rather than falling back to a scan.
    pub ready: bool,
    pub stages: Vec<StageSpan>,
    /// Branch coverage: rows per branch, e.g. `{sparse_rows, dense_rows, fused_rows}`.
    pub coverage: Value,
    pub total_us: u64,
}

impl SearchTrace {
    pub(crate) fn accounted_us(&self) -> u64 {
        self.stages.iter().map(|stage| stage.micros).sum()
    }

    /// Wall-clock time no stage claimed. Reported, never distributed.
    pub(crate) fn unaccounted_us(&self) -> u64 {
        self.total_us.saturating_sub(self.accounted_us())
    }

    /// True when the supplied spans would double count the wall clock.
    pub(crate) fn overcounted(&self) -> bool {
        self.accounted_us() > self.total_us
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "rev": TRACE_REV,
            "scope": self.scope,
            "mode": self.mode,
            "rows": self.rows,
            "bytes": self.bytes,
            "sql_steps": self.sql_steps,
            "wait_us": self.wait_us,
            "ready": self.ready,
            "stages": self.stages.iter().map(|stage| json!({"stage": stage.name, "us": stage.micros})).collect::<Vec<_>>(),
            "accounted_us": self.accounted_us(),
            "total_us": self.total_us,
            "unaccounted_us": self.unaccounted_us(),
            "overcounted": self.overcounted(),
            "coverage": self.coverage,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trace(stages: &[(&'static str, u64)], total_us: u64) -> SearchTrace {
        SearchTrace {
            scope: json!({"notebooks": 1, "kinds": ["source"]}),
            mode: "text".into(),
            rows: 10,
            bytes: 2048,
            sql_steps: 3,
            wait_us: 4,
            ready: true,
            stages: stages.iter().map(|(name, micros)| StageSpan { name, micros: *micros }).collect(),
            coverage: json!({"sparse_rows": 10, "dense_rows": 0, "fused_rows": 10}),
            total_us,
        }
    }

    #[test]
    fn sequential_stages_never_exceed_the_total() {
        let item = trace(&[("read", 30), ("sparse", 20), ("page", 10)], 80);
        assert_eq!(item.accounted_us(), 60);
        assert_eq!(item.unaccounted_us(), 20);
        assert!(!item.overcounted());
        let value = item.to_json();
        assert_eq!(value["rev"], TRACE_REV);
        assert_eq!(value["unaccounted_us"], 20);
        assert_eq!(value["rows"], 10);
        assert_eq!(value["bytes"], 2048);
        assert_eq!(value["sql_steps"], 3);
        assert_eq!(value["ready"], true);
        assert_eq!(value["stages"][0]["stage"], "read");
    }

    #[test]
    fn parallel_branches_are_counts_and_the_envelope_is_the_only_stage() {
        // Sparse and dense ran as sibling branches over the same span. Their
        // row counts are coverage, not time; only the envelope is a stage.
        let item = trace(&[("rank_envelope", 40)], 60);
        assert_eq!(item.accounted_us(), 40);
        assert_eq!(item.unaccounted_us(), 20);
        assert!(!item.overcounted());
        assert_eq!(item.to_json()["coverage"]["sparse_rows"], 10);
        assert_eq!(item.to_json()["coverage"]["dense_rows"], 0);
    }

    #[test]
    fn overlapping_spans_are_flagged_instead_of_hidden() {
        let item = trace(&[("read", 50), ("sparse", 40)], 60);
        assert!(item.overcounted());
        let value = item.to_json();
        assert_eq!(value["overcounted"], true);
        assert_eq!(value["unaccounted_us"], 0);
    }

    #[test]
    fn missing_stages_are_reported_not_invented() {
        let item = trace(&[], 25);
        assert_eq!(item.accounted_us(), 0);
        assert_eq!(item.unaccounted_us(), 25);
        assert_eq!(item.to_json()["accounted_us"], 0);
    }
}
