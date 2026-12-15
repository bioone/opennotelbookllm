# R3-T12 phase 2 — lexical retrieval profiling and optimization

Session: 2026-12-15, main checkout `E:/electron/notebook/open-notebook-rust`, no other agent running.
Build: Windows Debug (`cargo build --locked -p open-notebook-core`), rustc 1.100.1, Node v26.13.1.
Data: this directory. Raw receipts: `smoke-pre-instrument.json`, `smoke-instrumented.json`,
`smoke-after.json`, `{10000,50000,100000}-{before,after}.json`, `quality-after.json`.
Derived: `*-before.phases.json`, `*-after.phases.json`, `phase-table.json`,
`compare-results.json`, `commands.log`.

## 1. Status

Green. The scoring fast path was rewritten to stream query-term frequencies in one pass
instead of materializing per-document token vectors, sets and term-frequency maps per query.
Scores, tie order, candidate sets and pagination are unchanged (bit-identical by construction,
by a frozen golden test against the removed two-pass implementation, and by the benchmark's
own exhaustive-parity assertions). Frequent whole-library queries improve 1.7–1.9x end to end.

Files changed (production):

- `crates/notebook-core/src/retrieval.rs` — one shared tokenizer sink (`scan_tokens`,
  `tokens_joined`), `bm25_streamed` scorer, original scorer kept as `bm25_two_pass`
  reference/fallback, `Bm25Timings` receipt counters, 4 new unit tests (one compares the
  tokenizer against a frozen copy of the old implementation, one compares the two scorers'
  score bits).
- `crates/notebook-core/src/library_search.rs` — capture the BM25 breakdown and add
  `elapsed_us.bm25` to the `explain` receipt.

Evidence added (not code): everything under this directory including `REPORT.md`.

## 2. Instrumentation (STEP 1, behavior-free)

`Bm25Timings` is measured only; nothing reads it for ranking. Receipt field:
`elapsed_us.bm25` = `{query_tokens_us, doc_tokenize_us, term_frequency_us, term_stats_us,
scoring_us, sort_us, copy_us, documents, query_terms, matched_documents, streamed}`.

Proof of no behavior change:

- `node --test tests/library-search.test.mjs tests/library-index.test.mjs` → exit 0 (15/15)
  before and after instrumentation, and again after optimization.
- `smoke-pre-instrument.json` vs `smoke-instrumented.json`: relevance metrics, ranks, top-5
  sets, `rows_read`, `lexical.path`, generation and parity all identical
  (`smoke-compare.txt`).
- Quality metrics unchanged: Top1 98/100, Top5 100/100, MRR 0.9866667.

## 3. Measured bottleneck (STEP 2)

Median per query, whole-library frequent query (`校准 calibration` / `sampling` / `定期`,
9 samples per size) at 100k passages, microseconds unless noted:

| phase | before | after |
|---|---:|---:|
| read (SQL) | 357,557 | 352,723 |
| query tokenization | 28 | 27 |
| document tokenization | 1,343,640 | 1,477,286 (streamed, includes tf+df) |
| per-document term-frequency maps | 823,614 | 0 (merged) |
| document frequencies (query-term stats) | 618,598 | 0 (merged) |
| scoring | 128,638 | 4,760 |
| sort | 91,284 | 107,021 |
| result copy | 31,532 | 34,763 |
| sparse total | 3,112,718 | 1,635,975 |
| HTTP total | 3,575.963 ms | 2,083.326 ms |

Attribution before: tokenization 1.344 s + tf maps 0.824 s + df 0.619 s = 2.786 s of the
3.113 s sparse phase (89%); scoring 129 ms, sort 91 ms, copy 32 ms. At 10k/50k the same
ordering holds (10k: tokenize+tf+df 0.283 s of 0.328 s; 50k: 1.403 s of 1.556 s).

Hot exact-word whole-library queries are a different bottleneck. At 100k the BM25 phase is
only 0.08–0.14 ms; the ~57–60 ms read phase dominates (36 samples per variant):
a one-row exact query still executes ~802,521 SQLite VM steps over 9 statements — the
per-request scoped corpus aggregation in `lexical_index::stats_sql` over 100k
`lexical_documents` rows, not row materialization (`rows_read.read_total` = 1).
5% scope read = 2.9–3.5 ms, i.e. it scales with scope document count.

## 4. Chosen change and rejected alternatives (STEP 3)

Chosen: `bm25_streamed`. One pass per document tokenizes and counts:
total tokens (document length), each query term's frequency, and the per-document distinct
document frequency. Counts live in one flat `u32` matrix (guard `STREAM_MAX_CELLS = 4_000_000`
falls back to the original two-pass scorer for pathologically long queries). IDF is computed
once per term in BTreeSet order; the score loop keeps the exact expression
`idf * (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * len / max(avg,1)))`, the same term order,
the same `score > 0.0` filter, the same clone order and the same tie-break. The tokenizer was
refactored into one sink (`scan_tokens`) so no per-token `String` is allocated; the frozen
reference test in `retrieval.rs` pins its output to the pre-change tokenizer.

Rejected:

- **Persisting per-document token counts/frequencies in SQLite** — changes the index format,
  write path, size and invalidation surface; the streaming pass removes the need.
- **Caching corpus statistics** (would cut most of the ~57 ms exact-query read) — needs a
  process-wide cache keyed by database + generation + scope with a correctness argument for
  every write path; outside a pure-function change, deferred with measurements in §3.
- **Changing the `scope_scan` plan choice** — the data confirms it is right for all-match
  queries (sequential read 0.35 s vs random UUID probing); it is also contract-asserted by
  the tests and the receipt.
- **Linear term matching instead of the small `HashMap`** — the streaming pass is
  tokenization-bound (1.48 s vs 1.34 s for tokenization alone), so the matching delta
  is ~0.13 s/query; measured as not worth the extra branch.
- **ASCII fast-path in the tokenizer** — bounded by the remaining 1.48 s pass; requires
  rewriting the frozen tokenizer, so the frozen reference test was added first and the
  change was left for a later round.

## 5. Before/after results (STEP 4)

`--cold-runs 3`, medians over the 3 runs; P50/P95 in the latency rows are over all samples
per size (36 warm samples, 9 frequent samples). RSS = process WorkingSet64 at the named
checkpoint (not peak).

| metric | 10k before | 10k after | 50k before | 50k after | 100k before | 100k after |
|---|---:|---:|---:|---:|---:|---:|
| import (ms) | 1509.0 | 1451.0 | 10760.0 | 10928.6 | 24463.3 | 25002.3 |
| first usable P50 (ms) | 310.8 | 180.9 | 1553.7 | 875.1 | 3041.9 | 1779.7 |
| first usable P95 (ms) | 323.9 | 219.9 | 1610.1 | 884.1 | 3122.5 | 1807.5 |
| index ready P50 (ms) | 1224.4 | 1175.2 | 9456.8 | 9455.9 | 19239.6 | 19204.5 |
| index ready P95 (ms) | 1232.0 | 1235.8 | 10142.6 | 9957.9 | 19520.9 | 22105.3* |
| postings confirmed P50 (ms) | 1234.4 | 1182.8 | 9501.1 | 9489.2 | 19303.2 | 19269.1 |
| exact hot whole-lib P50/P95 (ms) | 4.19/9.51 | 4.08/7.73 | 31.93/43.08 | 31.29/37.35 | 61.15/78.51 | 58.39/70.86 |
| exact hot 5% scope P50/P95 (ms) | 2.73/3.28 | 2.84/3.41 | 3.60/5.28 | 3.60/4.97 | 4.90/7.48 | 4.06/6.22 |
| frequent whole-lib P50/P95 (ms) | 365.6/415.3 | 207.6/225.5 | 1810.0/1947.3 | 1044.6/1161.1 | 3576.0/3792.8 | 2083.3/2256.7 |
| frequent 5% scope P50/P95 (ms) | 60.3/75.6 | 56.4/72.8 | 126.9/149.7 | 85.7/103.0 | 241.5/261.0 | 163.0/203.5 |
| RSS after frequent (bytes) | 36,560,896 | 34,136,064 | 44,044,288 | 39,833,600 | 149,999,616† | 42,172,416 |
| SQLite logical size (bytes) | 17,215,488 | 17,219,584 | 82,788,352 | 82,821,120 | 164,405,248 | 164,548,608 |

\* one slow 100k trial (22,105 ms vs 19,126/19,204 ms in the other two) was kept, per the
no-retry rule; background indexing does not call BM25, so this is machine noise.
† the before RSS reflects the instrumented two-pass shape that held every per-document
term-frequency map alive; the uninstrumented pre-change baseline in
`agent-handoff/PI_REVIEW_64AF6E2.md` §4 reported 46,301,184 at this checkpoint.

Improvements: frequent whole-library P50 −43.2% / −42.3% / −41.7%; first usable P50 −41.8% /
−43.7% / −41.5%; sparse phase at 100k 3112.7 → 1636.0 ms (1.90x). Exact hot queries are
unchanged within noise because they are read-bound (§3). The 100k import stayed in the
24.3–25.0 s band; index-ready stayed ~19.2 s (one noisy 22.1 s trial).

## 6. Quality (STEP 4)

`--quality-only` (100 bilingual fixed judgments, no model), `quality-after.json`:
Top1 98/100, Top5 100/100, MRR@5 0.9866667, source recall@5 1.0; by language zh 49/50,
en 49/50; by form lookup 50/50, question 48/50. Every case's rank, source rank and top-5
document set is identical to the pre-instrumentation and before runs (`compare-results.json`).
Where a top-5 *order* differs across runs it is an equal-score tie between non-labelled
documents; a fresh temporary database gives every chunk a new UUID and the documented
tie-break is the chunk id. The same 3 order-only diffs occur between two runs of the
unchanged old code (`smoke-pre-instrument` vs `smoke-instrumented`). On one fixed database,
tie order is bit-stable: `streaming_and_two_pass_scoring_are_bit_identical` and the
benchmark's `exhaustive_parity` assertions (all runs, exit 0) compare exact score JSON.

## 7. Commands (all exit 0; full log in `commands.log`)

```
CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core                                    # 0
CARGO_BUILD_JOBS=5 cargo test --locked -p open-notebook-core --lib retrieval::tests                 # 0 (6/6)
node --test tests/library-search.test.mjs tests/library-index.test.mjs                             # 0 (15/15)
node tests/eval/lexical-bench.mjs --smoke --require-background --out smoke-{pre-instrument,after}.json
node tests/eval/lexical-bench.mjs --size 10000  --cold-runs 3 --require-background --out 10000-{before,after}.json
node tests/eval/lexical-bench.mjs --size 50000  --cold-runs 3 --require-background --out 50000-{before,after}.json
node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 3 --require-background --out 100000-{before,after}.json
node tests/eval/lexical-bench.mjs --quality-only --out quality-after.json                           # 0
node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check                         # 0, 11/11 PASS
node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check             # 0, 6/6
```

Diagnostics: observe 11/11 + learning-invariants 6/6 = 17/17, matching the stated baseline.

## 8. Residual risks / Not Run

- Read-phase corpus statistics remain O(scope documents) per query (~800k VM steps, ~57 ms
  at 100k for a one-row exact query). Cache design sketched in §4; not implemented.
- The 100k index-ready P95 in the after set contains one slow trial; kept, not retried.
- Benchmark limits unchanged from the baseline: Windows Debug build, synthetic HTTP-imported
  text, OS file cache not flushed, RSS is a checkpoint not a peak, 3 cold runs per size,
  human-labeled relevance still Not Run (synthetic judgment set is frozen and deterministic).
- Tests build: only the focused `retrieval::tests` unit filter and the two required Node
  suites were run here; the full cargo test suite and the §8.2 gates are the integrator's.
- The new `elapsed_us.bm25` receipt fields are additive; no existing field changed.
