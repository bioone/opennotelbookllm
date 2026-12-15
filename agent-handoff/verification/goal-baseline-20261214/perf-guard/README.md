# perf-guard evidence — R3-T12 phase 2 (task-perf-guard)

Session: 2026-12-14, main checkout `E:/electron/notebook/open-notebook-rust`,
Windows Debug core (`target/debug/open-notebook-core.exe`), Node v26.13.1.

Files added by this task:

- `tests/eval/perf-guard.mjs` — the guard (explicit npm script `test:perf`).
- `package.json` — `"test:perf": "node tests/eval/perf-guard.mjs"` (not wired
  into `test:integration` / `test:ui` / §8.2).
- `docs/performance-guard.md` — the written policy.
- this directory.

## Green runs

| log / report | command | exit | result |
|---|---|---:|---|
| `test-perf.log`, `test-perf.report.json`, `test-perf.bench.json`, `test-perf.bench.log` | `npm run test:perf -- --out <dir>/test-perf.report.json --receipt <dir>/test-perf.bench.json --bench-log <dir>/test-perf.bench.log` | 0 | 89 pass, 4 warn, 0 fail; quality Top1 98/100, Top5 100/100, MRR 0.9867, source recall 1.0 |
| `test-perf-default.log` | `npm run test:perf` | 0 | 90 pass, 3 warn, 0 fail (reports under gitignored `test-output/`) |
| `test-perf-replay.log`, `test-perf-replay.report.json` | `node tests/eval/perf-guard.mjs --replay <dir>/test-perf.bench.json ...` | 0 | 88 pass, 4 warn, 0 fail, 1 info |
| `quality-only.log`, `quality-only.report.json` | `node tests/eval/perf-guard.mjs --quality-only ...` | 0 | 54 pass, 0 warn, 0 fail, 2 info |
| `size-10000.log`, `size-10000.report.json` | `node tests/eval/perf-guard.mjs --size 10000 ...` | 0 | 90 pass, 1 warn, 0 fail, 1 info; every 10k envelope metric inside the recorded band (the warn is `warm_global_p95` 12.6 ms vs 7.7 ms, 1.63× on a millisecond metric, far below the 50 ms warm floor) |
| `smoke-fresh.log`, `smoke-fresh.json` | `node tests/eval/lexical-bench.mjs --smoke --require-background --out <dir>/smoke-fresh.json` | 0 | calibration raw harness receipt at smoke scale |
| `library-search-index.log` | `node --test tests/library-search.test.mjs tests/library-index.test.mjs` | 0 | 20/20 pass |
| `observe-check.log` | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 | 11/11 PASS |
| `learning-invariants.log` | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 | 6/6 true (11 + 6 = 17/17 diagnostics) |

Note on `test:guards`: `npm run test:guards` currently exits 1 in this working
 tree on the pre-existing `tests/job-phase-contract.test.mjs` assertion ("the core
writes phases the renderer does not declare: cancelled, failed, idle, interrupted,
running"). That test reads only `crates/notebook-core/src/**` and
`apps/desktop/src/types.ts`; the second `phase:` union it collides with was added
by uncommitted working-tree changes (`git show HEAD:apps/desktop/src/types.ts` has
only the Job union). It reproduces standalone and is unrelated to this task's
files. The gate-coverage test that governs new files under `tests/` passes, which
confirms `tests/eval/perf-guard.mjs` is correctly reachable from `test:perf`
without being a `.test.mjs` collected by the integration gate. It was not fixed
here (out of scope); recorded in `test-guards.log`.

The four warnings in the smoke runs are the machine-noise band, not failures:
`index_ready` / `postings_confirmed` ratios 1.7–2.0× on a 67–71 ms baseline (one
50 ms poll quantum), and `warm_global_p95` ~2.1–3.0× on a 4 ms baseline. All are
below the absolute floors (readiness 150 ms, warm 50 ms), so they stay warn-only
and the run exits 0 by design. The 10k run has one such warning because its
baselines are 1.2–1.6 s, where one poll quantum is <5%.

## RED evidence (guard must fail)

| log / report | violation injected | exit | result |
|---|---|---:|---|
| `red-corrupt-judgments.report.log`, `red-corrupt-judgments.report.json`, `red-corrupt-judgments.bench.json`, `red-corrupt-judgments.bench.log` | temp copy of `judgments.json` (3 records' en lookup+question queries replaced with nonsense tokens, real file untouched; injected via `--judgments` preload shim) | 1 | 19 hard failures: overall Top1 92 < 98, Top5 94 < 100, MRR 0.9267 < 0.98, source recall 0.94 < 1.0, en subset Top1 43/49 / Top5 44/50, lookup and question subsets below floor, `judgments_sha256` mismatch (74 pass, 19 fail) |
| `red-doctored-receipt.log`, `red-doctored-receipt.report.json`, `red-doctored-receipt.json` | doctored copy of a real smoke receipt: dataset 1000→500, one marker probe dropped, selected scope 50→25, out-of-scope hits 1, foreground rows 600 (>512), `--require-background` removed from argv, samples 100→99, frequent global P50 23→500 ms | 1 | 12 hard failures: `structure.require_background_flag`, `structure.dataset`, `quality.samples`, `quality.exhaustive_parity_cases`, `warm_global_markers`, `warm_selected_markers`, `warm_rows_read`, `out_of_scope_zero`, `counts`, `require_background`, `envelope.frequent_global_p50` (21.6×), `envelope.frequent_global_p95` (21.0×) |

Both RED runs prove the guard refuses exit 0 when a quality, scope/sample or
gross-envelope invariant is violated. The corrupted judgments copy and the
doctored receipt are evidence artifacts only; the real `judgments.json` and the
recorded baselines were never modified.

## Baseline sources used by the guard

- `agent-handoff/verification/goal-baseline-20261214/perf-background/smoke-after.json`
- `agent-handoff/verification/goal-baseline-20261214/perf-profiling/compare-results.json`
- `agent-handoff/verification/goal-baseline-20261214/perf-profiling/10000-after.json` (and 50000/100000)
- `agent-handoff/verification/goal-baseline-20261214/perf-background/BENCHMARK-COMPARISON.md`
