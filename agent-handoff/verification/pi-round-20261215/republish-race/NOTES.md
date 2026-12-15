# republish-race — stale publication during section regeneration (T03/T13/T21)

Scope: E:\electron\notebook\open-notebook-rust, 2026-12-15. Reproduced from the
re-review §4 "局部重做期间解绑的资料仍被发布为新依据" and the P1 row in §一.

## Files changed

- `crates/notebook-core/src/artifacts/reuse.rs`
  - `row_is_current` / `any_drifted_row`: the exact predicate the read-side
    projection uses for `current` (member of `notebook_sources`, `sources.status
    = ready`, `sources.version_id == row.source_version_id`,
    `chunks.content_hash == row.content_hash`).
  - pre-dispatch gate: after `resolve_current_row`, an unresolved live reference
    refuses with 409 before the provider call (no dispatch, no usage).
  - publish transaction: the same revalidation runs inside the `Immediate`
    transaction that inserts the revision and moves `current_revision_id`.
  - module doc updated.
- `tests/artifact-dependencies.test.mjs` +6 tests (11 total).

No other file touched. No migrations. No SQLite schema change.

## Design decision (usage / job)

- **Publish-time revalidation, same transaction.** The revision insert and the
  `current_revision_id` move only happen if every live reference the model was
  shown still verifies. On failure the transaction rolls back: no revision row,
  no evidence rows, old revision stays current and readable.
- **Conflict, not a hidden draft.** The route returns `jobs::conflict` (HTTP
  409). The existing publish-failure helper `fail_artifact_job(...,
  GenerationFailure::Publish)` records the conflict on the job (status failed,
  phase publish, message preserved). No new job kind or table.
- **Usage stays counted.** `usage_ledger::track` reserves before the dispatch and
  has no refund path by design; a possibly delivered request must stay measured.
  We relied on that and asserted "counted once per dispatch" in tests, rather
  than adding refunding.
- **Job lifecycle helpers reused.** The route already uses `journal_generation`
  (collect_scope + generate_sections), `job_steps::complete_step` and
  `fail_artifact_job`. The `INSERT INTO jobs` mirrors the synchronous artifact
  path in `artifacts/submission.rs`; there is no jobs.rs creation helper for this
  kind that can be called without editing jobs.rs. One provider dispatch per
  request is asserted in both the review script and the tests.
- **Pre-dispatch gate.** The same predicate runs before dispatch, so an already
  unlinked source spends no request. The repairable case (new version, same text
  hash) still re-anchors and proceeds, preserving the existing stale-unit test.

## RED before-state (pre-fix binary)

`red-continuity.log` (observation mode; script exits 0 without `--check`):

- `rewrite_normal`: rewriteCalls=1, after_revision=2, dependency=`current`, counted=2
- `rewrite_unlink`: rewriteCalls=1, **no error_status**, after_revision=**2**,
  section=`supported`, dependency=`snapshot_only`, counted=2
- contracts: `rewrite_control=true`, **`prevent_stale_publication=false`**

`red-tests.log`: pre-fix `node --test tests/artifact-dependencies.test.mjs`
5/5 pass — the race had no regression test yet.

## GREEN (post-fix)

`green-continuity.log` (`--check`, exit 0):

- `rewrite_normal`: rewriteCalls=1, after_revision=2, dependency=`current`, counted=2
- `rewrite_unlink`: rewriteCalls=1, **error_status=409**, after_revision=**1**,
  section=`supported` (old revision), dependency=`snapshot_only`, counted=2
- contracts: all 8 true, including `rewrite_control=true` and
  **`prevent_stale_publication=true`**

`green-tests.log`: 11/11 pass, exit 0. New cases: unlink after dispatch +
re-link same-request retry (revision 2, dependency current, untouched unit hash
unchanged), republish after dispatch, hard source delete, concurrent user edit
wins, cancel + core restart + retry, pre-dispatch refusal with zero provider
calls. Each case asserts: old revision still current/readable, conflict
surfaced, usage counted exactly once per dispatch, exactly one dispatch.

## Verified scope

- Contract `prevent_stale_publication` and control `rewrite_control` both true;
  full continuity `--check` exit 0.
- Old revision byte-identical and readable; `current_revision_id` unchanged.
- Failure recorded on the durable job; retry with the same body publishes
  revision 2 with `parent_revision_id` = revision 1.
- Normal path, stale-but-resolvable re-anchor, cancel and failure paths from the
  pre-existing suite still pass.

## Not run

- Full gates (`cargo test --locked --workspace`, `npm run test:integration`,
  `npm run test:ui`, `npm run build:web`) — integrator's job.
- Electron UI suites; no UI change was made.
- Test-level RED against a pre-fix binary: no pre-fix binary was retained; the
  race RED is `red-continuity.log` (observed behavioral defect), and the new
  tests were introduced together with the fix.
- Other agents were concurrently editing other modules; builds in this evidence
  are from the tree at capture time, with core freshness enforced.

## Residual risk

- The pre-dispatch gate now also refuses regeneration when a section's live
  evidence was already unlinked before the request. That is deliberate:
  publishing it would create another `snapshot_only` revision marked
  `supported`. Offering an explicit "rewrite from saved snapshot" product path
  would need a separate decision.
- Revalidation is a point-in-time check inside the write transaction. A later
  unlink after a successful publish still makes the new revision
  `snapshot_only` on the next read — that is normal later drift, not the race.
- Deeper interrupted-job reconciliation lives in `job_steps.rs` (not owned,
  not modified); the restart test only asserts the public outcomes.
