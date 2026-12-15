#!/usr/bin/env python3
"""R3-T12/T31 experiment summary: tier table, recorded-baseline comparison,
and the cold-query cost breakdown. Read-only; prints to stdout.

Usage: python agent-handoff/verification/pi-round-20261215/perf/summarize.py <bench.json> [...]
"""
import json
import statistics
import sys

# Recorded machine baseline: agent-handoff/verification/goal-baseline-20261214/
# perf-background/BENCHMARK-COMPARISON.md (100k, same machine class).
BASE = {
    "import_ms_p50": 24377.1,
    "first_usable_ms_p50": 1779.7,
    "index_ready_ms_p50": 19204.5,
    "warm_global_p50_ms": 58.4,
    "warm_selected_p50_ms": 4.1,
    "frequent_global_p50_ms": 2083.3,
    "frequent_selected_p50_ms": 163.0,
}


def pct(values, p):
    values = sorted(values)
    if not values:
        return None
    k = min(len(values) - 1, int(round((p / 100) * (len(values) - 1))))
    return values[k]


def main(paths):
    for path in paths:
        d = json.load(open(path, encoding="utf-8"))
        runs = d.get("runs", [])
        size = d.get("dataset", {}).get("passages") if d.get("dataset") else "quality"
        print(f"\n=== {size} · {path}")
        print(f"status={d.get('status')} exit={d.get('exit_code')} core={str(d.get('core_sha256'))[:12]}")
        if runs:
            for name, key in [
                ("import_ms", lambda r: r["import_ms"]),
                ("first_usable_ms", lambda r: r["readiness"]["first_usable_ms"]),
                ("index_ready_ms", lambda r: r["readiness"]["first_empty_ms"]),
                ("warm_global_p50_ms", lambda r: r["warm"]["global"]["p50_ms"]),
                ("warm_selected_p50_ms", lambda r: r["warm"]["selected"]["p50_ms"]),
                ("frequent_global_p50_ms", lambda r: r["frequent"]["global"]["p50_ms"]),
                ("frequent_selected_p50_ms", lambda r: r["frequent"]["selected"]["p50_ms"]),
            ]:
                vals = [key(r) for r in runs]
                base = BASE.get(name)
                note = f"  recorded={base}" if base else ""
                ratio = f"  x{statistics.median(vals) / base:.2f}" if base else ""
                print(f"  {name:26s} runs={[round(v, 1) for v in vals]} p50={round(statistics.median(vals), 1)}{note}{ratio}")
            slow = max(runs, key=lambda r: r["import_ms"])
            print(f"  slow-import run: {round(slow['import_ms'], 1)} ms (kept), "
                  f"first_usable={round(slow['readiness']['first_usable_ms'], 1)} "
                  f"index_ready={round(slow['readiness']['first_empty_ms'], 1)}")
            cold0 = runs[0]["cold"]["elapsed_us"]
            bm = cold0.get("bm25", {})
            print(f"  cold breakdown us (run0): read={cold0.get('read')} sparse={cold0.get('sparse')} "
                  f"total={cold0.get('total')} doc_tokenize={bm.get('doc_tokenize_us')} "
                  f"query_tokens={bm.get('query_tokens_us')} scoring={bm.get('scoring_us')} streamed={bm.get('streamed')}")
            print(f"  counters: {json.dumps(runs[0]['counts'])}")
        rel = d.get("synthetic_relevance", {})
        if rel.get("overall"):
            o = rel["overall"]
            print(f"  quality overall: top1={o['top1']}/{o['count']} top5={o['top5']}/{o['count']} mrr@5={o['mrr_at_5']:.4f}")
    print()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    main(sys.argv[1:])
