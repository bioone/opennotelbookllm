# phase-3 task-lessons evidence

2026-12-14 · repo `open-notebook-rust` @ `64af6e2` (working tree carried the
earlier phase slices) · scope: `crates/notebook-core/src/learning/**`,
`apps/desktop/src/LearningPath.tsx` (new), `LearningGoals.tsx`,
`LearningOverviewStudio.tsx`, `App.tsx`, `types.ts`,
`apps/desktop/electron/policy.cjs` (allowlist only), `package.json` (script
registration only), `tests/learning-relations.test.mjs` (new),
`tests/ui-learning-path.mjs` (new), `tests/learning-overviews.test.mjs`
(one added test).

## What was built

- **Prerequisite relations (knowledge-point graph).** Knowledge points are the
  existing learning objectives. Directed edges `dependent_id -> prerequisite_id`
  live in one opaque JSON document per notebook in the already-installed
  `app_settings` store under `learning.relations.v1:<notebook_id>` — no
  migration, no second lesson table. `GET/POST /learning-objectives/relations`
  and `DELETE /learning-objectives/relations/{dependent}/{prerequisite}` add,
  list and remove; adding or removing twice is idempotent; self edges, cycles,
  missing/dangling targets and cross-notebook targets are refused with a stated
  error (`先修关系不能指向目标自己`, `先修关系不能形成循环`, `学习目标` 404 for
  missing/foreign). `DELETE /learning-objectives/{id}` removes every edge that
  touches the objective in the same transaction. Edges are keyed by stable
  objective id, so rewriting an objective keeps them while its old evidence goes
  stale — a rewrite never silently satisfies an old prerequisite.
- **Personalized path.** `GET /learning-path` recomputes a topological order
  from the stored DAG plus the real mastery projection
  (`projection::progress_parts`): prerequisites precede dependents, weak points
  first among ready nodes (needs_practice > not_assessed > developing >
  demonstrated), stable id tie-break. Each step carries server reason codes
  (`weak_point`, `prerequisite`, `next`), a readable reason, prerequisite and
  dependent ids, the real weak points and the shared `next_step` target. Same
  rows and clock produce the same order; a corrupt stored cycle is a 400 before
  any ordering. No model call.
- **Continue learning.** `GET /learning-continue` derives the most recent study
  position from existing rows only: the last submitted quiz attempt
  (`quiz_attempts.updated_at`), the last graded card
  (`learning_review_events.at_ms`) or the last visited overview chapter
  (`learning_overview_progress.updated_at`), with a deterministic tie-break.
  The next step reuses the path's first `next_step` (exact quiz/source targets)
  and falls back to the exact next unread chapter (`overview_id` +
  `chapter_id`). Empty state is explicit (`empty:true`, both null); a restart
  cannot move it.
- **Lesson/overview binding untouched.** No `learning_overviews/**` change and
  no second lesson store. The added overview test asserts the stored
  `chapters_json` and progress row are byte-identical after relations/path
  reads and writes, and that the only new persisted state is the
  `learning.relations.v1:<notebook>` app_settings key with no relation table.
- **UI.** New `LearningPath` panel inside the learning-goals panel of the
  learning-overview modal: continue-learning entry with `继续学习`, prerequisite
  editor (selects, list of edges, remove), server refusals shown verbatim, and
  the ordered path with reason codes. Continue-learning chapter targets open
  the exact chapter through the normal progress `visit` write
  (`LearningOverviewStudio` gained `initialChapterId`).

## RED evidence (failing assertions first)

| Log | Observed |
|---|---|
| `red-learning-relations.log` | 0 pass / 6 fail; routes missing (`404 学习目标不存在或已删除`, `405`) |
| `red-learning-overviews.log` | new test fails, 5 existing pass |
| `red-ui-learning-path.log` | `locator.waitFor: Timeout` waiting for region `学习路径` (panel did not exist) |
| `red2-learning-relations.log` | first implementation pass: 5/6, explicit-empty semantics corrected |
| `event1/2/3-ui-learning-path.log` | test-harness locator fixes only (strict-mode, substring); product behavior unchanged |

## GREEN commands (all exit 0)

| # | Command | Exit | Log |
|---|---|---|---|
| 1 | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 | `green-cargo-build.log` |
| 2 | `node --test tests/learning-relations.test.mjs tests/learning-objectives.test.mjs tests/review-queue.test.mjs tests/learning-overviews.test.mjs tests/learning.test.mjs` | 0 (27 pass) | `green-node-tests.log` |
| 3 | `npm run typecheck` | 0 | `green-typecheck.log` |
| 4 | `npm run build:web` | 0 | `green-build-web.log` |
| 5 | `node tests/ui-learning-path.mjs` | 0 (6 PASS) | `green-ui-learning-path.log` |
| 6 | `node tests/ui-learning-overviews.mjs` | 0 | `green-ui-learning-overviews.log` |
| 7 | `node tests/ui-review-queue.mjs` | 0 | `green-ui-review-queue.log` |
| 8 | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0; output tail identical to the pre-change baseline (`baseline-observe.log`) | `green-observe.log` |
| extra | `node tests/ui-learning-objectives.mjs` | 0 | `green-ui-learning-objectives.log` |
| extra | `node tests/ui-learning-journal.mjs` | 0 | `green-ui-learning-journal.log` |
| extra | `node --test tests/route-parity.test.mjs tests/core-freshness.test.mjs tests/gate-coverage.test.mjs tests/toolchain-pin.test.mjs tests/job-phase-contract.test.mjs` | 0 (20 pass) | `green-guards.log` |
| extra | `npm run test:integration` | 0 (544 pass) | `green-integration-full.log` |

Baseline before the change: `baseline-node-learning.log` (20 pass),
`baseline-observe.log` (exit 0).

## Registration lines flagged (only these, as prior slices did)

- `apps/desktop/electron/policy.cjs`: six allowlist entries — `GET/POST
  /learning-objectives/relations`, `DELETE
  /learning-objectives/relations/{id}/{id}`, `DELETE
  /learning-objectives/{id}`, `GET /learning-path`, `GET /learning-continue`.
  `tests/route-parity.test.mjs` passes.
- `package.json`: `tests/learning-relations.test.mjs` added to
  `test:integration`; `node tests/ui-learning-path.mjs` added to `test:ui`.

## Residual risks / Not Run

- Full `agent-handoff/verification/goal-baseline-20261214/gate-8.2.sh` (14/14)
  was **not run**; its learning-relevant subset plus the guards suite were run
  and are green.
- Full `npm run test:ui` (40+ suites) was **not run**; the affected learning
  suites (path/overviews/review-queue/objectives/journal) are green.
- Portable copy / workspace export still carries objectives, decks and
  overviews but not the relation document (out of scope for this slice); a
  copied notebook starts with an empty graph.
- A corrupted relation document fails loudly (400/500 with the original
  document left in place) and therefore blocks relation writes and path
  ordering until repaired; this is intentional, not a silent empty graph.
