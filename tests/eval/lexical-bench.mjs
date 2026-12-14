// R3-T12. Isolated workspaces; one scale per invocation.
// ON_CORE_BIN=... node tests/eval/lexical-bench.mjs --size 10000 --cold-runs 1 --out test-output/lexical.json
// --smoke uses 1000 passages. --quality-only does no scale work.
// --require-background fails if a first request synchronously indexes >512 rows.
import assert from 'node:assert/strict'
import { mkdir, open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { binary, root } from '../fixtures.mjs'
import { digest, proposal, summary } from './lexical/metrics.mjs'
import { measureRelevance } from './lexical/relevance.mjs'
import { trial } from './lexical/trial.mjs'
import { sources, narrow } from './lexical/workload.mjs'

const { values } = parseArgs({ options: {
  size: { type: 'string' },
  'cold-runs': { type: 'string', default: '1' },
  out: { type: 'string' },
  smoke: { type: 'boolean' },
  'quality-only': { type: 'boolean' },
  'require-background': { type: 'boolean' },
} })
const qualityOnly = values['quality-only']
assert.ok([values.smoke, qualityOnly, values.size !== undefined].filter(Boolean).length <= 1,
  'Choose at most one of --smoke, --quality-only or --size')
const size = values.smoke ? 1000 : Number(values.size ?? 10000)
const repeats = Number(values['cold-runs'])
assert.ok(values.smoke || [10000, 50000, 100000].includes(size), '--size must be 10000, 50000 or 100000')
assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10, '--cold-runs must be 1–10')
assert.ok(!qualityOnly || (!values['require-background'] && repeats === 1), 'Quality-only does not run cold trials')
const output = path.resolve(values.out || path.join(root, 'test-output', `lexical-${qualityOnly ? 'quality' : size}-${Date.now()}.json`))
const modules = ['metrics.mjs', 'readiness.mjs', 'relevance.mjs', 'workload.mjs', 'trial.mjs', 'judgments.json']
const receipt = {
  task: 'R3-T12', evaluation: 'R3-E12', started_at: new Date().toISOString(),
  command: { cwd: process.cwd(), argv: process.argv, ON_CORE_BIN: process.env.ON_CORE_BIN || null },
  core_sha256: await digest(binary), source_sha256: await digest(new URL(import.meta.url)),
  module_sha256: Object.fromEntries(await Promise.all(modules.map(async name => [name, await digest(new URL('./lexical/' + name, import.meta.url))]))),
  environment: { platform: process.platform, arch: process.arch, os: os.release(),
    cpu: os.cpus()[0]?.model, logical_cores: os.cpus().length, memory_bytes: os.totalmem(), node: process.version },
  dataset: qualityOnly ? null : { sources, pages_per_source: size / sources, passages: size, selected_sources: narrow,
    kind: 'synthetic PDF page text supplied over HTTP; no PDF parser or network provider' },
  method: {
    cold: 'First exact global request after the last import, from a fresh workspace. May use exhaustive BM25 during background indexing. OS file cache is not flushed.',
    readiness: 'Times from last import acknowledgement. First usable is the validated query response. Last pending and first empty bound completion by SQL observation. Postings confirmed includes the follow-up query after both first response and drain.',
    warm: '12 distinct exact markers per scope, first global marker also confirms postings. Timings are end-to-end HTTP milliseconds, nearest-rank percentiles.',
    frequent: 'Three high-frequency terms per scope, paginated. Every indexed result page is checked against exhaustive BM25 without an embedding provider.',
    counters: 'rows_read.maintenance counts foreground only. Derived SQL readiness counters use a single-writer insert-only workload. SQLite logical size includes the whole database.',
    rss: 'Core process resident bytes at named checkpoints, not peak RSS. Null means unavailable.',
    target: '250 ms P95 is a proposal only. Samples and exceedances are reported per workload. Passing marker checks does not certify latency or relevance.',
  },
  human_labeled_queries: { status: 'Not Run', required: 100, evaluated: 0 },
  runs: [],
}
await mkdir(path.dirname(output), { recursive: true })
const file = await open(output, 'wx')
try {
  if (!qualityOnly) {
    for (let i = 0; i < repeats; i++) receipt.runs.push(await trial(size, values['require-background']))
    receipt.cold_http = summary(receipt.runs.map(r => r.cold))
    const times = field => summary(receipt.runs.map(r => ({ http_ms: r.readiness[field] })))
    receipt.first_usable = times('first_usable_ms')
    receipt.index_ready = times('first_empty_ms')
    receipt.postings_confirmed = times('postings_confirmed_ms')
    receipt.proposed_first_usable_latency = proposal(receipt.first_usable)
  }
  receipt.synthetic_relevance = await measureRelevance()
  receipt.status = qualityOnly ? 'relevance_scored' : 'marker_checks_passed'
  receipt.exit_code = 0
} catch (error) {
  receipt.status = 'failed'
  receipt.error = error.message
  receipt.exit_code = process.exitCode = 1
} finally {
  receipt.finished_at = new Date().toISOString()
  try { await file.writeFile(JSON.stringify(receipt, null, 2) + '\n') } finally { await file.close() }
}
console.log(JSON.stringify({ output, status: receipt.status, cold: receipt.cold_http, error: receipt.error,
  first_usable: receipt.first_usable, index_ready: receipt.index_ready, postings_confirmed: receipt.postings_confirmed,
  synthetic_relevance: receipt.synthetic_relevance?.overall,
  warm_global: receipt.runs.map(r => summary(r.warm.global.samples)), warm_selected: receipt.runs.map(r => summary(r.warm.selected.samples)),
  frequent_global: receipt.runs.map(r => summary(r.frequent.global.samples)), frequent_selected: receipt.runs.map(r => summary(r.frequent.selected.samples)) }))
