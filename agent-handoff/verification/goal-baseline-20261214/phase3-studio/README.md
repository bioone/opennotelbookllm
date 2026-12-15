# phase-3 `task-studio-reuse` evidence

Slice: one evidence/version/revision system for structured Studio artifacts.
No DB migration: every state is derived from existing `artifacts`,
`artifact_revisions`, `artifact_evidence`, `jobs`, `sources.version_id`,
`source_versions` and `chunks` rows.

## RED (before implementation)

Command: `node --test tests/artifact-dependencies.test.mjs` (core built at the
pre-slice revision). Raw log: `red-integration.log`.

```
✖ a unit dependency projection is deterministic, ...  404 接口不存在或已删除
✖ continuing from an evidence row records ...         404 接口不存在或已删除
✖ regenerating one unit appends a revision, ...       404 接口不存在或已删除
✖ a stale unit regenerates against the current parse  404 接口不存在或已删除
```

The fifth case first failed in its own fixture setup (a `[2]` citation with a
single-source scope); the fixture was corrected before implementation, and the
route-absence RED above is what the product had to satisfy.

Command: `node tests/ui-artifact-continue.mjs`. Raw log: `red-ui.log`.

```
locator.waitFor: Timeout 15000ms exceeded.
  - waiting for ...locator('article.artifact-section.unit-stale') to be visible
```

The old editor showed no per-unit dependency state and no continue action.

## GREEN (after implementation)

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 | `verify-1-build.log` |
| 2 | `node --test tests/artifact-dependencies.test.mjs tests/artifacts.test.mjs tests/artifact-export.test.mjs tests/research-reports.test.mjs` | 0 | 62 tests, 62 pass (`verify-2-integration.log`) |
| 3 | `npm run typecheck` | 0 | `verify-3-typecheck.log` |
| 4 | `npm run build:web` | 0 | `verify-4-buildweb.log` |
| 5 | `node tests/ui-artifact-continue.mjs` | 0 | PASS (`verify-5-ui-continue.log`) |
| 6 | `node tests/ui-artifact-history.mjs` | 0 | PASS (`verify-6-ui-history.log`) |
| 7 | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 | 11/11 PASS checks (`verify-7-observe.log`) |
| 8 | `npm run test:integration` | 0 | 549 tests, 549 pass (`verify-8-full-integration.log`) |
| 9 | `CARGO_BUILD_JOBS=5 cargo test -p open-notebook-core` | 0 | 396 passed, 0 failed (`verify-9-cargo-test.log`) |
| 10 | `node --test tests/route-parity.test.mjs` | 0 | 5/5, new routes allowlisted in `policy.cjs` |
| 11 | `node tests/ui-portable-copy.mjs` | 0 | unchanged `核对引用` behavior preserved |
| 12 | `node tests/ui-job-notifications.mjs` | 0 | artifact task-result path preserved |
| 13 | `node tests/ui-smoke.mjs`, `node tests/ui-workspace.mjs` | 0 | broad smoke/workspace intact |

## What the slice does

* `GET /api/artifacts/{id}/revisions/{revision_id}/dependencies` projects each
  unit's evidence rows against the live workspace: `current` (same version and
  chunk text), `stale` (source published a newer parse), `snapshot_only`
  (unlinked, no version, or the chunk cannot be verified). The unit's
  `content_hash` is the serialized stored section, so untouched units keep the
  exact same hash when one source moves. Same rows ⇒ same projection.
* `POST /api/notebooks/{id}/artifacts/continue` starts report / study_guide /
  faq from one evidence row or a whole section. The new revision keeps the
  originating `evidence_id` and source/version/chunk/content identity (not a
  copy), records `scope_snapshot.seeded_from`, and inserts a completed
  `artifact_generate` job whose result opens the revision through the existing
  task/notification path.
* `POST /api/artifacts/{id}/sections/{section_id}/regenerate` re-runs the model
  for one unit through the artifact job path (`jobs` row, `journal_generation`
  steps, `usage_ledger::track`, transactional publish with the
  `complete_step` running guard, `fail_artifact_job` otherwise). It offers the
  unit's evidence, re-anchors rows to the current parse where the same chunk or
  text still exists, copies every other unit byte-identically, and appends a new
  revision. A stale base, provider failure and cancellation publish nothing;
  the old revision stays readable.
* The editor shows `依据 · 当前 / 已变化 / 仅快照` per unit, a "continue from this
  evidence" form, and "按证据重做此节". `打开原文` uses the existing resolve and
  opens the one `SourceDialog` at the chunk; closing it returns to the artifact
  editor that opened it (`artifactReturn`). Snapshot-only evidence stays a
  snapshot with the server's reason, never the moved text.

## Not Run / boundaries

* The artifact system has its own durable job path (jobs + job_steps +
  usage_ledger + scheduled dispatch); `studio_jobs::submit` (ticket) covers the
  other Studio kinds. The regeneration deliberately reuses the artifact path so
  it shares the artifact publish/transaction rules; a separate ticket was not
  introduced.
* Full `npm run test:ui` was not run end to end; the four suites that open the
  artifact editor (`ui-artifact-continue`, `ui-artifact-history`,
  `ui-portable-copy`, `ui-job-notifications`) plus `ui-smoke`/`ui-workspace`
  all pass.
* Real paid models and platforms other than this Windows checkout are out of
  scope, as in the rest of the review.
