// Integration entry point for the R4 Phase C report increments.
//
// R4-T19 adds the revision-impact projection (`impact`) and the reviewed merge
// with a resumable checkpoint (`merge`). Both are projections over the rows
// that already exist: `artifact_revisions` / `artifact_evidence`, the live
// source versions and the dependency states `artifacts/reuse.rs` computes.
// No table is created; the pending review lives in `app_settings` (R4-T11
// established the same key-value usage for personalization).
pub(crate) mod coverage;
pub(crate) mod impact;
pub(crate) mod merge;
pub(crate) mod plan;
