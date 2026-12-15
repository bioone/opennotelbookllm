# T20 cancel / restart contract evidence — 2026-12-15

Scope: `crates/notebook-core/src/learning.rs` deck generation path (no production
change was needed) and `tests/learning-deck-budget.test.mjs` (two new tests).
Base revision `64af6e2`; binary `target/debug/open-notebook-core.exe` rebuilt from
the current tree before any run.

## Commands and exits

| # | Command | Exit |
|---|---|---|
| 1 | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 (`build-red.log`) |
| 2 | `node --test tests/learning-deck-budget.test.mjs` (RED attempt) | 0, 5/5 pass (`red-learning-deck-budget.log`) |
| 3 | `node --test tests/learning-deck-budget.test.mjs tests/studio-learning-jobs.mjs tests/learning-flashcards.test.mjs` | 0, 9 tests pass (`gate-1-studio-learning.log`) |
| 4 | `node --test --test-concurrency=2 tests/jobs.test.mjs tests/job-steps.test.mjs tests/artifacts.test.mjs` | 0, 18 tests pass (`gate-2-jobs-artifacts.log`) |
| 5 | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0, all 11 PASS incl. T20-budget / T20-cap-control (`gate-3-observe-check.log`) |

## RED status

The two new tests (`R3-T20: a dispatched deck cancelled mid-request ...`,
`R3-T20: core termination during a deck request ...`) were written and run
before any production edit. Both passed on the first run: the deck path already
rides the shared `studio_jobs::submit` admission/hold/ticket/ledger machinery
(`Ticket::check` inside `store_deck`'s transaction; `usage_ledger::track`;
`reconcile_on_startup`; the `jobs`-status trigger that drops holds), so the
contract was already satisfied. No failing assertion existed and no production
fix was made; the assertions are kept as regression.

## Observed shapes

`probe-status.mjs` reproduces the cancel case once and prints the durable state
(`probe-status.log`):

- job `cancelled`; provider calls 1; decks 0
- job ledger: `request_count=1`, single `chat` dispatch `unknown_remote`,
  tokens `null`, `usage_source=unknown` (the dropped future never fabricates a 0)
- notebook ledger: `request_count=1`, `reserved_requests=0`; no holds
- accepted alternative shape in the test: provider reply finished before
  cancellation was observed -> `completed` with real 100/30 provider counters;
  both are honest, neither publishes.

Restart case: SIGKILL while the provider is blocked, restart on the same
dataDir -> job `failed`, `remote_state=unknown`, step `unknown_remote`,
event `job_interrupted`, ledger `request_count=1`/`unknown_remote` preserved,
provider calls stay 1, decks/cards 0, `/retry` and `/resume` 409, and the same
`client_request_id` reuses the failed job without a second dispatch.

## Residual risk / not run

- No production mutation test was run; the cancel test's settle probe
  (`ON_JOB_CONCURRENCY=1`, second notebook generation completes before the
  assertions) makes the absence of a late-write deck observable rather than
  timing-dependent.
- Full §8.2 gate was not re-run here; only the four commands above, which the
  task scoped. The tree was reported 17/17 before this change and command 5
  stays green.
