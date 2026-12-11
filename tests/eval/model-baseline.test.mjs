// R2-T24 gate: the frozen corpus, the receipt schema and the runner's honesty.
// The runner must never turn a missing authorized provider into a score.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const casesPath = path.join(root, 'tests', 'eval', 'review2-cases.jsonl')
const schemaPath = path.join(root, 'tests', 'eval', 'model-run-receipt.schema.json')
const runner = path.join(root, 'tests', 'eval', 'run-model-baseline.mjs')
const REQUIRED_CLASSES = ['support', 'no_evidence', 'unit', 'condition_conflict', 'tail', 'source_update', 'withdrawal']

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')

test('R2-T24 the frozen corpus covers the seven classes with recomputable hashes and unique ids', async () => {
  const lines = (await readFile(casesPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  const frozen = lines[0]
  const cases = lines.slice(1)
  assert.equal(frozen.set_id, 'review2-cases-v1')
  assert.ok(frozen.prompt_strategy && frozen.grader_version && frozen.budget)
  assert.ok(cases.length >= 7)
  assert.equal(new Set(cases.map(item => item.id)).size, cases.length, 'case ids must be unique')
  const classes = new Set(cases.map(item => item.class))
  for (const required of REQUIRED_CLASSES) assert.ok(classes.has(required), `corpus must cover ${required}`)
  for (const item of cases) {
    assert.ok(item.question.trim().length > 0, `${item.id} needs a question`)
    assert.ok(Array.isArray(item.sources) && item.sources.length > 0, `${item.id} needs sources`)
    for (const source of item.sources) {
      assert.equal(source.content_hash, sha(source.content), `${item.id}: ${source.id} hash must match its content`)
      assert.ok(['supported', 'contradicted', 'insufficient'].includes(item.labels.primary))
      assert.ok(['supported', 'contradicted', 'insufficient'].includes(item.labels.second))
    }
  }
})

test('R2-T24 the receipt schema names every required field', async () => {
  const schema = JSON.parse(await readFile(schemaPath, 'utf8'))
  for (const field of ['corpus', 'model', 'prompt_strategy', 'budget', 'grader', 'cases', 'usage'.length ? 'summary' : 'summary', 'cost', 'not_run']) {
    assert.ok(schema.required.includes(field), `schema must require ${field}`)
  }
  assert.ok(schema.properties.corpus.required.includes('sha256'))
  assert.ok(schema.properties.cases.items.required.includes('usage'))
  assert.ok(schema.properties.cases.items.properties.class.enum.length >= 7)
  assert.ok(schema.properties.performance.required.includes('proposed_thresholds'))
})

test('R2-T24 the runner refuses to fake a run without an authorized provider', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r2t24-'))
  try {
    const receiptPath = path.join(area, 'receipt.json')
    const env = { ...process.env }
    delete env.ON_EVAL_PROVIDER_BASE_URL
    delete env.ON_EVAL_CHAT_MODEL
    delete env.ON_EVAL_API_KEY
    const result = spawnSync(process.execPath, [runner, '--out', receiptPath], { cwd: root, encoding: 'utf8', timeout: 120_000, env, windowsHide: true })
    assert.equal(result.error, undefined, result.error?.message)
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /NOT RUN real-model baseline/)
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    assert.equal(receipt.status, 'not_run')
    assert.equal(receipt.summary.denominator, 0)
    assert.equal(receipt.summary.citation_accuracy, null)
    assert.equal(receipt.performance.status, 'not_run')
    assert.deepEqual(receipt.performance.sizes.map(size => size.chunks), [10_000, 50_000, 100_000])
    assert.ok(receipt.performance.sizes.every(size => size.status === 'not_run' && size.rss_mb === null))
    assert.ok(receipt.not_run.length >= 1, 'a Not Run receipt must say why')
    assert.ok(receipt.cases.every(item => item.output === null && item.usage === null && item.checks.correct_conclusion === null), 'not_run cases carry no invented output')
    assert.deepEqual([...new Set(receipt.cases.map(item => item.class))].sort(), [...REQUIRED_CLASSES].sort())
    // The corpus digest is recorded so a later real run can prove the same inputs.
    assert.equal(receipt.corpus.sha256, sha(await readFile(casesPath, 'utf8')))
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})
