# Background-index benchmark comparison (final binary)

Baseline: perf-profiling/REPORT.md §5, the *after* column (100k = median of 3 cold runs; smoke = 1 run).
This work: smoke-after.json and 100k-after.json were produced with the exact final binary
(sha256 359e39a7c6a300f57a14bc9008bcc0f8434c3b00a572256ca81db775c3cc1390); 100k-repeat.json is a same-binary repeat. Flags unchanged:
--smoke / --size 100000 --cold-runs 1 --require-background. No benchmark check was redefined.

| metric | baseline after | final run | repeat run |
|---|---:|---:|---:|
| smoke first usable P50 (ms) | 25.889 | 24.044 | — |
| smoke index ready P50 (ms) | 116.766 | 66.965 | — |
| 100k first usable (ms) | 1779.7 | 1750.1 | 1816.3 |
| 100k index ready (ms) | 19204.5 (P95 22105.3) | 19408.0 | 19626.0 |
| 100k import (ms) | 24377.1 | 24273.5 | 24721.0 |
| 100k warm global P50 (ms) | 58.4 (P95 70.9) | 58.0 | 56.2 |
| 100k warm selected P50 (ms) | 4.1 (P95 6.2) | 4.7 | 4.3 |
| 100k frequent global P50 (ms) | 2083.3 (P95 2256.7) | 2238.1 | 2154.0 |
| 100k frequent selected P50 (ms) | 163.0 (P95 203.5) | 156.8 | 183.4 |

Quality (both final files): Top1 98/100, Top5 100/100, MRR@5 0.9866667, source recall@5 1.0 — identical to baseline.

Verdict: no regression beyond noise. First usable 1750.1/1816.3 vs 1779.7 baseline P50;
index ready 19408.0/19626.0 vs baseline 19204.5 P50 / 22105.3 P95 (the baseline itself kept
one slow 22.1 s trial). Frequent queries stay inside the baseline P50–P95 band;
REPORT.md §5 already records that metric as machine-noise sensitive.

Superseded passes are kept under superseded/: *-pre-format (before a formatting-only rustfmt pass),
*-firstpass-pre-columns (before maintenance state moved onto the lexical_meta row), *-pre-readable
(before the readable probe dropped a full-content scan), 100k-extra.
