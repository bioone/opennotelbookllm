// Aggregate BM25 stage timings from a lexical-bench receipt.
// Usage: node phase-summary.mjs <receipt.json> [label]
import { readFile } from 'node:fs/promises'
const file = process.argv[2]
const label = process.argv[3] || file
const r = JSON.parse(await readFile(file, 'utf8'))
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1]
const sumRow = x => x.reduce((a, b) => a + b, 0)
const fields = ['query_tokens_us', 'doc_tokenize_us', 'term_frequency_us', 'term_stats_us',
  'scoring_us', 'sort_us', 'copy_us', 'documents', 'query_terms', 'matched_documents']
const pick = rows => Object.fromEntries(fields.map(f => [f, rows.map(row => row.elapsed_us?.bm25?.[f] ?? row[f] ?? 0)]))
function report(name, rows, elapsed) {
  const b = pick(rows)
  const lines = []
  for (const f of fields) lines.push(`${f}=${sumRow(b[f])}us_total med=${pct(b[f], 0.5)}`)
  return { name, n: rows.length, http_ms_med: pct(elapsed, 0.5),
    read_us_med: pct(rows.map(r => r.elapsed_us.read), 0.5),
    sparse_us_med: pct(rows.map(r => r.elapsed_us.sparse), 0.5),
    bm25_total_us_med: pct(b.doc_tokenize_us.map((v, i) => v + b.term_frequency_us[i] + b.term_stats_us[i] +
      b.scoring_us[i] + b.sort_us[i] + b.copy_us[i] + b.query_tokens_us[i]), 0.5),
    stages_us_total: Object.fromEntries(fields.map(f => [f, sumRow(b[f])])) }
}
const frequentGlobal = r.runs.flatMap(run => run.frequent.global.samples)
const frequentSelected = r.runs.flatMap(run => run.frequent.selected.samples)
const warmGlobal = r.runs.flatMap(run => run.warm.global.samples)
const warmSelected = r.runs.flatMap(run => run.warm.selected.samples)
const out = {
  file, label, import_ms: r.runs.map(x => x.import_ms),
  first_usable_ms: r.first_usable?.p50_ms, index_ready_ms: r.index_ready?.p50_ms,
  counts: r.runs[0].counts, rss: r.runs[0].rss_bytes,
  synthetic_relevance: r.synthetic_relevance?.overall,
  frequent_global: report('frequent_global', frequentGlobal, frequentGlobal.map(s => s.http_ms)),
  frequent_selected: report('frequent_selected', frequentSelected, frequentSelected.map(s => s.http_ms)),
  warm_global: report('warm_global', warmGlobal, warmGlobal.map(s => s.http_ms)),
  warm_selected: report('warm_selected', warmSelected, warmSelected.map(s => s.http_ms)),
}
console.log(JSON.stringify(out, null, 2))
