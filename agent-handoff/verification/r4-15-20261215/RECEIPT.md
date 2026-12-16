# R4-T15 receipt — 把下一步接回原文

- Ticket: **R4-T15** (related R3-T18, R3-T19, R3-T20, R3-T21)
- Evaluation: **Q08**, **Q11**, **Q26**
- Status: **in_progress** (server + panel code complete; integrator must register the suite and mount the UI; real-user observation Not Run)
- Base: `23b627f218cfa12c9ba1558a7d4b48c57f301f16`, all changes **uncommitted** (two other workstreams edit disjoint files in the same tree)
- Environment: Windows 11, Node v26.13.1, rustc 1.100.1, SQLite schema v53, bundle v22
- Core binary: `target/debug/open-notebook-core.exe` sha256 `00eb3e65fc3ef45126d78013de4bf2209837775e0a29dc2fdbc1bde25367a39a`
- Logs and hashes: `red.log`, `green.log`, `focused.log`, `learning-relations.log`, `typecheck.log`, `commands.txt`, `sha256.txt`, `log-sha256.txt`

## What changed

| File | Change |
|---|---|
| `crates/notebook-core/src/learning/next_action.rs` (new, stub filled) | The shared deterministic next-action selector: prerequisite / openability / due validation, last-effective-review-action override, weak-first then earliest-due then stable-id ordering, honest per-candidate explanation, and one excluded row with the reason for every objective passed over. Pure read over committed rows. |
| `crates/notebook-core/src/learning/review_queue.rs` | The deferral no longer takes `MAX(until_ms)` over all history: the **last effective action** decides (`ORDER BY at_ms DESC, rowid DESC`). A later, shorter deferral wins; a skip keeps the due instant untouched (UI contract) and hides only its round; a defer after a skip lifts the skip. Queue rows now expose `skipped` / `override` / `valid_until`. |
| `crates/notebook-core/src/learning/projection.rs` | Every objective projection carries a `review` block (`due_at`, `due`, `skipped`, `override`, `valid_until`, `anchor_ms`, policy state/action/reason). The daily plan now uses the shared selector for `next_action` instead of the first due/first weak target, filters explicitly skipped rounds out of `due`, and returns `next_action_excluded` + `next_action_version`. |
| `crates/notebook-core/src/learning/path.rs` | `study_path` exposes the same selector result (`next_action`, `next_action_excluded`, per-step `review` and `actionable`) while the topological order stays display-only. `continue_learning.next` is that action, never the topological first item; the unread-chapter fallback is unchanged. |
| `apps/desktop/src/learning/Resume.tsx` (new) | The resume panel: shows the server's reason / due instant / deferral deadline, opens the exact quiz, source citation (attempt feedback + `citations/{label}/resolve`) or overview chapter, offers 稍后 24 小时 / 本次跳过 through the existing review-queue routes, and lists why the other objectives were passed over. |
| `apps/desktop/src/LearningPath.tsx` | The 继续学习 region renders `Resume` from the shared `continued.next`; a null next is now shown as an explicit empty state instead of falling back to the first path step. |
| `apps/desktop/src/LearningJournal.tsx` | 今日安排 shows the shared recommendation reason and the excluded list beside the existing step buttons. |
| `tests/r4-15.test.mjs` (new) | 7 HTTP cases on the real core + temporary SQLite + local mock provider. |

**No migration.** The change reuses `review_actions`, `review_decisions`, `learning_objectives`, `objective_evidence` and the existing `app_settings` relation document; no DDL is required. Generation policy and objective semantics (`policy.rs`, `objectives.rs`) are untouched.

## Acceptance evidence

| Requirement | Case | Expected | Observed GREEN | RED (pre-fix) |
|---|---|---|---|---|
| Path first item already passed / not yet due must not be the next action | R4-T15(a) | A (demonstrated, review due in 3 days, first path step) is excluded; B (needs_practice, review due yesterday, cites dry source) is the next action with `prerequisites_checked` and C (locked dependent) excluded as `prerequisite_unmet` | pass | fail: next action was A |
| Deferral must not take the maximum date | R4-T15(b) | defer +3d then +1d → `due_at` = last +1d, `override: defer`, `valid_until` = +1d | pass | fail: got +3d |
| The next step must link back to the source passage | R4-T15(c) | exact quiz/attempt/question/source; the resolve route reports `open_current: true` and the cited dry quote | pass | fail: A's target, not B's source |
| Explainable and replayable | R4-T15(d) | `reason` names the due instant and decision reason, `reasons` contains `due`, `anchor_ms` > 0, `next_action_excluded` names A as `passed_not_due`; plan and continue are byte-equal on the selected action; two reads and a real restart replay it unchanged | pass | fail: no reason/exclusions, wrong objective |
| Skip takes effect without moving the due instant; last action wins | R4-T15(e) | defer → `override: defer`, not offered; then skip → `skipped: true`, due back to the policy value, not offered; new evidence opens the next round | pass | fail: `skipped` absent, A still offered |
| Low disturbance: suggestions are pull-only | R4-T15(e2) | empty notebook → `empty: true`, plan `next_action: null`; reading plan/continue/creating a goal writes no `review_actions`/`review_decisions`; only the explicit queue read persists history | pass | pass (unchanged baseline) |
| 1000-node and cycle performance | R4-T15(f) + `learning-relations.test.mjs` | 1000 nodes: `learning-path` 954 ms, `learning-continue` 1063 ms, same objective chosen by both and by a repeated read; stored cycle refused before ordering (existing test 7/7) | pass | new case, adds to the card's perf record |
| Existing R3-T18/T19/T20/T21 contracts | `r4-14`, `learning`, `learning-objectives`, `review-queue`, `learning-relations`, `learning-overviews` suites | 36/37 + 7/7; only `learning-overviews.test.mjs:163` fails, the known `context_plan/studio.rs` failure of another workstream | pass except the documented external failure | — |

## Commands

See `commands.txt` for the argv/cwd/exit/log table. Summary: RED `node --test tests/r4-15.test.mjs` exit 1 (5/6 fail); GREEN same command exit 0 (7/7); focused suite exit 1 with the single documented external failure; `learning-relations` exit 0 (7/7); `npm run typecheck` exit 0.

## Not Run

- Real-user path click through both entries in Electron (`ui-learning-path` / a new `ui-r4-15` script) — integrator must register and run; HTTP evidence covers the same server routes.
- 删除原文 / 重开草稿 end-to-end in this suite: covered by the existing focused `learning-objectives` (review_source after source removal) and `learning`/`ui-learning-journal` journal-restart suites, not re-run in Electron here.
- Full §8.2 gate, per instruction.
- Real model/human study outcomes; Q08/Q11/Q26 remain protocol-level only.

## Rollback

Revert the four Rust modules and the three TSX files; the new test file and `next_action.rs` are additive. Storage is unchanged, so an old binary reopens the same database with no migration.

## Next command (integrator)

```
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-15.test.mjs
npm run typecheck
npm run build:web   # before any Electron UI run
```
