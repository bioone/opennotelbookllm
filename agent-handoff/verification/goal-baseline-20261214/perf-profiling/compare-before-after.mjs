// Build the before/after table and prove the ranking outcome did not change.
// Usage: node compare-before-after.mjs
import { readFile } from 'node:fs/promises'

const dir = new URL('.', import.meta.url)
const read = async name => JSON.parse(await readFile(new URL(name, dir), 'utf8'))
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1]
const med = xs => pct(xs, 0.5)
const shape = rel => JSON.stringify({
  overall: rel.overall, by_language: rel.by_language, by_form: rel.by_form,
  ranks: rel.samples.map(s => [s.rank, s.source_rank]),
  // Documents are freshly generated with random UUIDs per trial, so the order
  // inside an equal-score tie can differ across runs. Sets, ranks and metrics
  // are the cross-run comparison; exact tie order is proven on one database.
  top5_sets: rel.samples.map(s => s.top5.map(h => `${h.doc}#${h.page}`).sort()),
})
const orderOnlyDiffs = (a, b) => a.samples.reduce((n, x, i) => {
  const X = x.top5.map(h => `${h.doc}#${h.page}`), Y = b.samples[i].top5.map(h => `${h.doc}#${h.page}`)
  return n + (X.join() !== Y.join() && [...X].sort().join() === [...Y].sort().join() ? 1 : 0)
}, 0)
const result = { quality: {}, sizes: {} }
for (const size of [10000, 50000, 100000]) {
  const before = await read(`${size}-before.json`)
  const after = await read(`${size}-after.json`)
  const wb = before.runs.flatMap(r => r.warm.global.samples.map(s => s.http_ms))
  const wa = after.runs.flatMap(r => r.warm.global.samples.map(s => s.http_ms))
  const sb = before.runs.flatMap(r => r.warm.selected.samples.map(s => s.http_ms))
  const sa = after.runs.flatMap(r => r.warm.selected.samples.map(s => s.http_ms))
  const fb = before.runs.flatMap(r => r.frequent.global.samples.map(s => s.http_ms))
  const fa = after.runs.flatMap(r => r.frequent.global.samples.map(s => s.http_ms))
  const gb = before.runs.flatMap(r => r.frequent.selected.samples.map(s => s.http_ms))
  const ga = after.runs.flatMap(r => r.frequent.selected.samples.map(s => s.http_ms))
  const row = {
    import_ms: [med(before.runs.map(r => r.import_ms)), med(after.runs.map(r => r.import_ms))],
    first_usable_p50: [before.first_usable.p50_ms, after.first_usable.p50_ms],
    first_usable_p95: [before.first_usable.p95_ms, after.first_usable.p95_ms],
    index_ready_p50: [before.index_ready.p50_ms, after.index_ready.p50_ms],
    index_ready_p95: [before.index_ready.p95_ms, after.index_ready.p95_ms],
    postings_p50: [before.postings_confirmed.p50_ms, after.postings_confirmed.p50_ms],
    warm_global_p50_p95: [[med(wb), pct(wb, 0.95)], [med(wa), pct(wa, 0.95)]],
    warm_selected_p50_p95: [[med(sb), pct(sb, 0.95)], [med(sa), pct(sa, 0.95)]],
    frequent_global_p50_p95: [[med(fb), pct(fb, 0.95)], [med(fa), pct(fa, 0.95)]],
    frequent_selected_p50_p95: [[med(gb), pct(gb, 0.95)], [med(ga), pct(ga, 0.95)]],
    rss_bytes: [before.runs[0].rss_bytes, after.runs[0].rss_bytes],
    counts_before: before.runs[0].counts, counts_after: after.runs[0].counts,
  }
  row.input_sha256_identical = before.runs.every((r, i) => r.input_sha256 === after.runs[i].input_sha256)
  row.rows_read_identical = JSON.stringify(before.runs.map(r => [r.cold.rows_read, r.frequent.global.samples.map(s => s.rows_read), r.frequent.selected.samples.map(s => s.rows_read)])) ===
    JSON.stringify(after.runs.map(r => [r.cold.rows_read, r.frequent.global.samples.map(s => s.rows_read), r.frequent.selected.samples.map(s => s.rows_read)]))
  row.lexical_paths_identical = JSON.stringify(before.runs.map(r => [r.cold.lexical, r.frequent.global.samples.map(s => s.lexical), r.frequent.selected.samples.map(s => s.lexical)])) ===
    JSON.stringify(after.runs.map(r => [r.cold.lexical, r.frequent.global.samples.map(s => s.lexical), r.frequent.selected.samples.map(s => s.lexical)]))
  row.trial_parity_identical = JSON.stringify(before.runs.map(r => r.parity)) === JSON.stringify(after.runs.map(r => r.parity))
  row.relevance_identical = shape(before.synthetic_relevance) === shape(after.synthetic_relevance)
  result.sizes[size] = row
}
const pre = await read('smoke-pre-instrument.json')
const ins = await read('smoke-instrumented.json')
const post = await read('smoke-after.json')
const quality = await read('quality-after.json')
result.quality = {
  smoke_pre_top1_top5: [pre.synthetic_relevance.overall.top1, pre.synthetic_relevance.overall.top5],
  smoke_instrumented: shape(pre.synthetic_relevance) === shape(ins.synthetic_relevance),
  smoke_after: shape(pre.synthetic_relevance) === shape(post.synthetic_relevance),
  quality_only_identical: shape(pre.synthetic_relevance) === shape(quality.synthetic_relevance),
  tie_order_only_diffs_fresh_db: {
    pre_vs_instrumented_same_code: orderOnlyDiffs(pre.synthetic_relevance, ins.synthetic_relevance),
    pre_vs_after: orderOnlyDiffs(pre.synthetic_relevance, post.synthetic_relevance),
    instrumented_vs_after: orderOnlyDiffs(ins.synthetic_relevance, post.synthetic_relevance),
  },
  quality_only_overall: quality.synthetic_relevance.overall,
  quality_only_by_language: quality.synthetic_relevance.by_language,
  quality_only_by_form: quality.synthetic_relevance.by_form,
  cases: quality.synthetic_relevance.exhaustive_parity_cases,
}
console.log(JSON.stringify(result, null, 2))
