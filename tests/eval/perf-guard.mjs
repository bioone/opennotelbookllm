// R3-T12 phase 2 performance / recall guard. Explicit run: `npm run test:perf`.
//
// Default mode runs the existing harness once at smoke scale
// (`tests/eval/lexical-bench.mjs --smoke --require-background`), then verifies:
//   1. the frozen 100-case bilingual judge set still scores at its recorded floor
//      (Top1 >= 98/100, Top5 = 100/100, MRR@5 >= 0.98, source recall = 1.0, per
//      language and per query form), recomputed from the raw sample rows;
//   2. the declared scale and samples were used and were not silently reduced
//      (100 judgments / 25 records / 50 passages / 100 exhaustive-parity cases,
//      12 exact-marker probes per scope, 3 frequent-term samples per scope,
//      --require-background honoured, out-of-scope probe = 0 hits);
//   3. the fresh timings sit inside the recorded envelope
//      (perf-profiling/compare-results.json and perf-background receipts, with
//      the BENCHMARK-COMPARISON.md final-run numbers as a second documented
//      baseline band).
//
// Exit codes: 0 = all hard checks pass (warnings allowed), 1 = at least one hard
// check failed, 2 = the guard cannot run (bad flags / unusable baseline).
// `--strict` also fails on warnings. `--replay <receipt.json>` evaluates an
// existing harness receipt instead of running the benchmark. `--judgments <path>`
// is a negative-test injection used only to prove the guard fails: it makes the
// child read a temp copy of judgments.json without touching the real file.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const BENCH = path.join(here, 'lexical-bench.mjs')
const DEFAULT_BASELINE_DIR = path.join(root, 'agent-handoff', 'verification', 'goal-baseline-20261214')
const SIZES = [10000, 50000, 100000]

function die(message) {
  console.error(`perf-guard: ${message}`)
  process.exit(2)
}

const { values } = parseArgs({ options: {
  smoke: { type: 'boolean', default: false },
  'quality-only': { type: 'boolean', default: false },
  size: { type: 'string' },
  'cold-runs': { type: 'string' },
  out: { type: 'string' },
  receipt: { type: 'string' },
  'bench-log': { type: 'string' },
  replay: { type: 'string' },
  judgments: { type: 'string' },
  baseline: { type: 'string' },
  strict: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} })

if (values.help) {
  console.log(`perf-guard: recall + scope + envelope regression guard (R3-T12)

  npm run test:perf                     smoke run (default; markers + quality + envelope)
  node tests/eval/perf-guard.mjs --quality-only
  node tests/eval/perf-guard.mjs --size 10000 [--cold-runs 1..10]
  node tests/eval/perf-guard.mjs --replay <receipt.json>
  flags: --out <report.json> --receipt <bench.json> --bench-log <log.txt>
         --baseline <dir> --strict --judgments <path> (negative-test injection only)`)
  process.exit(0)
}

if (values.replay && (values.smoke || values['quality-only'] || values.size !== undefined)) {
  die('--replay evaluates the receipt as recorded; do not combine it with --smoke/--quality-only/--size')
}
if (values.replay && values.judgments) die('--replay does not run the harness; --judgments cannot be combined with it')
const chosen = [values.smoke, values['quality-only'], values.size !== undefined].filter(Boolean).length
if (chosen > 1) die('choose at most one of --smoke, --quality-only or --size')
let qualityOnly = values['quality-only']
let smoke = values.smoke || (!qualityOnly && values.size === undefined)
let size = smoke ? 1000 : qualityOnly ? null : Number(values.size)
if (size !== null && !Number.isInteger(size)) die('--size must be an integer')
if (size !== null && size !== 1000 && !SIZES.includes(size)) die(`--size must be 1000 (smoke), ${SIZES.join(', ')}`)
let coldRuns = values['cold-runs'] !== undefined ? Number(values['cold-runs']) : 1
if (!Number.isInteger(coldRuns) || coldRuns < 1 || coldRuns > 10) die('--cold-runs must be 1-10')
let mode = qualityOnly ? 'quality-only' : smoke ? 'smoke' : `size:${size}`
const baselineDir = path.resolve(values.baseline ?? DEFAULT_BASELINE_DIR)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const outPath = path.resolve(values.out ?? path.join(root, 'test-output', `perf-guard-${stamp}.json`))
const receiptPath = path.resolve(values.receipt ?? path.join(root, 'test-output', `perf-guard-bench-${stamp}.json`))
const benchLogPath = path.resolve(values['bench-log'] ?? receiptPath.replace(/\.json$/, '.log'))
const usingReplay = values.replay !== undefined
const declared = {
  mode, size, coldRuns, requireBackground: !qualityOnly,
  judgments: values.judgments ? path.resolve(values.judgments) : null,
  replay: usingReplay ? path.resolve(values.replay) : null,
}

// ---------------------------------------------------------------------------
// Contract constants. Quality floors and sample counts are the recorded receipt
// values from the phase-2 baseline; they are never relaxed by a flag.
// ---------------------------------------------------------------------------
const FROZEN = {
  task: 'R3-T12',
  evaluation: 'R3-E12',
  judgments_sha256: 'a6a357669a2c8fade169af23bfb8ba87047455907ac3d1d77419be28eed58bea',
  quality: {
    cases: 100, documents: 25, passages: 50, exhaustive_parity_cases: 100,
    min_top1: 98, top5: 100, min_mrr: 0.98, source_recall: 1,
    subsets: [
      ['by_language', 'zh', { count: 50, min_top1: 49 }],
      ['by_language', 'en', { count: 50, min_top1: 49 }],
      ['by_form', 'lookup', { count: 50, min_top1: 50 }],
      ['by_form', 'question', { count: 50, min_top1: 48 }],
    ],
  },
  markers: 12,
  frequent_terms: 3,
  sources: 100,
  selected_sources: 5,
  max_foreground_rows: 512,
  input_sha256: {
    smoke: '252c8fa22e53c12c455aae9e84d7341f685a685b6daa7c9a1290c5cf9abb8a5a',
    10000: 'daeab4a8b5b57eb98db4a95a6049ac1bd7debc1d5e7337535fe56cadf3694667',
    50000: 'af7634dbdb34dbb4442fec6a045a0664290f55834f46bd663ff8fe5f1d02eff7',
    100000: '844203d2af8ed0e2b24e5dfb15a3cfeea7ae364494afd3026ef64a369a68294f',
  },
  module_sha256: {
    'metrics.mjs': 'f510b386ebbe1908673481f986a32d2bdc46ac7b0b4ac02224518c907db12e4f',
    'readiness.mjs': '4b73175324a6848e0a113e8128800d447a327a52410c6b9c05496f4006501b1a',
    'relevance.mjs': '2070680424857ac1181d1b269bd3757faada01833aaf00166b225d3b4051a80b',
    'workload.mjs': '1978233234b4d12654831da94b45eaf5ae751a8d8e484ef9de62ebfd531b58da',
    'trial.mjs': '98adfd9f644640c5ba4d5b07ea09d7714eba572664a104474a6f350b2f797f0f',
    'judgments.json': 'a6a357669a2c8fade169af23bfb8ba87047455907ac3d1d77419be28eed58bea',
  },
  source_sha256: '6560a931176d511c1909c595ad5d7deebfb98174a7ba00f4b04b697a2e00fabf',
}

// Envelope policy (docs/performance-guard.md):
//   warn  when fresh > 1.5x baseline
//   fail  when fresh > 2.0x baseline AND the absolute delta exceeds the metric
//         class floor, so poll quantisation (50 ms) and single-sample noise on
//         millisecond metrics cannot produce a false hard failure.
// Correctness, quality and scope checks are hard with no tolerance.
const ENVELOPE = {
  warn_ratio: 1.5,
  hard_ratio: 2.0,
  floors_ms: { readiness: 150, warm: 50, frequent: 100 },
  rss_warn_ratio: 2.0,
}

const METRIC_CLASS = {
  import_ms: 'readiness', cold_http_p50: 'warm',
  first_usable_p50: 'readiness', first_usable_p95: 'readiness',
  index_ready_p50: 'readiness', index_ready_p95: 'readiness',
  postings_confirmed_p50: 'readiness',
  warm_global_p50: 'warm', warm_global_p95: 'warm',
  warm_selected_p50: 'warm', warm_selected_p95: 'warm',
  frequent_global_p50: 'frequent', frequent_global_p95: 'frequent',
  frequent_selected_p50: 'frequent', frequent_selected_p95: 'frequent',
  relevance_p50: 'warm', relevance_p95: 'warm',
}

// BENCHMARK-COMPARISON.md final-run column -> envelope metric, used as a second
// documented baseline band (warn-only comparison; the recorded receipts stay
// authoritative).
const DOC_ROWS = {
  smoke: {
    first_usable_p50: 'smoke first usable P50 (ms)',
    index_ready_p50: 'smoke index ready P50 (ms)',
  },
  100000: {
    import_ms: '100k import (ms)',
    first_usable_p50: '100k first usable (ms)',
    index_ready_p50: '100k index ready (ms)',
    warm_global_p50: '100k warm global P50 (ms)',
    warm_selected_p50: '100k warm selected P50 (ms)',
    frequent_global_p50: '100k frequent global P50 (ms)',
    frequent_selected_p50: '100k frequent selected P50 (ms)',
  },
}

// ---------------------------------------------------------------------------
// Baseline loading
// ---------------------------------------------------------------------------
function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch (error) { die(`cannot read ${path.relative(root, file)}: ${error.message}`) }
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Extract comparable metrics from a full lexical-bench receipt (the smoke
// baseline and every fresh run are receipts). Medians over cold runs match the
// way compare-results.json stores medians of three runs.
function metricsFromReceipt(receipt) {
  const runs = Array.isArray(receipt?.runs) ? receipt.runs : []
  const run = get => median(runs.map(get))
  return {
    import_ms: run(r => r.import_ms),
    cold_http_p50: receipt?.cold_http?.p50_ms ?? null,
    first_usable_p50: receipt?.first_usable?.p50_ms ?? null,
    first_usable_p95: receipt?.first_usable?.p95_ms ?? null,
    index_ready_p50: receipt?.index_ready?.p50_ms ?? null,
    index_ready_p95: receipt?.index_ready?.p95_ms ?? null,
    postings_confirmed_p50: receipt?.postings_confirmed?.p50_ms ?? null,
    warm_global_p50: run(r => r.warm?.global?.p50_ms),
    warm_global_p95: run(r => r.warm?.global?.p95_ms),
    warm_selected_p50: run(r => r.warm?.selected?.p50_ms),
    warm_selected_p95: run(r => r.warm?.selected?.p95_ms),
    frequent_global_p50: run(r => r.frequent?.global?.p50_ms),
    frequent_global_p95: run(r => r.frequent?.global?.p95_ms),
    frequent_selected_p50: run(r => r.frequent?.selected?.p50_ms),
    frequent_selected_p95: run(r => r.frequent?.selected?.p95_ms),
    relevance_p50: receipt?.synthetic_relevance?.timing_including_first_query?.p50_ms ?? null,
    relevance_p95: receipt?.synthetic_relevance?.timing_including_first_query?.p95_ms ?? null,
  }
}

function metricsFromCompare(compare, size, rawReceipt) {
  const s = compare?.sizes?.[String(size)]
  if (!s) die(`compare-results.json has no recorded size ${size}`)
  const raw = metricsFromReceipt(rawReceipt)
  return {
    import_ms: s.import_ms?.[1] ?? null,
    cold_http_p50: raw.cold_http_p50,
    first_usable_p50: s.first_usable_p50?.[1] ?? null,
    first_usable_p95: s.first_usable_p95?.[1] ?? null,
    index_ready_p50: s.index_ready_p50?.[1] ?? null,
    index_ready_p95: s.index_ready_p95?.[1] ?? null,
    postings_confirmed_p50: s.postings_p50?.[1] ?? null,
    warm_global_p50: s.warm_global_p50_p95?.[1]?.[0] ?? null,
    warm_global_p95: s.warm_global_p50_p95?.[1]?.[1] ?? null,
    warm_selected_p50: s.warm_selected_p50_p95?.[1]?.[0] ?? null,
    warm_selected_p95: s.warm_selected_p50_p95?.[1]?.[1] ?? null,
    frequent_global_p50: s.frequent_global_p50_p95?.[1]?.[0] ?? null,
    frequent_global_p95: s.frequent_global_p50_p95?.[1]?.[1] ?? null,
    frequent_selected_p50: s.frequent_selected_p50_p95?.[1]?.[0] ?? null,
    frequent_selected_p95: s.frequent_selected_p50_p95?.[1]?.[1] ?? null,
    relevance_p50: raw.relevance_p50,
    relevance_p95: raw.relevance_p95,
  }
}

function parseComparison(md) {
  const rows = new Map()
  for (const line of md.split(/\r?\n/)) {
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim())
    if (cells.length !== 4 || cells[0] === 'metric' || /^-+$/.test(cells[1] ?? '')) continue
    const number = cell => {
      const match = String(cell).match(/-?\d+(?:\.\d+)?/)
      return match ? Number(match[0]) : null
    }
    rows.set(cells[0], { baseline: number(cells[1]), final: number(cells[2]), repeat: number(cells[3]) })
  }
  return rows
}

const baselineReceipts = {
  smoke: readJson(path.join(baselineDir, 'perf-background', 'smoke-after.json')),
  compare: readJson(path.join(baselineDir, 'perf-profiling', 'compare-results.json')),
}
if (!baselineReceipts.smoke?.runs?.length) die('smoke-after.json baseline has no runs')
if (!baselineReceipts.compare?.quality || !baselineReceipts.compare?.sizes) die('compare-results.json baseline is incomplete')
const comparisonText = (() => {
  try { return readFileSync(path.join(baselineDir, 'perf-background', 'BENCHMARK-COMPARISON.md'), 'utf8') }
  catch (error) { die(`cannot read BENCHMARK-COMPARISON.md: ${error.message}`) }
})()
const docRows = parseComparison(comparisonText)

function baselinesFor(isQualityOnly, isSmoke, envelopeSize) {
  if (isQualityOnly || isSmoke) return { envelope: metricsFromReceipt(baselineReceipts.smoke), rss: baselineReceipts.smoke }
  const raw = readJson(path.join(baselineDir, 'perf-profiling', `${envelopeSize}-after.json`))
  return { envelope: metricsFromCompare(baselineReceipts.compare, envelopeSize, raw), rss: raw }
}
let baselines = baselinesFor(qualityOnly, smoke, size)

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
const report = {
  guard: 'tests/eval/perf-guard.mjs',
  task: FROZEN.task,
  evaluation: FROZEN.evaluation,
  mode,
  declared,
  baseline: {
    dir: path.relative(root, baselineDir),
    files: qualityOnly
      ? ['perf-profiling/compare-results.json (quality)', 'perf-background/smoke-after.json (harness hashes, quality timing)']
      : smoke
        ? ['perf-background/smoke-after.json', 'perf-profiling/compare-results.json (quality)', 'perf-background/BENCHMARK-COMPARISON.md (documented final run)']
        : [`perf-profiling/compare-results.json (size ${size})`, `perf-profiling/${size}-after.json`, 'perf-background/BENCHMARK-COMPARISON.md (documented final run)'],
    thresholds: ENVELOPE,
    frozen: FROZEN,
  },
  checks: [],
}
const record = (level, id, detail) => report.checks.push({ id, level, detail })
const hard = (ok, id, detail) => record(ok ? 'PASS' : 'FAIL', id, detail)
const warn = (ok, id, detail) => record(ok ? 'PASS' : 'WARN', id, detail)
const info = (id, detail) => record('INFO', id, detail)
const fixed = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : String(value))

// --- quality: frozen judge set ----------------------------------------------
function scoreRows(rows) {
  const count = rows.length
  const top1 = rows.filter(row => row.rank === 1).length
  const top5 = rows.filter(row => row.rank > 0).length
  return {
    count, top1, top5,
    recall_at_1: top1 / count,
    recall_at_5: top5 / count,
    mrr_at_5: rows.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / count,
    source_recall_at_5: rows.filter(row => row.source_rank > 0).length / count,
  }
}
function scoreClose(a, b) {
  if (!a || !b) return false
  const near = (x, y) => Math.abs(x - y) <= 1e-9
  return near(a.count, b.count) && near(a.top1, b.top1) && near(a.top5, b.top5)
    && near(a.recall_at_1, b.recall_at_1) && near(a.recall_at_5, b.recall_at_5)
    && near(a.mrr_at_5, b.mrr_at_5) && near(a.source_recall_at_5, b.source_recall_at_5)
}

function checkQuality(receipt) {
  const sr = receipt?.synthetic_relevance
  hard(sr?.status === 'scored' && sr?.kind === 'synthetic_bilingual_fixed_judgments', 'quality.harness_kind',
    `status=${sr?.status} kind=${sr?.kind}`)
  hard(sr?.documents === FROZEN.quality.documents && sr?.passages === FROZEN.quality.passages,
    'quality.judge_documents', `documents=${sr?.documents}/${FROZEN.quality.documents} passages=${sr?.passages}/${FROZEN.quality.passages}`)
  hard(sr?.dataset_sha256 === FROZEN.judgments_sha256, 'quality.judgments_sha256',
    `dataset=${sr?.dataset_sha256} frozen=${FROZEN.judgments_sha256}`)
  hard(Array.isArray(sr?.samples) && sr.samples.length === FROZEN.quality.cases, 'quality.samples',
    `samples=${sr?.samples?.length}/${FROZEN.quality.cases} exhaustive_parity_cases=${sr?.exhaustive_parity_cases}/${FROZEN.quality.exhaustive_parity_cases}`)
  hard(sr?.exhaustive_parity_cases === FROZEN.quality.exhaustive_parity_cases, 'quality.exhaustive_parity_cases',
    `cases=${sr?.exhaustive_parity_cases}/${FROZEN.quality.exhaustive_parity_cases}`)
  if (!Array.isArray(sr?.samples) || sr.samples.length !== FROZEN.quality.cases) return

  const samples = sr.samples
  const overall = sr.overall
  hard(samples.every(row => Number.isInteger(row.rank) && row.rank >= 0 && row.rank <= 5
    && Number.isInteger(row.source_rank) && row.source_rank >= 0 && row.rank <= row.source_rank),
    'quality.rank_domain', 'every sample has rank/source_rank in 0..5 and source rank is not before the evidence rank')
  hard(new Set(samples.map(row => row.query)).size === FROZEN.quality.cases,
    'quality.unique_queries', `unique=${new Set(samples.map(row => row.query)).size}/${FROZEN.quality.cases}`)
  hard(scoreClose(scoreRows(samples), overall), 'quality.aggregate_recomputed',
    `reported top1=${overall?.top1} top5=${overall?.top5} mrr=${fixed(overall?.mrr_at_5)} source=${fixed(overall?.source_recall_at_5)}`)

  hard(overall?.count === FROZEN.quality.cases, 'quality.overall.count', `count=${overall?.count}/${FROZEN.quality.cases}`)
  hard(overall?.top1 >= FROZEN.quality.min_top1, 'quality.overall.top1', `top1=${overall?.top1} floor=${FROZEN.quality.min_top1}`)
  hard(overall?.top5 === FROZEN.quality.top5, 'quality.overall.top5', `top5=${overall?.top5} floor=${FROZEN.quality.top5}`)
  hard(overall?.recall_at_5 === 1, 'quality.overall.recall_at_5', `recall_at_5=${overall?.recall_at_5} floor=1`)
  hard(overall?.mrr_at_5 >= FROZEN.quality.min_mrr, 'quality.overall.mrr_at_5', `mrr@5=${fixed(overall?.mrr_at_5)} floor=${FROZEN.quality.min_mrr}`)
  hard(overall?.source_recall_at_5 === FROZEN.quality.source_recall, 'quality.overall.source_recall_at_5',
    `source_recall@5=${fixed(overall?.source_recall_at_5)} floor=${FROZEN.quality.source_recall}`)
  hard(samples.every(row => row.source_rank > 0), 'quality.per_sample_source',
    `sources found for ${samples.filter(row => row.source_rank > 0).length}/${samples.length} samples`)

  for (const [group, key, floor] of FROZEN.quality.subsets) {
    const rows = samples.filter(row => row[group === 'by_language' ? 'lang' : 'form'] === key)
    const reported = sr[group]?.[key]
    const label = `${group}.${key}`
    hard(rows.length === floor.count, `quality.${label}.count`, `count=${rows.length}/${floor.count}`)
    hard(reported?.top5 === floor.count, `quality.${label}.top5`, `top5=${reported?.top5}/${floor.count}`)
    hard(reported?.recall_at_5 === 1, `quality.${label}.recall_at_5`, `recall_at_5=${reported?.recall_at_5} floor=1`)
    hard(reported?.source_recall_at_5 === FROZEN.quality.source_recall, `quality.${label}.source_recall_at_5`,
      `source_recall@5=${fixed(reported?.source_recall_at_5)} floor=${FROZEN.quality.source_recall}`)
    hard(reported?.top1 >= floor.min_top1, `quality.${label}.top1`, `top1=${reported?.top1} floor=${floor.min_top1}`)
    hard(scoreClose(scoreRows(rows), reported), `quality.${label}.aggregate_recomputed`,
      `reported top1=${reported?.top1} top5=${reported?.top5} mrr=${fixed(reported?.mrr_at_5)}`)
  }
}

// --- scope / sample integrity ------------------------------------------------
function checkRun(run, index, declaredSize) {
  const tag = `run[${index}]`
  const pages = declaredSize / FROZEN.sources
  const selectedPassages = FROZEN.selected_sources * pages
  const warmGlobal = run?.warm?.global
  const warmSelected = run?.warm?.selected
  const freqGlobal = run?.frequent?.global
  const freqSelected = run?.frequent?.selected

  hard(warmGlobal?.markers === FROZEN.markers && warmGlobal?.top1_exact === FROZEN.markers
    && warmGlobal?.samples?.length === FROZEN.markers && warmGlobal?.passages === declaredSize,
    `${tag}.warm_global_markers`,
    `markers=${warmGlobal?.markers}/${FROZEN.markers} top1_exact=${warmGlobal?.top1_exact} samples=${warmGlobal?.samples?.length} passages=${warmGlobal?.passages}/${declaredSize}`)
  hard(warmSelected?.markers === FROZEN.markers && warmSelected?.top1_exact === FROZEN.markers
    && warmSelected?.samples?.length === FROZEN.markers && warmSelected?.passages === selectedPassages,
    `${tag}.warm_selected_markers`,
    `markers=${warmSelected?.markers}/${FROZEN.markers} top1_exact=${warmSelected?.top1_exact} samples=${warmSelected?.samples?.length} passages=${warmSelected?.passages}/${selectedPassages}`)
  hard(Array.isArray(warmGlobal?.samples) && warmGlobal.samples.every(row => row.hits === 1),
    `${tag}.warm_global_hits`, 'every exact marker probe returns exactly 1 hit')
  hard(Array.isArray(warmSelected?.samples) && warmSelected.samples.every(row => row.hits === 1),
    `${tag}.warm_selected_hits`, 'every scoped exact marker probe returns exactly 1 hit')
  hard(freqGlobal?.samples?.length === FROZEN.frequent_terms && freqGlobal?.passages === declaredSize
    && freqGlobal.samples.every(row => row.hits === FROZEN.sources && row.lexical?.maintenance_rows === 0),
    `${tag}.frequent_global`,
    `samples=${freqGlobal?.samples?.length}/${FROZEN.frequent_terms} passages=${freqGlobal?.passages}/${declaredSize} hits=${freqGlobal?.samples?.map(row => row.hits).join(',')}`)
  hard(freqSelected?.samples?.length === FROZEN.frequent_terms && freqSelected?.passages === selectedPassages
    && freqSelected.samples.every(row => row.hits === FROZEN.selected_sources && row.lexical?.maintenance_rows === 0),
    `${tag}.frequent_selected`,
    `samples=${freqSelected?.samples?.length}/${FROZEN.frequent_terms} passages=${freqSelected?.passages}/${selectedPassages} hits=${freqSelected?.samples?.map(row => row.hits).join(',')}`)

  const warmRows = [...(warmGlobal?.samples ?? []), ...(warmSelected?.samples ?? [])]
  hard(warmRows.length === 2 * FROZEN.markers
    && warmRows.every(row => row.rows_read?.read_total === row.rows_read?.chunks + row.rows_read?.maintenance
      && row.rows_read?.maintenance === row.lexical?.maintenance_rows),
    `${tag}.warm_rows_read`, `rows_read identity holds for ${warmRows.length} warm samples`)

  hard(run?.excluded?.hits === 0 && run?.excluded?.rows_read?.read_total === 0 && run?.excluded?.rows_read?.chunks === 0,
    `${tag}.out_of_scope_zero`,
    `excluded hits=${run?.excluded?.hits} chunks=${run?.excluded?.rows_read?.chunks} read_total=${run?.excluded?.rows_read?.read_total}`)
  hard(run?.excluded?.lexical?.corpus_passages === selectedPassages && run?.excluded?.lexical?.maintenance_rows === 0,
    `${tag}.out_of_scope_scope`,
    `corpus_passages=${run?.excluded?.lexical?.corpus_passages}/${selectedPassages} maintenance_rows=${run?.excluded?.lexical?.maintenance_rows}`)

  hard(run?.parity?.identical_results_scores_pagination === true && run?.parity?.grouped_records === FROZEN.selected_sources,
    `${tag}.exhaustive_parity`, `parity=${run?.parity?.identical_results_scores_pagination} grouped_records=${run?.parity?.grouped_records}`)
  hard(run?.after_restart?.hits === 1 && run?.after_restart?.rows_read?.chunks === 1,
    `${tag}.after_restart`, `hits=${run?.after_restart?.hits} chunks=${run?.after_restart?.rows_read?.chunks}`)
  hard(run?.counts?.chunks === declaredSize && run?.counts?.documents === declaredSize && run?.counts?.pending === 0,
    `${tag}.counts`, `chunks=${run?.counts?.chunks}/${declaredSize} documents=${run?.counts?.documents} pending=${run?.counts?.pending}`)
  const expectedInput = FROZEN.input_sha256[declaredSize === 1000 ? 'smoke' : String(declaredSize)]
  hard(run?.input_sha256 === expectedInput, `${tag}.input_sha256`,
    `input=${run?.input_sha256} frozen=${expectedInput}`)

  const readiness = run?.readiness
  hard(readiness?.final?.documents === declaredSize && readiness?.final?.pending === 0
    && readiness?.initial?.documents + readiness?.initial?.pending === declaredSize,
    `${tag}.readiness_counts`,
    `initial=${readiness?.initial?.documents}+${readiness?.initial?.pending} final=${readiness?.final?.documents} pending=${readiness?.final?.pending}`)
  hard(readiness?.maintenance?.foreground_rows <= FROZEN.max_foreground_rows
    && readiness?.maintenance?.foreground_rows === run?.cold?.lexical?.maintenance_rows,
    `${tag}.require_background`,
    `foreground_rows=${readiness?.maintenance?.foreground_rows} <= ${FROZEN.max_foreground_rows} (--require-background), cold maintenance_rows=${run?.cold?.lexical?.maintenance_rows}`)
  warn(readiness?.maintenance?.foreground_rows === 0, `${tag}.foreground_rows_zero`,
    `foreground_rows=${readiness?.maintenance?.foreground_rows}; >0 means wait moved into the first request within the 512-row contract`)
  warn(readiness?.maintenance?.indexed_by_first_dispatch === 0, `${tag}.import_did_not_index`,
    `documents already indexed before first dispatch=${readiness?.maintenance?.indexed_by_first_dispatch}; >0 means import waited for part of the index`)
  warn(readiness?.maintenance?.remaining_nonforeground_rows > 0, `${tag}.background_after_dispatch`,
    `remaining_nonforeground_rows=${readiness?.maintenance?.remaining_nonforeground_rows}; <=0 means background indexing beat the first dispatch`)

  hard(run?.cold?.hits === 1, `${tag}.cold_marker_found`, `cold hits=${run?.cold?.hits}`)
  if (run?.cold?.lexical?.path === 'scan') {
    hard(run.cold.lexical.fallback === 'background_build', `${tag}.cold_background_build`,
      `path=scan fallback=${run.cold.lexical.fallback}`)
  }
}

// --- envelope ----------------------------------------------------------------
function envelopeRule(fresh, base, cls) {
  if (!Number.isFinite(fresh) || !Number.isFinite(base) || base <= 0) return { level: 'WARN' }
  const ratio = fresh / base
  const delta = fresh - base
  if (ratio > ENVELOPE.hard_ratio && delta > ENVELOPE.floors_ms[cls]) return { level: 'FAIL', ratio }
  if (ratio > ENVELOPE.warn_ratio) return { level: 'WARN', ratio }
  return { level: 'PASS', ratio }
}
function checkEnvelope(name, fresh, base) {
  const cls = METRIC_CLASS[name]
  if (!Number.isFinite(fresh)) { record('FAIL', `envelope.${name}`, 'fresh metric missing from the harness receipt'); return }
  if (!Number.isFinite(base) || base <= 0) { record('WARN', `envelope.${name}`, `no recorded baseline value (${base})`); return }
  const rule = envelopeRule(fresh, base, cls)
  record(rule.level, `envelope.${name}`,
    `fresh=${fixed(fresh, 3)} ms vs recorded ${base.toFixed(3)} (${fixed(fresh / base, 2)}x), delta=${fixed(fresh - base, 3)} ms, class=${cls} floor=${ENVELOPE.floors_ms[cls]} ms`)
}
function docRowCheck(metric, label, fresh, recorded) {
  const documented = docRows.get(label)?.final
  if (!Number.isFinite(documented)) { record('WARN', `baseline.doc.${metric}`, `${label}: row missing or has no final-run number`); return }
  if (!Number.isFinite(fresh)) { record('FAIL', `baseline.doc.${metric}`, `fresh metric missing (documented final ${documented})`); return }
  const rule = envelopeRule(fresh, documented, METRIC_CLASS[metric])
  record(rule.level, `baseline.doc.${metric}`,
    `fresh=${fixed(fresh, 3)} ms vs documented final ${documented} (${fixed(fresh / documented, 2)}x) [${label}]`)
  if (Number.isFinite(recorded) && recorded > 0 && Math.abs(documented - recorded) / recorded > 0.10) {
    record('WARN', `baseline.doc_drift.${metric}`,
      `documented final ${documented} vs recorded receipt ${recorded.toFixed(3)} differ by more than 10%`)
  }
}

function checkBaselines(freshMetrics) {
  const baselineQuality = baselineReceipts.smoke.synthetic_relevance?.overall
  const compareQuality = baselineReceipts.compare.quality?.quality_only_overall
  hard(baselineQuality?.top1 === compareQuality?.top1 && baselineQuality?.top5 === compareQuality?.top5
    && Math.abs((baselineQuality?.mrr_at_5 ?? 0) - (compareQuality?.mrr_at_5 ?? 0)) < 1e-9
    && baselineQuality?.source_recall_at_5 === compareQuality?.source_recall_at_5,
    'baseline.quality_consistent',
    `receipt top1=${baselineQuality?.top1} top5=${baselineQuality?.top5} mrr=${fixed(baselineQuality?.mrr_at_5)} | compare top1=${compareQuality?.top1} top5=${compareQuality?.top5} mrr=${fixed(compareQuality?.mrr_at_5)}`)
  const rows = qualityOnly ? null : smoke ? DOC_ROWS.smoke : size === 100000 ? DOC_ROWS[100000] : null
  if (!rows) { info('baseline.documented', 'BENCHMARK-COMPARISON.md documents smoke and 100k final runs; no envelope rows for this mode/size'); return }
  for (const [metric, label] of Object.entries(rows)) {
    docRowCheck(metric, label, freshMetrics?.[metric], baselines.envelope[metric])
  }
}

// ---------------------------------------------------------------------------
// Run the harness (or replay an existing receipt)
// ---------------------------------------------------------------------------
function describeReceipt(receipt) {
  const argv = receipt?.command?.argv ?? []
  const isQualityOnly = argv.includes('--quality-only')
  const sizeIndex = argv.indexOf('--size')
  const isSmoke = argv.includes('--smoke') || (!isQualityOnly && sizeIndex < 0)
  const envelopeSize = isQualityOnly ? null : isSmoke ? 1000 : Number(argv[sizeIndex + 1]) || receipt?.dataset?.passages || null
  const crIndex = argv.indexOf('--cold-runs')
  const cr = crIndex >= 0 ? Number(argv[crIndex + 1]) : 1
  return {
    qualityOnly: isQualityOnly, smoke: isSmoke, size: envelopeSize,
    coldRuns: Number.isInteger(cr) && cr >= 1 && cr <= 10 ? cr : 1,
    mode: isQualityOnly ? 'quality-only' : isSmoke ? 'smoke' : `size:${envelopeSize}`,
  }
}

const startedAt = new Date().toISOString()
let lastReceipt = null
let bench = null

if (usingReplay) {
  const replayPath = path.resolve(values.replay)
  lastReceipt = readJson(replayPath)
  const effective = describeReceipt(lastReceipt)
  ;({ qualityOnly, smoke, size, coldRuns, mode } = effective)
  declared.mode = mode
  declared.size = size
  declared.coldRuns = coldRuns
  declared.requireBackground = !qualityOnly
  baselines = baselinesFor(qualityOnly, smoke, size)
  bench = { receipt: path.relative(root, replayPath), log: null, exit_code: null, elapsed_ms: null, replayed: true }
  info('bench.replayed', `evaluated existing receipt ${path.relative(root, replayPath)} without running the benchmark`)
  report.mode = mode
} else {
  mkdirSync(path.dirname(receiptPath), { recursive: true })
  // Never evaluate a stale receipt: lexical-bench writes with O_EXCL, so a
  // pre-existing file would fail the run and leave the old numbers behind.
  rmSync(receiptPath, { force: true })
  const benchArgs = qualityOnly
    ? ['--quality-only']
    : smoke
      ? ['--smoke', ...(coldRuns > 1 ? ['--cold-runs', String(coldRuns)] : [])]
      : ['--size', String(size), '--cold-runs', String(coldRuns)]
  if (!qualityOnly) benchArgs.push('--require-background')
  benchArgs.push('--out', receiptPath)
  let spawnArgs = [BENCH, ...benchArgs]
  const env = { ...process.env }
  let tempDir = null
  if (declared.judgments) {
    tempDir = mkdtempSync(path.join(tmpdir(), 'perf-guard-'))
    const preload = path.join(tempDir, 'judgments-override.mjs')
    writeFileSync(preload, `import { syncBuiltinESMExports } from 'node:module'
import fs from 'node:fs/promises'
const target = process.env.PERF_GUARD_JUDGMENTS
const original = fs.readFile.bind(fs)
fs.readFile = (file, ...rest) => {
  const name = typeof file === 'string' ? file : file instanceof URL ? file.href : String(file)
  if (target && name.endsWith('/tests/eval/lexical/judgments.json')) return original(target, ...rest)
  return original(file, ...rest)
}
syncBuiltinESMExports()
`)
    env.PERF_GUARD_JUDGMENTS = declared.judgments
    spawnArgs = ['--import', pathToFileURL(preload).href, ...spawnArgs]
  }
  const timeout = size !== null && size >= 50000 ? 900_000 : 300_000
  const started = Date.now()
  let result
  try {
    result = spawnSync(process.execPath, spawnArgs, {
      cwd: root, encoding: 'utf8', timeout, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    })
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
  const log = `[stdout]\n${result.stdout ?? ''}\n[stderr]\n${result.stderr ?? ''}\n`
  mkdirSync(path.dirname(benchLogPath), { recursive: true })
  writeFileSync(benchLogPath, log)
  bench = {
    receipt: path.relative(root, receiptPath),
    log: path.relative(root, benchLogPath),
    exit_code: result.status,
    signal: result.signal ?? null,
    error: result.error ? String(result.error.message ?? result.error) : null,
    elapsed_ms: Date.now() - started,
    timeout_ms: timeout,
    replayed: false,
    judgments_override: declared.judgments,
  }
  if (declared.judgments) record('INFO', 'bench.judgments_override', `negative-test injection active: ${declared.judgments}`)
  try { lastReceipt = JSON.parse(readFileSync(receiptPath, 'utf8')) }
  catch (error) { record('FAIL', 'bench.receipt', `cannot read harness receipt: ${error.message}`) }
  hard(result.status === 0, 'bench.exit_code', `harness exit=${result.status} signal=${result.signal ?? 'none'} error=${bench.error ?? 'none'} (${bench.elapsed_ms} ms)`)
}

const freshMetrics = lastReceipt ? metricsFromReceipt(lastReceipt) : null

// Derive the declared scale from argv (not from the receipt's own dataset), so a
// doctored receipt cannot declare its own reduced size.
const declaredSize = qualityOnly ? null : size
if (!qualityOnly) declared.size = declaredSize

hard(lastReceipt?.task === FROZEN.task && lastReceipt?.evaluation === FROZEN.evaluation, 'structure.task',
  `task=${lastReceipt?.task} evaluation=${lastReceipt?.evaluation}`)
const expectedStatus = qualityOnly ? 'relevance_scored' : 'marker_checks_passed'
hard(lastReceipt?.status === expectedStatus && lastReceipt?.exit_code === 0, 'structure.status',
  `status=${lastReceipt?.status} (expected ${expectedStatus}) exit_code=${lastReceipt?.exit_code} error=${lastReceipt?.error ?? 'none'}`)
const harnessArgv = lastReceipt?.command?.argv ?? []
const modeFlag = qualityOnly ? '--quality-only' : smoke ? '--smoke' : '--size'
hard(harnessArgv.includes(modeFlag), 'structure.mode_flag', `argv includes ${modeFlag}: ${harnessArgv.includes(modeFlag)}`)
if (!qualityOnly) hard(harnessArgv.includes('--require-background'), 'structure.require_background_flag',
  `argv includes --require-background: ${harnessArgv.includes('--require-background')}`)
if (qualityOnly) {
  hard(lastReceipt?.dataset === null, 'structure.quality_dataset', `quality-only receipt dataset=${JSON.stringify(lastReceipt?.dataset)}`)
} else {
  const dataset = lastReceipt?.dataset
  hard(dataset?.passages === declaredSize && dataset?.sources === FROZEN.sources
    && dataset?.pages_per_source === declaredSize / FROZEN.sources && dataset?.selected_sources === FROZEN.selected_sources,
    'structure.dataset',
    `passages=${dataset?.passages}/${declaredSize} sources=${dataset?.sources}/${FROZEN.sources} pages_per_source=${dataset?.pages_per_source} selected=${dataset?.selected_sources}/${FROZEN.selected_sources}`)
}
const runs = Array.isArray(lastReceipt?.runs) ? lastReceipt.runs : []
if (qualityOnly) hard(runs.length === 0, 'structure.cold_runs', `quality-only must not run cold trials: runs=${runs.length}`)
else hard(runs.length === coldRuns, 'structure.cold_runs', `runs=${runs.length} declared=${coldRuns}`)

// Harness hash drift is a warning: the structural counts above are the hard
// protection against silently shrinking the workload.
for (const [name, expected] of Object.entries(FROZEN.module_sha256)) {
  const actual = lastReceipt?.module_sha256?.[name]
  warn(actual === expected, `structure.module_sha256.${name}`,
    actual === expected ? 'unchanged' : `changed: ${actual}; review the harness change and refresh the recorded hashes`)
}
warn(lastReceipt?.source_sha256 === FROZEN.source_sha256, 'structure.source_sha256',
  lastReceipt?.source_sha256 === FROZEN.source_sha256 ? 'unchanged' : `changed: ${lastReceipt?.source_sha256}`)

checkQuality(lastReceipt ?? {})
for (const [index, run] of runs.entries()) checkRun(run, index, declaredSize)
if (qualityOnly) info('scope.markers', 'quality-only mode does not run marker/scope probes; use the default smoke run for those')

// Envelope: smoke/full receipts compare timings; quality-only gates quality and
// the relevance timing only.
const envelopeNames = ['import_ms', 'cold_http_p50', 'first_usable_p50', 'index_ready_p50', 'postings_confirmed_p50',
  'warm_global_p50', 'warm_global_p95', 'warm_selected_p50', 'warm_selected_p95',
  'frequent_global_p50', 'frequent_global_p95', 'frequent_selected_p50', 'frequent_selected_p95',
  'relevance_p50', 'relevance_p95']
if (qualityOnly) {
  checkEnvelope('relevance_p50', freshMetrics?.relevance_p50, baselines.envelope.relevance_p50)
} else if (!lastReceipt) {
  record('FAIL', 'envelope.receipt', 'no harness receipt to compare against the recorded envelope')
} else {
  for (const name of envelopeNames) checkEnvelope(name, freshMetrics[name], baselines.envelope[name])
  // RSS checkpoints are machine dependent: warn-only above 2x.
  for (const key of ['after_index_ready', 'after_frequent']) {
    const freshRss = median(runs.map(run => run.rss_bytes?.[key]))
    const baseRss = median(baselines.rss.runs?.map(run => run.rss_bytes?.[key]) ?? [])
    const ratio = Number.isFinite(freshRss) && Number.isFinite(baseRss) && baseRss > 0 ? freshRss / baseRss : null
    warn(ratio !== null && ratio <= ENVELOPE.rss_warn_ratio, `envelope.rss_${key}`,
      `fresh=${freshRss} baseline=${baseRss} ratio=${ratio === null ? 'n/a' : fixed(ratio, 2)}x (warn only above ${ENVELOPE.rss_warn_ratio}x)`)
  }
}
checkBaselines(freshMetrics)

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const summary = report.checks.reduce((acc, check) => {
  acc[check.level === 'INFO' ? 'info' : check.level.toLowerCase()]++
  return acc
}, { pass: 0, warn: 0, fail: 0, info: 0 })
const exitCode = summary.fail > 0 || (values.strict && summary.warn > 0) ? 1 : 0
report.bench = bench
report.bench_receipt_summary = lastReceipt ? {
  status: lastReceipt.status, exit_code: lastReceipt.exit_code, core_sha256: lastReceipt.core_sha256,
  environment: lastReceipt.environment, quality: lastReceipt.synthetic_relevance?.overall,
  timings: qualityOnly ? null : freshMetrics,
} : null
report.started_at = startedAt
report.finished_at = new Date().toISOString()
report.summary = { ...summary, strict: values.strict, exit_code: exitCode }

console.log(`== perf-guard (${mode}) ==`)
console.log(`baseline: ${path.relative(root, baselineDir)}`)
for (const check of report.checks) console.log(`${check.level.padEnd(4)} ${check.id.padEnd(46)} ${check.detail}`)
console.log(`summary: ${summary.pass} pass, ${summary.warn} warn, ${summary.fail} fail, ${summary.info} info${values.strict ? ' (strict)' : ''}`)
if (bench?.log) console.log(`bench log: ${bench.log}`)

mkdirSync(path.dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n')
console.log(`report: ${path.relative(root, outPath)} (exit ${exitCode})`)
process.exit(exitCode)
