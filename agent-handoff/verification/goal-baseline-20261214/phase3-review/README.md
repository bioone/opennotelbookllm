# phase3-review — 继续学习、学习日志与今日安排（R3-phase3 `task-review`）

Scope: make progress, weak points, an editable learning journal and a daily
plan real, deterministic and viewable. Everything is a read projection over
committed rows (no model calls); the journal skeleton is deterministic local
text stored in the already-installed generic `app_settings(key,value)` store, so
there is no DB migration. A "day" is explicit: the client sends its local date
and UTC offset, and the server never guesses a timezone or a read clock for a
due instant.

## Files changed

- `crates/notebook-core/src/learning/projection.rs` (new) — per-objective
  progress/weak-point projection and the daily plan; explicit `day` plus
  `tz_offset_minutes` window; queue decisions reused, not reimplemented.
- `crates/notebook-core/src/learning/journal.rs` (new) — daily journal preview,
  idempotent generate, protected user save, recent-entry list; counts derived
  from `learning_review_events`, `review_actions`, `quiz_attempts`,
  `objective_evidence`, `notes`, `learning_overview_progress`.
- `crates/notebook-core/src/learning/objectives.rs` — `effective_evidence_details`
  keeps the evidence row identity (id/attempt/question/kind/at) under the same
  validity rule; the old tuple API remains.
- `crates/notebook-core/src/learning/review_queue.rs` — rows carry the basis
  (evidence id, attempt, question, kind, at); `queue_items(…, persist)` lets the
  queue keep its append-only history while plan/export stay read-only; new
  `GET …/review-queue/export` returns a deterministic `.ics` body (stable UID
  `review-<objective_id>@open-notebook`).
- `crates/notebook-core/src/learning.rs` — module/routes registration.
- `apps/desktop/src/LearningJournal.tsx` (new) — today's plan, progress/weak
  points, editable journal, ICS export.
- `apps/desktop/src/LearningGoals.tsx` — queue row prints its decision basis;
  mounts the journal panel.
- `apps/desktop/electron/policy.cjs` — allowlist for the five new routes and
  the export (outside the original ownership list, same as the quiz slice; the
  route-parity guard enforces the decision).
- `tests/learning.test.mjs`, `tests/review-queue.test.mjs`,
  `tests/ui-review-queue.mjs`, `tests/ui-learning-journal.mjs` (new);
  `package.json` registers the new UI test in `test:ui`.

## Required behavior, before → after

| # | Before | After |
|---|---|---|
| 1 | no progress projection | `GET …/learning-progress`: reading-complete chapters and independent passes counted separately, latest outcome, weak point (latest valid incorrect or missing independent check), next step with quiz/source; same rows → same projection; deleting evidence or a stale quiz revision changes it |
| 2 | queue row showed counts only | row keeps verbatim state/action/due/reason + policy version and adds the evidence id/attempt/question/kind it decided from; skip/defer unchanged; local midnight (23:59:59 vs 00:00:00) and a client timezone change move the local window, never the due instant |
| 3 | no journal | markdown skeleton per local day from review actions, card grades, submitted attempts, bound evidence and notes; preview does not persist; generate is idempotent (one `app_settings` key per day); a user edit survives regeneration and restart; repeated export/regeneration creates no duplicates |
| 4 | no daily plan | `GET …/learning-plan/{day}/{tz}`: due reviews (including overdue) + weak points + one suggested next action, scoped to the explicit local day; rendered in the desktop and recomputed after restart |
| 5 | no calendar file | `GET …/review-queue/export` JSON carries an `.ics` body for already-due items, local only, byte-identical across repeated exports, one stable UID per objective |
| 6 | no E2E | `tests/ui-learning-journal.mjs`: sees plan/weak points/progress, edits the journal, restarts Electron, asserts persistence and no duplicates, runs the next step and the ICS export through the real bridge |

## RED (before implementation; old core + old dist)

| log | command | exit | failure |
|---|---|---|---|
| `red-node-phase3-review.log` | `node --test --test-name-pattern "phase3-review\|local midnight boundary" tests/learning.test.mjs tests/review-queue.test.mjs` | 1 | 6 tests, all `404 not_found` / `接口不存在或已删除` on `learning-progress`, `learning-plan`, `learning-journal`, `review-queue/export` |
| `red-node-review-basis.log` | `node --test --test-name-pattern "one independent correct\|empty goal keeps" tests/review-queue.test.mjs` | 1 | `AssertionError: the decision names its evidence row` — actual `undefined`, expected `true`; `a data-less decision has no evidence basis` — actual `undefined`, expected `null` |

## VERIFY (all exit 0, final code)

| log | command | result |
|---|---|---|
| `verify-cargo-build.log` | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 |
| `verify-node-learning.log` | `node --test tests/learning.test.mjs tests/learning-objectives.test.mjs tests/review-queue.test.mjs tests/learning-flashcards.test.mjs tests/learning-overviews.test.mjs` | 0 (23/23) |
| `verify-typecheck.log` | `npm run typecheck` | 0 |
| `verify-guards.log` | `node --test tests/route-parity.test.mjs tests/core-freshness.test.mjs tests/gate-coverage.test.mjs` | 0 (15/15) |
| `verify-build-web.log` | `npm run build:web` | 0 |
| `verify-ui-learning-journal.log` | `node tests/ui-learning-journal.mjs` | 0 (6 PASS) |
| `verify-ui-review-queue.log` | `node tests/ui-review-queue.mjs` | 0 (11 PASS) |
| `verify-ui-learning-overviews.log` | `node tests/ui-learning-overviews.mjs` | 0 |
| `verify-observe.log` | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 (11/11) |
| `verify-learning-invariants.log` | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 (6/6) → 17/17 |
| `extra-node-learning-related.log` | `node --test tests/quizzes.test.mjs tests/learning-deck-budget.test.mjs tests/portable-copy.test.mjs` | 0 (24/24) |

## Residual notes

- DST: the client sends its current UTC offset, so a local day is a 24-hour
  window at that offset. A transition inside the requested day is not modelled;
  the boundary test uses fake offsets for exactly that reason.
- The `.ics` download uses an object URL in the renderer. The E2E verifies the
  route through the preload bridge and byte-identical repeated content; the
  host did not emit a Playwright download event (`NOTE` in the log), so the
  native save-dialog hand-off is recorded as not exercised.
- Journal entries live in `app_settings`, which the portable copy does not
  carry (unchanged export scope); entries are per-workspace local state.
