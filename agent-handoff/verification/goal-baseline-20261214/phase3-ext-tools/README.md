# phase-3 task-r3-ext — outbound tools UI, digest read route + entry, artifact delete, Not-Run record

Final slice of phase-3 extensions (audit P2 G39/T26, P1 #5 digest, P2 artifact
delete). The three locally-executable entries now have real desktop callers and
Electron E2E receipts; the product-decision/device extensions have an honest
Not-Run list in `docs/extensions-status.md`.

## Files changed

| File | Change |
| --- | --- |
| `crates/notebook-core/src/job_steps.rs` | new `GET /api/notebooks/{id}/digest` (`latest_digest`): latest stored publication with its `summary_json` parsed as `summary`, `published_at`, ids, hash; `{digest:null}` before the first publish; 404 for an unknown notebook. No schema/table change, no migration |
| `apps/desktop/electron/policy.cjs` | **flagged**: one allowlist line `GET ^/api/notebooks/${ID}/digest$`, next to the existing digest-job POST |
| `apps/desktop/src/OutboundTools.tsx` | new. `OutboundTools`: declared tools + schema fields, per-workspace grant, direct revoke, preview/execute against the mock executor, error surfacing, and the audit list with its execution count. `DigestPanel`: start a digest, poll the job, read the latest stored publication back |
| `apps/desktop/src/ArtifactEditor.tsx` | `Trash2` import, `onDeleted` prop, inline `alertdialog` confirmation, `deleteArtifact()` calling the existing `DELETE /api/artifacts/{id}` |
| `apps/desktop/src/App.tsx` | minimal wiring: sidebar `外部工具` entry, studio `资料清单` entry, two modal variants, `onDeleted` forwarding, one import |
| `apps/desktop/src/types.ts` | outbound tool/grant/audit/call and digest record types only |
| `apps/desktop/src/ArtifactLibrary.tsx` | not changed — it already reads `workspace`, so `refreshWorkspace` after delete refreshes the library |
| `package.json` | **flagged**: `test:ui` registration line `node tests/ui-outbound-tools.mjs` |
| `tests/job-steps.test.mjs` | new test: digest read route (empty → published summary/sources/hash, 404 unknown notebook) |
| `tests/artifacts.test.mjs` | new test: DELETE removes artifact from library/workspace, detail 404, unknown id 404 (API regression; route existed before) |
| `tests/ui-outbound-tools.mjs` | new E2E: RED reachability probe for all three entries, then grant → preview → call → audit counts → revoke → refused; digest start/view/reopen; artifact delete cancel+confirm with library refresh |
| `docs/extensions-status.md` | new Not-Run record copying the audit P2 categories (T27/T28/T32/T34/T35 + isolation/real transport + A/B/C/E categories) |

Not touched: `outbound_tools.rs` (routes/executor already existed; the UI mirrors
the declared field labels and the server remains the schema authority),
`jobs.rs`, `api.rs` (no new module), other components/docs/ledger files.
No `git add/commit/push`. No DB migration.

## Before → after

| Item | Before | After |
| --- | --- | --- |
| T26 outbound tools | `outbound_tools.rs` routes + `policy.cjs:34-39` + node test existed; renderer zero calls | real window grants, previews, executes, revokes; audit UI shows core execution counts; refusal/revocation/doctext/schema negatives shown in-window |
| Digest (P1 #5) | `job_steps.rs:55` submit only, no read route, no desktop entry | `GET …/digest` returns the stored publication; desktop starts a digest and shows/reopens the latest result |
| Artifact delete (P2) | `DELETE /api/artifacts/{id}` allowlisted (`policy.cjs:151`) but zero renderer callers | editor confirmation → delete → library refreshes → 404 |

## RED (before the wiring)

- `red-node-digest.log` — EXIT=1: new digest test fails at the first read with
  `Error: 接口不存在或已删除` (`status: 404, code: 'not_found'`); 3 existing
  tests pass.
- `red-ui-outbound-tools.log` — EXIT=1 from the reachability probe:
  `missing desktop entries: sidebar 外部工具 entry; studio 资料清单 entry;
  artifact editor 删除作品`.
- `red-node-artifacts-delete.log` — EXIT=0: the DELETE route already worked
  (audit says API existed, the missing piece was the renderer), so this is the
  API regression kept green for the UI change.

## GREEN on the final tree (exact commands, exit codes)

| # | command | exit | log |
| --- | --- | --- | --- |
| 1 | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 | `final-cargo-build.log` (one pre-existing `EvidenceKind` dead-code warning) |
| 2 | `node --test tests/outbound-tools.test.mjs tests/job-steps.test.mjs tests/artifacts.test.mjs tests/jobs.test.mjs` | 0 | `final-node-quartet.log` (21/21) |
| 3 | `npm run typecheck` | 0 | `final-typecheck.log` |
| 4 | `npm run build:web` | 0 | `final-build-web.log` |
| 5 | `node tests/ui-outbound-tools.mjs` | 0 | `final-ui-outbound-tools.log` |
| 6 | `node tests/ui-artifact-history.mjs` | 0 | `final-ui-artifact-history.log` |
| 7 | `node tests/ui-job-notifications.mjs` | 0 | `final-ui-job-notifications.log` |
| 8 | `npm run test:guards` | 0 | `final-guards.log` (20/20) |
| 9 | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 | `final-observe-check.log` (11 PASS / 0 FAIL) |
| 10 | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 | `final-learning-invariants.log` (6/6) |

Diagnostics: 11 + 6 = **17/17**.

## What the E2E proves

- The reachability probe fails on the pre-change tree with all three missing
  entries named, and passes here.
- T26: no grant → refusal message with the document text as the query and
  `data-executions="0"`; grants per tool; read echoes the query; write preview
  is audited (`status=preview`) and does not move executions; write executes
  (`ok`); empty required field → schema 4xx, audited `invalid`, executions
  unchanged; revoke → the same call is refused and executions stay 2; the UI's
  count equals `GET …/outbound-tools/audit.executions`, and the two `ok` rows
  name `lookup.read` + `record.write`.
- Digest: empty state → 生成资料清单 → poll → latest publication shows both
  seeded sources, its stored `digest_hash`, `total_chars` and record id; the
  read route agrees; closing and reopening shows the same stored digest id.
- Delete: 删除作品 → alertdialog states the action cannot be undone → cancel
  keeps it → confirm deletes, the modal closes, the library refresh drops the
  entry, and `GET /api/artifacts/{id}` is 404.

Unknown-tool 4xx is covered by the existing core test
(`tests/outbound-tools.test.mjs`: `record.delete` → 未声明的外部工具); the UI
only offers declared tools by design. Real outbound transport stays a mock —
recorded as Not Run in `docs/extensions-status.md`, not as delivered.

## Residual risks

- The outbound executor is still the in-process mock (`outbound_tools.rs:4`);
  this slice proves the permission/audit surface, not a real transport.
- The UI mirrors the declared field labels (`query`, `title`, `value`) from the
  server's schema; an unknown declaration gets a grant button but no call form,
  and the core still validates every call.
- `window.notebook.request` loses the typed `code` across `contextBridge`
  (already observed in `phase3-ext-analysis`); this UI asserts server messages,
  not codes.
- The digest read returns the latest publication only (no list/history); that
  is the minimal route the audit asked for.
