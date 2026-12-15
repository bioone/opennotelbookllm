# R3-T12/T31 retrieval candidate — receipt (2026-12-15)

Working dir `E:\electron\notebook\open-notebook-rust`. Debug build. Every process was
run serially by this session; no other cargo/node/electron job was active at start
(`tasklist` had no `open-notebook-core.exe` / `electron.exe`). `open-notebook-rust`
is not a git checkout, so there is no commit identity.

## Binaries

| role | path | bytes | sha256 |
|---|---|---:|---|
| ORIGINAL (A/B reference) | `test-output/pi/perf-r3-original/core-original.exe` | 68,918,784 | `cccccd14bbe35997d66dbc71751618fbb92d7ad8e53c9a30f84176a701d701d8` |
| CANDIDATE (delivered change) | `test-output/pi/perf-r3-candidate/core-candidate.exe` | 69,009,920 | `625c3123d0787b946d858287c5bb1b669761cd62a758696f4d42396669b02e57` |

The ORIGINAL is the fresh `target/debug/open-notebook-core.exe` built at Step 0 before
any edit; it also equals the pre-existing committed working-tree binary, so the A/B
baseline is the implementation the review measured.

## Environment

| item | value |
|---|---|
| CPU | Intel Core Ultra X7 358H, 16 logical cores |
| memory | 31.5 GB |
| OS | Windows 11 Pro 10.0.26300, win32 x64 |
| power | AC (`BatteryStatus=2`), Balanced plan `381b4222-f694-41f0-9685-ff5bb260df2e` |
| build mode | debug (`cargo build --locked -p open-notebook-core`; `[profile.release]` untouched) |
| load at start | 17% |
| **not quiet** | background corporate/Defender processes were active throughout (`MsMpEng.exe`, `SearchIndexer.exe`, `chrome`, `msedgewebview2`, `DingTalk`, `CorpLink`, `WeCom`/`Weixin`). These were **not** killed. They cause a ~2x swing between a "fast" and a "slow" machine state that dominates per-run ratios (see below). This is the main residual uncertainty. |

The raw workspaces are the bench's own `mkdtemp` dirs; nothing under `E:\electron\notebook`
(reference projects) was modified.

## Step 0 — save the original

```
env -u CARGO_TARGET_DIR cargo build --locked -p open-notebook-core      # exit 0, "Finished" (fresh)
cp target/debug/open-notebook-core.exe test-output/pi/perf-r3-original/core-original.exe
```
sha256 `cccccd14…01d8`.

## Step 1 — replay the old guard unchanged

```
node tests/eval/perf-guard.mjs --replay agent-handoff/verification/pi-round-20261215/perf/lexical-three-100000.json
```
exit **1** — `114 pass, 13 warn, 11 fail, 1 info` (identical to the number in the round
NOTES). Nothing loosened. Log: `logs/step1-old-guard-replay.log`.
Fails: import ×2.10, first_usable ×2.06, warm_global P50/P95 ×2.37/2.21, frequent_global
P50 ×2.05, frequent_selected P50 ×2.07, plus the duplicated `baseline.doc.*` comparisons.

## Step 2 — candidate change (retrieval hot path only)

The persistent lexical cache already stored one row per `(term, batch)` with a JSON array
of document numbers; it did not store term frequencies, so a query had to re-tokenize every
candidate body to compute BM25 `tf`. The candidate persists `tf` and scores from the index.

Files changed (all under `crates/notebook-core/src/`):

- `retrieval/lexical_index/postings.rs` — `Postings` is now `term -> [(doc, tf)]`;
  `Document`'s flat token vector is counted per term and written as two parallel JSON
  arrays (`docs`, `freqs`).
- `retrieval/lexical_index/schema.rs` — `lexical_terms` gains a `freqs TEXT NOT NULL`
  column; `available()` also requires that column. The cache `format` number is
  **not** bumped: it tracks the tokenization/passage contract (per its own comment),
  which is unchanged, and a cache written before `freqs` existed is rejected by the
  column check and rebuilt. No `format` value in any test changed.
- `retrieval.rs` — extracted the scoring/sort/copy tail of `bm25_streamed` into one
  `score_matrix`; added `Precomputed` + `bm25_precomputed`, which feed the same
  `score_matrix`. `bm25_with_corpus_stats` and the two-pass reference are untouched.
- `library_search/lexical.rs` — `LexicalRead` carries `Option<Precomputed>`; a new
  `indexed_frequencies`/`in_scope_owners` reads the postings blob and the matched
  documents' `(record_id, tokens)` by primary key; receipt adds
  `"scored_from_index": bool`.
- `library_search.rs` — the text/fallback branch calls `bm25_precomputed` when a matrix
  is present, otherwise the existing scorer unchanged. Hybrid/vector paths untouched.

Gate for using the index: `broad` (≥80% of in-scope docs match, ≥512 docs) **and** no
notebook selection **and** no loaded note/insight rows. Rationale: postings are stored
corpus-wide per term, so index scoring only beats tokenizing when the candidate set is
itself the whole library. Narrow scopes and rare markers keep the exhaustive scorer, so
their latency is unchanged. Notes/insights index one row per record, not per passage, so
they always keep the exhaustive scorer.

Identity: `Precomputed::build` fills the same `lengths`/`frequency`/`document_frequency`
matrices `bm25_streamed` builds from `tokens_joined`, and both go through `score_matrix`.
The index row for a source chunk is that chunk's own `tokens("{title} {body}")` — the same
tokenizer (`tokens_are_frozen_against_the_original_tokenizer`). A unit test
(`precomputed_scoring_matches_the_streamed_scorer`) pins the two to bit-identical
`(id, score)`.

Build + copy:
```
env -u CARGO_TARGET_DIR cargo build --locked -p open-notebook-core   # exit 0
cp target/debug/open-notebook-core.exe test-output/pi/perf-r3-candidate/core-candidate.exe
```
sha256 `625c3123…2e57`. The three pre-existing warnings are unchanged.

## Step 3 — alternating benchmark

Command shape (one scale per invocation; `ON_CORE_BIN` selects the binary):
```
ON_CORE_BIN=<binary> node tests/eval/lexical-bench.mjs --size <n> --cold-runs 1 \
  --require-background --out test-output/pi/perf-r3/<scale>-<original|candidate>-<round>.json
```
10k/50k were run O then C; 100k was run three times alternating **O C O C O C**. Every
round is kept, including slow ones (`receipts/`, plus superseded intermediate candidate
builds in `receipts/` — those had a bug where the global-scope lookup bound a parameter
the query did not have, so they silently fell back to `scan`; their guard logs are in
`logs/` and they are **not** part of the delivered A/B).

### All 100k rounds (P50 unless noted)

| round | import ms | first usable ms | index ready ms | warm global ms | warm sel ms | **frequent global ms** | frequent sel ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| O r1 | 51,263 | 3,562 | 36,466 | 138.3 | 7.3 | 1,981 | 330.5 |
| C r1 | 24,720 | 1,731 | 34,718 | 137.5 | 9.9 | 2,902 | 357.9 |
| O r2 | 50,781 | 3,475 | 36,746 | 135.2 | 9.6 | 4,532 | 358.2 |
| C r2 | 37,840 | 3,359 | 24,674 | 55.3 | 4.1 | 1,215 | 158.0 |
| O r3 | 24,788 | 1,801 | 19,585 | 54.6 | 4.0 | 1,990 | 157.4 |
| C r3 | 24,998 | 1,746 | 22,328 | 62.6 | 4.9 | 1,256 | 173.5 |

### 10k / 50k rounds

| scale | round | import ms | first usable ms | index ready ms | warm global ms | frequent global ms | frequent sel ms |
|---|---|---:|---:|---:|---:|---:|---:|
| 10k | O r1 | 2,881 | 339 | 2,301 | 9.0 | 417 | 126 |
| 10k | O r2 | 3,036 | 335 | 2,371 | 9.0 | 421 | 125 |
| 10k | O final | 1,672 | 192 | 1,244 | 4.2 | 195 | 54 |
| 10k | C final | 1,573 | 183 | 1,488 | 4.1 | **109** | 61 |
| 50k | O r1 | 21,804 | 1,694 | 17,475 | 70 | 2,158 | 185 |
| 50k | O r2 | 21,436 | 1,797 | 17,684 | 70 | 2,146 | 166 |
| 50k | O final | 11,234 | 902 | 9,799 | 30 | 1,064 | 92 |
| 50k | C r5 | 21,464 | 1,774 | 19,942 | 72 | 1,384 | 182 |
| 50k | C final | 21,630 | 1,767 | 20,225 | 68 | 1,400 | 165 |

### Medians and state-matched comparison

There are two machine states, visible in the original's own numbers: **slow** (100k import
≈51 s, first ≈3.5 s, ready ≈36 s, warm ≈135 ms) and **fast** (import ≈25 s, first ≈1.8 s,
ready ≈19.6 s, warm ≈55 ms). Medians alone conflate them, so the defensible comparison is
within a matched state:

| comparison | original | candidate | ratio |
|---|---:|---:|---:|
| 100k frequent_global, fast state (O r3 vs C r3) | 1,990 ms | 1,256 ms | **0.63×** |
| 100k frequent_global, slow state (O r1/r2 median vs C r1) | 3,256 ms | 2,902 ms | 0.89× (noisy; O spread 1,981–4,532) |
| 50k frequent_global, slow state (O r1/r2 median vs C r5/final median) | 2,152 ms | 1,392 ms | **0.65×** |
| 10k frequent_global, fast state (O final vs C final) | 195 ms | 109 ms | **0.56×** |
| 100k index ready, fast state (O r3 vs C r3) | 19,585 ms | 22,328 ms | 1.14× (**regression**) |
| 100k warm_global, fast state (O r3 vs C r3) | 54.6 ms | 62.6 ms | 1.15× (8 ms, ~noise) |
| 100k import, fast state (O r3 vs C r3) | 24,788 ms | 24,998 ms | 1.01× (unchanged) |
| 100k first usable, fast state (O r3 vs C r3) | 1,801 ms | 1,746 ms | 0.97× (unchanged) |

**Read:** the change cuts whole-library frequent-word latency ~1.5–1.8× when the two
binaries are compared in the same state, and leaves rare-marker/warm, import and
first-usable unchanged. It costs ~14% on index-ready (writing `freqs` roughly doubles the
postings payload). The 50k `O final vs C final` pairing in the raw rounds looks like a
candidate regression only because the candidate ran in the slow state — a state artifact.

Mechanism (100k, from `elapsed_us`): original `sparse` 1,530–3,440 ms dominated by
`doc_tokenize_us`; candidate `sparse` 120–340 ms (`doc_tokenize_us = 0`) but `read`
rises to 755–2,722 ms because the index read replaces tokenization with a comparable
cost. Net win is real but modest.

## Step 4 — import / tokenization stages

Source count cannot be varied by `lexical-bench.mjs` (it fixes 100 sources). A
verification-only script `import-stages/import-stages.mjs` (same fixture and payload
generator) was used. Raw JSON in `import-stages/`. All runs used the ORIGINAL binary.

| sources × pages | passages | import ms | per-source p50 ms | index ready ms | cold query doc_tokenize_us | rows read |
|---|---:|---:|---:|---:|---:|---:|
| 10 × 1000 | 10,000 | 2,940 | 289 | 1,886 | 266,812 | 10,000 |
| 50 × 1000 | 50,000 | 21,387 | 452 | 15,111 | 1,466,960 | 50,000 |
| 100 × 1000 | 100,000 | 50,924 | 544 | 36,300 | 2,928,733 | 100,000 |
| 50 × 2000 | 100,000 | 43,597 | 895 | 27,786 | 1,773,052 | 100,000 |
| 10 × 10000 | 100,000 | 37,064 | 3,814 | 23,339 | 3,557,778 | 100,000 |

Findings:

- Fixed per-source length (1000 pages): 10 sources→2.9 s, 50→21.4 s, 100→50.9 s. Import
  is **superlinear** in total size (10× passages → ~17× time) and per-source cost also
  rises (289→452→544 ms), so the write path is not constant-per-source.
- Fixed total 100k passages: fewer, larger sources import faster (100×1k = 50.9 s vs
  10×10k = 37.1 s) — per-request overhead/serialisation dominates the difference. Index
  build is also faster with fewer owners (36.3 s → 23.3 s).
- Cold query: path `scan`/`background_build`, foreground maintenance 0, reads all rows,
  and `doc_tokenize_us` is 83–96% of the sparse time (100k: 2.93 s of 3.06 s). This
  reproduces the round-NOTES finding. The candidate does **not** touch the cold path
  (background build still forces `scan`).

**Not observable:** `HTTP accept/parse`, `chunking/slicing`, `SQLite write`, `commit`,
`refresh` are one synchronous `POST /api/sources`; the product exposes no per-stage
import timings and no import job for this endpoint, so those are Not Run rather than
estimated.

## Quality / guard / functional (reported separately)

**Retrieval quality (bench marker + relevance suite).** Every bench round reports
`status: "marker_checks_passed"` with `synthetic_relevance: top1 98 / top5 100 /
MRR 0.9867`, on both binaries at all scales, and each frequent sample is checked against
the exhaustive oracle (`exhaustiveParity`) inside the bench. No quality change.

**Threshold report (`perf-guard.mjs --replay <receipt>`), exit codes** (logs in `logs/`):

| receipt | exit | summary |
|---|---:|---|
| 10000-original-final | 0 | 90 pass, 0 warn, 0 fail |
| 10000-candidate-final | 0 | 90 pass, 0 warn, 0 fail |
| 50000-original-final | 0 | 88 pass, 2 warn, 0 fail |
| 50000-candidate-final | 1 | 77 pass, 9 warn, 4 fail |
| 100000-original-1 | 1 | 80 pass, 9 warn, 9 fail |
| 100000-candidate-1 | 1 | 83 pass, 10 warn, 5 fail |
| 100000-original-2 | 1 | 75 pass, 13 warn, 10 fail |
| 100000-candidate-2 | 0 | 91 pass, 7 warn, 0 fail |
| 100000-original-3 | 0 | 97 pass, 1 warn, 0 fail |
| 100000-candidate-3 | 0 | 97 pass, 1 warn, 0 fail |

Pass/fail follows machine state, not the binary: in the fast-state 100k round both pass;
in slow-state rounds both fail. In the fast-state round the candidate's
`frequent_global_p50` is `0.60×` recorded while `index_ready_p50` is `1.16×`; both are
inside the envelope, so both exit 0. In the slow state both fail on the same drift
metrics. No threshold was loosened.

**Functional gate.**

- `env -u CARGO_TARGET_DIR cargo test --locked -p open-notebook-core --lib retrieval`
  → exit 0, **7 passed / 0 failed** (includes the new
  `precomputed_scoring_matches_the_streamed_scorer`, the streaming-vs-two-pass identity and
  the frozen-tokenizer tests).
- `env -u ELECTRON_RUN_AS_NODE node --test tests/library-search.test.mjs tests/library-index.test.mjs`
  → exit 0, **20 passed / 0 failed**, including "lexical BM25 matches the exhaustive
  scorer across tokenization, scopes, pages and rebuild failure" and "persisted lexical
  candidates read only matching bodies in scope and repair stale postings".
- No test file was edited. The `lexical_meta.format` value stays `2`.

## Conclusion / recommendation

The candidate is **correct** (byte-identical rankings, all gates green) and delivers a
consistent **~1.5–1.8× reduction of the whole-library frequent-word P50**, which is the
metric the review flagged, at the cost of **~14% slower lexical index build** (twice the
postings payload). It does not touch the cold/first-usable path, which is background-build
bound and dominated by the same re-tokenization. Recommendation: adopt on its own merits
as a partial step; a real fix for the frequent path also has to stop `Candidates::load`
reading all 100k bodies (only tokenization was removed here) and for the cold path it has
to remove the per-document re-tokenization during background build.

## Residual gaps / Not Run

- **Machine not quiet.** Corporate/Defender background processes cause a ~2x fast/slow
  swing; the A/B ratios are only trustworthy within a matched state. A quiet-machine
  re-run is needed to firm the index-ready regression and the slow-state frequent ratio.
- Per-stage import timings (accept, parse, chunk, SQLite write, enqueue, commit, refresh)
  are not exposed by `POST /api/sources`: **Not Run**.
- The candidate still reads every candidate body for the page; only re-tokenization was
  removed. Whole-body hydration for frequent queries remains as future work.
- Notes/insights do not use the index path (their postings are per record, not per
  passage); their frequent-word cost is unchanged.
- Real PDF extraction/OCR, remote embeddings, manual query labels, Linux/macOS: Not Run.
- `agent-handoff/STATE.json`, `agent-handoff/WORKLOG.md` and the PI_* handoff docs were not
  touched.
