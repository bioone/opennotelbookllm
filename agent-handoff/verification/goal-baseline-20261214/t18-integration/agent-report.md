# T18/T19 agent report (worktree .tmp/wt/t18) — 2026-12-14

Retrieved from agent task 17a78de4-f848-49d (226 tool uses, 38% context, ~33 min).

## Status: DONE — all five target checks green

**Files changed (all modified, no new files created):**
- `crates/notebook-core/src/learning/objectives.rs` — list `notebook_id` column fix; shared `CURRENT_EVIDENCE_SQL` validity rule + `effective_evidence()` / `current_revision_created_at()`; list counts now exclude stale evidence.
- `crates/notebook-core/src/learning/policy.rs` — `evaluate(events, now, anchor)`; zero/missing timestamps fall back to the objective-revision anchor, never the read clock; new unit test.
- `crates/notebook-core/src/learning/review_queue.rs` — queue reads effective evidence only; anchor from current revision; `evidence_count` = effective; defer rejected when `until <= server clock` (400) inside the transaction.
- `crates/notebook-core/src/learning/review_events.rs` — transactional CAS: optional `card_revision`; stale revision → 409, no write; same request_id+same content → original event; different content → 409.
- `tests/learning-objectives.test.mjs`, `tests/review-queue.test.mjs`, `tests/learning-flashcards.test.mjs` — new contract tests (RED first). One pre-existing T19 test reordered: quiz regeneration now precedes binding so the 24h pair runs on one current revision (old-revision evidence is stale by design); its regenerate assertion and all other assertions kept.

**Check results before → after**

| Check | Before | After |
|---|---|---|
| T18-identity | FAIL (`notebook_id_equals_goal:true`) | PASS (`notebook_id_correct:true`) |
| T19-stale | FAIL (`after:developing`, `listed_independent:3`) | PASS (`after:not_assessed`, count 0; total 3 / stale 3) |
| T19-read | FAIL (due.size 3, rows [1,2,3]) | PASS (due.size 1, rows [1,1,1]) |
| T19-past-defer | FAIL (accepted) | PASS (400) |
| T20-stale-grade | FAIL (accepted, saved rev 2, events 2) | PASS (409, events 1) |
| T19-future/T20-idempotent/T20-history controls | true | true |

**RED evidence (HEAD binary):** observe `--check` exit 1 (`"after":"developing"`, `notebook_id_correct:false`); invariants `--check` exit 1 (`different_due_dates:3`, counts `[1,2,3]`, `past_accepted:true`, `stale_review_accepted:true`); new tests exit 1: `notebook id mismatch`, `due drift actual 3 expected 1`, `expected 409 got undefined`.

**Commands / exit codes** (from `E:/electron/notebook/.tmp/wt/t18`):

| Command | Exit |
|---|---|
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` (fresh tree) | 0 |
| `… TEMP=… cargo build --locked -p open-notebook-core` (cold, aws-lc-sys) | 0 |
| `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 1 — T18-identity/T19-stale PASS; 7 unrelated FAILs remain |
| `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 (6/6 true) |
| `node --test tests/learning-objectives.test.mjs tests/review-queue.test.mjs tests/learning-flashcards.test.mjs` | 0 (11/11) |
| `node --test --test-concurrency=2 tests/learning.test.mjs tests/learning-overviews.test.mjs tests/quizzes.test.mjs` | 0 (10/10) |
| `cargo test -p open-notebook-core --lib learning` | 0 (12 passed) |

**Residual risks / Not Run**
- Environment: the machine's EDR (CorpLink) denies non-project writes to new/untrusted processes; cold `aws-lc-sys` builds die with `cl D8050 … c1.dll` and the core cannot use OS temp (`os error 5`). `TEMP/TMP` inside the worktree fixes both; all worktrees show identical failures. No repo change addresses this.
- Observe T15/T16/T17/T20-budget failures belong to other agents' tickets.
- Not Run: UI suites (`ui-review-queue.mjs`, `ui-learning-objectives.mjs`) — deferred in the worktree; the integrator runs them in the main tree after the merge. No schema migration (v52 unchanged). No `revoke` endpoint exists, so validity covers revision mismatch only.
- No git add/commit/push performed.
