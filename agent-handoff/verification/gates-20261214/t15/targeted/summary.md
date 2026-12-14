# R3-T15 production comparison entry — run log

State at end: GREEN. No git commit/push; agent-handoff untouched.

## Files changed
- new `crates/notebook-core/src/research_reports/comparison.rs` (418 lines):
  ComparisonItem:26, convert:51, Group:66, group:120, by_metric:146, revoke:170,
  require_linked_ready:180, compare_items:204, comparison_info:243, tests:271 (7 tests).
- `crates/notebook-core/src/research_reports.rs`: mod declaration :24, handler use :38,
  route registration :99 (`get(comparison_info).post(compare_items)`).
- `apps/desktop/electron/policy.cjs`: allowlist GET/POST :129-130.
- `package.json`: `tests/comparison.test.mjs` appended to `scripts.test:integration` (line 21).
- `docs/contract.md`: contract bullets :226-227.
- new `tests/comparison.test.mjs` (144 lines, 1 test / all rules).

## Required runs (final state)
- `cargo build --locked -p open-notebook-core` -> EXIT 0 (final-cargo-build.log);
  only pre-existing warning (`ReadingDone`/`SelfRated`, learning/policy.rs, untouched).
- `cargo test --locked -p open-notebook-core --lib comparison -j 2` -> EXIT 0,
  13 passed / 0 failed / 258 filtered (final-cargo-test-comparison.log);
  7 are new `research_reports::comparison` tests.
- `node --test tests/comparison.test.mjs` -> EXIT 0, 1 pass / 0 fail (final-comparison-test.log).
- regression `node --test tests/ask.test.mjs tests/data-tables.test.mjs tests/research-reports.test.mjs`
  -> EXIT 0, 70 pass / 0 fail (final-regressions.log).
- extra: `node --test tests/route-parity.test.mjs tests/gate-coverage.test.mjs`
  -> EXIT 0, 8 pass / 0 fail (final-guards.log; confirms policy allowlist + suite wiring).

## RED evidence (kept as history)
- cargo-build.log / cargo-build-2.log: EXIT 101, E0603 handlers private, then
  private type `ComparisonBody` — fixed by pub(crate) + Json<Value> body parsing.
- behavioral negative control: temporarily disabled the unit check in `group`
  (`if false && differs(...)`) then rebuilt:
  - comparison-red-unit-mismatch.log: node test EXIT 1, actual `conflict`
    vs expected `not_comparable`.
  - cargo-test-red-unit-mismatch.log: EXIT 101, 6 passed / 1 FAILED
    (`different_units_without_a_conversion_are_a_unit_mismatch`).
  Control restored exactly and rerun green (restore-and-rerun.log).

## Route
- POST /api/notebooks/{notebook_id}/comparisons -> `{comparisons:[{metric,verdict,reason,items:[…]}]}`
- GET  /api/notebooks/{notebook_id}/comparisons -> route shape; 404 for unknown notebook.
- Refusals: 404 for unlinked/not-ready/stale-version source (whole batch, before grouping);
  400 for malformed/empty/over-limit request.

## Not run
- Full `test:integration` suite; only the three required regression files plus
  comparison.test.mjs and the two guard files.
