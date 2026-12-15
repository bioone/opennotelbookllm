# Lexical retrieval performance and recall guard

Ticket: R3-T12 phase 2 (task `task-perf-guard`). The guard is
`tests/eval/perf-guard.mjs`, exposed as the explicit npm script `test:perf`.
It wraps the existing benchmark harness (`tests/eval/lexical-bench.mjs`) and the
frozen bilingual judge set, and turns their recorded phase-2 results into a
regression contract. It does not replace the benchmark and it does not introduce
new metrics: every quality floor and sample count is the value already recorded
in `agent-handoff/verification/goal-baseline-20261214/`.

`test:perf` is deliberately **not** part of `test:integration`, `test:ui` or the
§8.2 gate. It is a single, explicit run that is supposed to be watched and
recorded before and after retrieval changes.

## Run

```sh
# default: one smoke-scale harness run (1000 passages) with markers + quality + envelope
npm run test:perf                      # exit 0 pass, 1 hard failure, 2 unusable setup

# faster quality-only gate (no marker/scope probes, no timing envelope)
node tests/eval/perf-guard.mjs --quality-only

# single recorded envelope size, same comparison rules as the default
node tests/eval/perf-guard.mjs --size 10000  --cold-runs 3
node tests/eval/perf-guard.mjs --size 50000  --cold-runs 3
node tests/eval/perf-guard.mjs --size 100000 --cold-runs 3

# evaluate an existing harness receipt without re-running it
node tests/eval/perf-guard.mjs --replay test-output/lexical-100000.json

# full three-size benchmark protocol (recorded baseline shape), then replay each
node tests/eval/lexical-bench.mjs --size 10000  --cold-runs 3 --require-background --out test-output/lexical-10000.json
node tests/eval/lexical-bench.mjs --size 50000  --cold-runs 3 --require-background --out test-output/lexical-50000.json
node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 3 --require-background --out test-output/lexical-100000.json
node tests/eval/perf-guard.mjs --replay test-output/lexical-10000.json
node tests/eval/perf-guard.mjs --replay test-output/lexical-50000.json
node tests/eval/perf-guard.mjs --replay test-output/lexical-100000.json
```

The default run is under five minutes (about 3–7 s on the recorded machine).
`--strict` also fails on warnings. Useful flags: `--out <report.json>`,
`--receipt <bench.json>`, `--bench-log <log.txt>`, `--baseline <dir>`. For live
runs the report JSON and the raw harness log are always written (default
`test-output/`); `--replay` writes only the report.
`--judgments <path>` is a negative-test injection only (see "Negative testing");
`npm run test:perf` never uses it. The guard removes a pre-existing `--receipt`
file before launching the harness so a failed run can never be evaluated against
stale numbers.

## What is guarded

Baselines loaded by every run:

| baseline | used for |
|---|---|
| `perf-background/smoke-after.json` | smoke envelope, harness hashes, RSS checkpoints, quality timing |
| `perf-profiling/compare-results.json` | judge-set quality consistency, 10k/50k/100k after-envelope |
| `perf-profiling/<size>-after.json` | input hash, cold query and RSS checkpoint medians for a size |
| `perf-background/BENCHMARK-COMPARISON.md` | second documented final-run band (smoke, 100k) and drift warning |

### Hard checks (no tolerance)

Quality, from the frozen 100-case judge set recomputed from the raw sample rows:

- Top1 ≥ 98/100, Top5 = 100/100, MRR@5 ≥ 0.98, source recall@5 = 1.0;
- per language (zh/en: 50 cases, Top1 ≥ 49, Top5 = 50, source recall = 1.0) and
  per form (lookup: Top1 = 50; question: Top1 ≥ 48; both Top5 = 50, source
  recall = 1.0);
- 100 samples, 25 records, 50 passages, 100 exhaustive-parity cases, the frozen
  `judgments.json` sha256 `a6a357…58bea`, and reported aggregates must equal the
  aggregates recomputed from the samples.

Scope and sample integrity (so the workload cannot be silently reduced):

- the harness argv must contain the mode flag and `--require-background`, and the
  cold-run count must match the declared `--cold-runs`;
- dataset = 100 sources × size/100 pages, 5 selected sources, and the frozen
  input sha256 per size;
- 12 exact-marker probes per scope (global and 5-source), every probe returns
  exactly 1 hit; 3 frequent-term samples per scope with the full scope hit count
  and no foreground maintenance rows;
- the out-of-scope probe returns 0 hits / 0 rows read from the declared scoped
  corpus; postings-vs-exhaustive parity is recorded as identical;
- `counts` and `readiness` show the full corpus indexed with `pending = 0`;
  `foreground_rows ≤ 512` (the `--require-background` contract) and equal to the
  cold request's maintenance rows, so indexing wait cannot move into the first
  query beyond that bound;
- quality-only mode additionally requires `dataset = null` and zero cold runs.

### Warn / hard-with-floor timing rules

Machine-dependent timings are compared to the recorded baseline as
`fresh / baseline`:

| verdict | rule |
|---|---|
| PASS | ratio ≤ 1.5 |
| WARN | ratio > 1.5, and not a hard failure |
| FAIL | ratio > 2.0 **and** `fresh − baseline` exceeds the metric-class floor |

Metric-class floors: readiness (`import`, `cold_http`, `first_usable`,
`index_ready`, `postings_confirmed`) 150 ms; warm exact-marker
(`warm_global/selected` p50/p95, relevance timing) 50 ms; frequent whole-library
(`frequent_global/selected` p50/p95) 100 ms. The floors absorb the 50 ms
readiness poll quantum and single-sample smoke noise, so >2× is only a hard
failure when it is also grossly worse in absolute terms. The guard evaluates
every envelope metric against the recorded receipt and, for smoke/100k, against
the documented `BENCHMARK-COMPARISON.md` final run as a second band.

RSV/RSS checkpoints (`after_index_ready`, `after_frequent`) are warn-only above
2×. Harness hash drift (`module_sha256`, `source_sha256`) is a warning: the
structural counts and floors above are the hard protection, but a changed harness
must be reviewed on purpose. The same is true for >10% drift between the
documented table and the recorded receipts.

`--strict` turns every warning into exit 1.

## Rules for retrieval changes

1. **Measure before and after on the same inputs.** Run the harness (or the
   guard) on the same worktree state and compare receipts by `input_sha256`,
   `core_sha256` and the sample counts. The input hash is the deterministic
   generator in `tests/eval/lexical/workload.mjs`; a changed hash means the
   measurement is not comparable.
2. **Keep slow trials.** Do not retry or delete a noisy run. Record the median
   and the maximum and say which trial was slow, exactly as `perf-profiling/REPORT.md`
   §5 does. The baseline itself keeps one slow 100k index-ready trial.
3. **Envelope changes must be justified in the before/after table.** A change
   that improves one workload and regresses another inside the recorded P50–P95
   band is acceptable only if the report shows both.
4. **Never lower a quality floor or a sample count to make the guard pass.**
   Quality/recall and scope/sample checks are hard. If a genuinely intentional
   product change lowers recall, the guard is telling the truth: fix the change
   or record a new, reviewed baseline (see below).
5. **Keep the evidence.** Save the guard report, the harness receipt, the raw
   log and the command list under
   `agent-handoff/verification/goal-baseline-20261214/perf-guard/` (or the
   current ticket's evidence directory).
6. **Refresh the baseline only on purpose.** A legitimate new baseline means
   updating the recorded receipts/`compare-results.json`, the four input hashes,
   the module hashes and the documented table together, in one reviewed change,
   with a fresh before/after report. Editing a threshold constant without that
   evidence defeats the guard.

## Negative testing

`--judgments <path>` makes the child harness read a temporary copy of
`judgments.json` through a preload shim (the real file is never modified). This
proves the guard fails on quality loss; it is not usable to pass the guard.
`--replay <doctored-receipt.json>` proves the scope/sample and envelope checks.
Evidence for both is kept in the guard evidence directory (`red-*` files).

## Exclusions / Not Run

- **Debug build.** All numbers are Windows Debug (`cargo build -p open-notebook-core`),
  not a release build; absolute latency is not a product claim.
- **OS file cache is not flushed.** Cold timing is "first request in a fresh
  workspace", not a cold device.
- **Single machine, single smoke sample.** The smoke run is one sample per
  metric; P95 values at millisecond scale are noisy by construction, which is
  why they are warn-only with floors. The 10k/50k/100k baselines are medians of
  three cold runs.
- **Synthetic corpus.** Passages arrive over HTTP as generated PDF page text;
  no PDF parser and no network provider are exercised.
- **No embedding provider.** The parity path is `text_fallback_no_embedding_model`;
  dense/vector retrieval is out of scope for this guard.
- **RSS is a checkpoint, not peak.** `WorkingSet64` at named checkpoints.
- **Human-labeled relevance: Not Run** (the frozen set is synthetic and
  deterministic). **Real-model answer quality: Not Run.** The guard measures
  lexical retrieval only.
- **Not in CI.** `test:perf` is an explicit, instrumented run and is not wired
  into the §8.2 gate; the gate remains at 17/17 diagnostics.

## Exit codes and files

| exit | meaning |
|---|---|
| 0 | all hard checks pass (warnings allowed; `--strict` requires none) |
| 1 | at least one hard check failed (quality, scope/sample, parity, or gross envelope) |
| 2 | the guard cannot run: bad flags, or the recorded baseline is missing/incomplete |

Files: `tests/eval/perf-guard.mjs` (guard), `package.json` (`test:perf`), this
document, and the evidence directory
`agent-handoff/verification/goal-baseline-20261214/perf-guard/`.
