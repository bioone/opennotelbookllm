import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { summarize } from './grade.mjs'

const digest = input => createHash('sha256').update(input).digest('hex')

export async function binaryDigest(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

export function providerConfig(env, fixture) {
  const url = env.ON_EVAL_PROVIDER_BASE_URL?.trim()
  const model = env.ON_EVAL_CHAT_MODEL?.trim()
  if (!url || !model) return { blocked: 'no authorized provider was supplied' }
  const parsed = URL.parse(url)
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { blocked: 'a valid HTTP provider base URL without credentials, query or fragment is required' }
  }
  const local = ['localhost', '[::1]'].includes(parsed.hostname) || /^127(\.\d+){3}$/.test(parsed.hostname)
  if (!local && (fixture || env.ON_EVAL_ALLOW_REMOTE !== '1')) {
    return { blocked: 'remote provider requires explicit ON_EVAL_ALLOW_REMOTE=1 and cannot be a fixture' }
  }
  const window = fixture ? 32768 : env.ON_EVAL_CONTEXT_TOKENS ? Number(env.ON_EVAL_CONTEXT_TOKENS) : undefined
  if (window !== undefined && (!Number.isInteger(window) || window < 2048 || window > 1048576)) {
    return { blocked: 'ON_EVAL_CONTEXT_TOKENS must be an integer between 2048 and 1048576' }
  }
  return { url, model, kind: env.ON_EVAL_PROVIDER_KIND || 'openai', key: fixture ? undefined : env.ON_EVAL_API_KEY,
    remote: !local, host: parsed.host, fixture, window }
}

export async function makeReceipt(config, limit) {
  const corpus = await readFile(new URL('../review2-cases.jsonl', import.meta.url))
  const [header, ...cases] = corpus.toString('utf8').trim().split('\n').map(JSON.parse)
  const source = createHash('sha256')
  for (const file of [
    '../run-model-baseline.mjs', '../model-run-receipt.schema.json', 'grade.mjs', 'scenario.mjs',
    'source-update.mjs', 'receipt.mjs', '../../fixtures.mjs', '../../../apps/desktop/electron/core-process.cjs',
  ]) {
    source.update(file).update('\0').update(await readFile(new URL(file, import.meta.url)))
  }
  const mode = config.blocked ? 'not_run' : config.fixture ? 'fixture' : 'model'
  const planned = Math.min(limit ?? cases.length, cases.length)
  const entries = cases.map((item, index) => ({
    id: item.id, class: item.class, status: 'not_run', question_sha256: digest(item.question),
    output: null, usage: null, labels: item.labels,
    checks: { correct_citation: null, correct_conclusion: null, retries: 0,
      failure: config.blocked || (index >= planned ? 'outside --limit' : 'not started') },
  }))
  const receipt = {
    schema: 2, ticket: 'R3-T10', mode, status: 'not_run', recorded_at: new Date().toISOString(),
    source_sha256: source.digest('hex'), core_sha256: null,
    platform: { os: process.platform, arch: process.arch, node: process.version },
    corpus: { set_id: header.set_id, version: header.version, file: 'tests/eval/review2-cases.jsonl', sha256: digest(corpus), case_count: cases.length },
    model: { provider_kind: config.kind || 'not_run', base_url_host: config.host || 'not_run', chat_model: config.model || 'not_run',
      version_note: 'Provider model identifier as configured, supplier revision not independently verified' },
    prompt_strategy: header.prompt_strategy, budget: { ...header.budget, context_tokens: config.window ?? 'core default' },
    grader: 'R3-T10/published-answer-v2',
    cases: entries, summary: summarize(entries),
    performance: {
      status: 'not_run', method: 'Retrieval performance is a separate benchmark',
      sizes: [10000, 50000, 100000].map(chunks => ({ chunks, status: 'not_run', recall: null, p50_ms: null, p95_ms: null, rss_mb: null })),
      proposed_thresholds: { recall_min: 0.8, p95_ms_max: 250, rss_mb_max: 1536 },
    },
    cost: { currency: 'USD', estimated: null, actual: null, note: mode === 'model' ? 'Provider billing not measured' : 'No paid call' },
    not_run: [
      ...(config.blocked ? [config.blocked] : []),
      ...(mode === 'fixture' ? ['Real model quality not measured. Fixture scores test the evaluator only.'] : []),
      ...(planned < cases.length ? [`--limit selected ${planned}/${cases.length} cases`] : []),
    ],
  }
  return { receipt, cases, planned }
}
