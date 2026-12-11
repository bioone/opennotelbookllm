// R2-T24 real-model baseline runner.
//
// Without an explicitly authorized provider it writes an honest Not Run receipt:
// no mock answer is ever counted as a real score. With
// `ON_EVAL_PROVIDER_BASE_URL`, `ON_EVAL_CHAT_MODEL` (and `ON_EVAL_API_KEY` when
// the provider needs one) it runs the frozen cases in `review2-cases.jsonl`
// through the real core, records every output/usage/failure and scores the
// citation and the conclusion separately.
//
// Usage:
//   node tests/eval/run-model-baseline.mjs [--out <receipt.json>] [--limit N]
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startCore } from '../fixtures.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const casesPath = path.join(root, 'tests', 'eval', 'review2-cases.jsonl')
const lines = (await readFile(casesPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const frozen = lines[0]
const cases = lines.slice(1)
const outFlag = process.argv.indexOf('--out')
const out = path.resolve(outFlag !== -1 ? process.argv[outFlag + 1] : path.join(root, 'agent-handoff', 'verification', 'gates-20261211', 'gate-20261211-r2-t24-model-run.json'))
const limitFlag = process.argv.indexOf('--limit')
const limit = limitFlag !== -1 ? Number(process.argv[limitFlag + 1]) : cases.length
const corpusSha = createHash('sha256').update(await readFile(casesPath)).digest('hex')
const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')

const authorized = Boolean(process.env.ON_EVAL_PROVIDER_BASE_URL && process.env.ON_EVAL_CHAT_MODEL)
const check = (output, expected) => {
  const text = output ?? ''
  const conclusion = expected.outcome === 'refusal'
    ? !expected.must_contain.some(token => text.includes(token)) && /未找到|不足|无法|没有足够|insufficient|refus/i.test(text)
    : expected.must_contain.every(token => text.includes(token)) && !expected.must_not_contain.some(token => text.includes(token))
  const citation = expected.must_cite.length === 0 ? true : expected.must_cite.every(id => text.includes(id))
  return { conclusion, citation }
}

const receipt = {
  schema: 1,
  ticket: 'R2-T24',
  status: 'not_run',
  recorded_at: new Date().toISOString(),
  platform: { os: process.platform, arch: process.arch, node: process.version },
  corpus: { set_id: frozen.set_id, version: frozen.version, file: 'tests/eval/review2-cases.jsonl', sha256: corpusSha, case_count: cases.length },
  model: {
    provider_kind: process.env.ON_EVAL_PROVIDER_KIND || 'not_run',
    base_url_host: authorized ? new URL(process.env.ON_EVAL_PROVIDER_BASE_URL).host : 'not_run',
    chat_model: process.env.ON_EVAL_CHAT_MODEL || 'not_run',
    version_note: 'provider version comes from the supplier; recorded by the executor when the run is authorized',
  },
  prompt_strategy: frozen.prompt_strategy,
  budget: frozen.budget,
  grader: frozen.grader_version,
  cases: cases.map(item => ({
    id: item.id,
    class: item.class,
    status: 'not_run',
    question_sha256: sha(item.question),
    output: null,
    usage: null,
    labels: { primary: item.labels.primary, second: item.labels.second },
    checks: { correct_citation: null, correct_conclusion: null, failure: 'real provider not authorized', retries: 0 },
  })),
  summary: {
    by_class: Object.fromEntries([...new Set(cases.map(item => item.class))].map(name => [name, { total: cases.filter(item => item.class === name).length, scored: 0 }])),
    citation_accuracy: null,
    conclusion_accuracy: null,
    denominator: 0,
    confidence_interval: null,
  },
  performance: {
    status: 'not_run',
    sizes: [10_000, 50_000, 100_000].map(chunks => ({ chunks, status: 'not_run', recall: null, p50_ms: null, p95_ms: null, rss_mb: null, reason: 'no measured run at this size; the 1k reference is cargo test -p open-notebook-core --test retrieval_perf' })),
    method: 'scoped retrieval + ranking over a synthetic corpus of the given chunk count; recall against planted labels; P50/P95 over warm queries; RSS from the core process',
    proposed_thresholds: { recall_min: 0.8, p95_ms_max: 250, rss_mb_max: 1536, note: 'proposals, not current results' },
  },
  cost: { currency: 'USD', estimated: null, actual: null, note: authorized ? 'recorded from the provider invoice by the executor' : 'no paid call was made' },
  not_run: authorized ? [] : ['real model quality run: no authorized provider was supplied (ON_EVAL_PROVIDER_BASE_URL / ON_EVAL_CHAT_MODEL)'],
}

if (!authorized) {
  await mkdir(path.dirname(out), { recursive: true })
  await writeFile(out, JSON.stringify(receipt, null, 2) + '\n')
  console.log(`NOT RUN real-model baseline: no authorized provider. Receipt: ${path.relative(root, out)}`)
  console.log('Set ON_EVAL_PROVIDER_BASE_URL, ON_EVAL_CHAT_MODEL and (when needed) ON_EVAL_API_KEY, then rerun to produce real scores.')
  process.exitCode = 2
} else {
  const provider = await startCore()
  try {
    const request = provider.core.request.bind(provider.core)
    await request('POST', '/api/providers', {
      name: 'R2-T24 authorized provider', kind: process.env.ON_EVAL_PROVIDER_KIND || 'openai',
      base_url: process.env.ON_EVAL_PROVIDER_BASE_URL, chat_model: process.env.ON_EVAL_CHAT_MODEL,
      ...(process.env.ON_EVAL_API_KEY ? { api_key: process.env.ON_EVAL_API_KEY } : {}), is_default: true,
    })
    let scored = 0
    for (const item of cases.slice(0, limit)) {
      const entry = receipt.cases.find(row => row.id === item.id)
      try {
        const book = await request('POST', '/api/notebooks', { name: `R2-T24 ${item.id}` })
        for (const source of item.sources) {
          await request('POST', '/api/sources', { notebook_id: book.id, title: source.title, kind: source.kind, content: source.content })
        }
        const session = await request('POST', '/api/sessions', { notebook_id: book.id })
        await request('PATCH', `/api/notebooks/${book.id}/chat-settings`, { source_ids: item.sources.map(source => source.id) }).catch(() => {})
        const started = Date.now()
        const reply = await request('POST', '/api/chat', { session_id: session.id, message: item.question,
          source_ids: (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.map(source => source.id), mode: 'context' })
        const output = reply?.message?.content ?? reply?.content ?? JSON.stringify(reply)
        const { conclusion, citation } = check(output, item.expected)
        Object.assign(entry, {
          status: conclusion && citation ? 'passed' : 'failed',
          output,
          usage: { prompt_tokens: reply?.usage?.prompt_tokens ?? null, completion_tokens: reply?.usage?.completion_tokens ?? null, latency_ms: Date.now() - started },
          checks: { correct_citation: citation, correct_conclusion: conclusion, failure: conclusion && citation ? null : 'see output', retries: 0 },
        })
        scored += 1
      } catch (error) {
        entry.status = 'failed'
        entry.checks.failure = error.message
      }
    }
    const done = receipt.cases.filter(row => row.status !== 'not_run')
    const conclusion = done.filter(row => row.checks.correct_conclusion === true).length
    const citation = done.filter(row => row.checks.correct_citation === true).length
    receipt.status = done.length && done.every(row => row.status === 'passed') ? 'passed' : 'failed'
    receipt.summary = {
      by_class: Object.fromEntries([...new Set(cases.map(item => item.class))].map(name => [name, { total: cases.filter(item => item.class === name).length, scored: done.filter(row => row.class === name).length }])),
      citation_accuracy: scored ? citation / scored : null,
      conclusion_accuracy: scored ? conclusion / scored : null,
      denominator: scored,
      confidence_interval: 'Wilson interval (small n) — computed by the executor when sharing results',
    }
    await mkdir(path.dirname(out), { recursive: true })
    await writeFile(out, JSON.stringify(receipt, null, 2) + '\n')
    console.log(`real-model baseline: ${receipt.status}, ${scored} scored. Receipt: ${path.relative(root, out)}`)
  } finally { await provider.cleanup() }
}
