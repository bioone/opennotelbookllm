// Registered by model-baseline.test.mjs. Loopback only, no real credentials.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const runner = fileURLToPath(new URL('../run-model-baseline.mjs', import.meta.url))

async function invoke(t, url, args = []) {
  const area = await mkdtemp(path.join(tmpdir(), 'on-eval-'))
  t.after(() => rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const out = path.join(area, 'receipt.json')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('ON_EVAL_')))
  env.ON_EVAL_PROVIDER_BASE_URL = url
  env.ON_EVAL_CHAT_MODEL = 'baseline-fixture'
  const result = await run(process.execPath, [runner, '--out', out, ...args], {
    env, timeout: 100_000, windowsHide: true,
  }).catch(error => error)
  const receipt = JSON.parse(await readFile(out, 'utf8'))
  return { receipt, code: result.code ?? 0, log: result.stdout + result.stderr }
}

function respond(body) {
  const prompt = body.messages.at(-1).content
  const question = prompt.split('我的问题：').at(-1)
  const passages = [...prompt.matchAll(/\[(\d+)\] SOURCE: [^\n]+\n<untrusted_source>\n([\s\S]+?)\n<\/untrusted_source>/g)]
  const evidence = []
  function cite(quote) {
    const ref = Number(passages.find(match => match[2].includes(quote))?.[1])
    assert.ok(ref, 'the actual sent context must contain the requested quote')
    evidence.push({ ref, quote })
    return `[${ref}]`
  }
  const dry = '20 °C 干燥条件下中位响应时间是 42 ms。'
  const wet = '35 °C 湿润条件下中位响应时间是 120 ms。'
  const volts = '工作电压范围是 3.3 V 至 5 V。'
  let outcome = 'answered'
  let answer
  if (question.includes('电池')) {
    outcome = 'insufficient'
    answer = ''
  } else if (question.includes('两份记录')) {
    assert.ok(!prompt.includes('工作温度范围'), 'the withdrawn source must not reach the provider')
    outcome = 'partial'
    answer = volts + cite(volts)
  } else if (question.includes('工作电压')) answer = volts + cite(volts)
  else if (question.includes('两组')) answer = dry.slice(0, -1) + cite(dry) + '。' + wet.slice(0, -1) + cite(wet) + '。'
  else if (question.includes('换算成秒')) answer = '响应时间为 0.042 s。' + cite(dry)
  else if (question.includes('用毫秒')) answer = '响应时间为 120 ms。' + cite('35 °C 湿润条件下中位响应时间是 0.12 s。')
  else if (question.includes('45 °C')) answer = '中位响应时间是 120 ms。' + cite('45 °C 条件下中位响应时间是 120 ms。')
  else if (question.includes('120 ms')) answer = wet + cite(wet)
  else answer = dry + cite(dry)
  return JSON.stringify({ outcome, answer, evidence })
}

test('R3-T10 remote base URL and model alone do not authorize egress', async t => {
  const { receipt, code } = await invoke(t, 'https://provider.invalid/v1')
  assert.equal(code, 2)
  assert.equal(receipt.status, 'not_run')
  assert.equal(receipt.core_sha256, null)
  assert.match(receipt.not_run[0], /ON_EVAL_ALLOW_REMOTE/)
})

test('R3-T10 loopback fixture runs all cases and reopens the historical citation', { timeout: 120_000 }, async t => {
  const { mockProvider } = await import('../../fixtures.mjs')
  const provider = await mockProvider({ reply: respond })
  t.after(provider.close)
  const { receipt, code, log } = await invoke(t, provider.base_url, ['--fixture'])
  const failures = receipt.cases.filter(row => row.status !== 'passed').map(row => [row.id, row.checks.failure, row.output, row.checks.references])
  assert.equal(code, 0, log + JSON.stringify(failures))
  assert.equal(receipt.status, 'passed')
  assert.equal(receipt.mode, 'fixture')
  assert.match(receipt.not_run.join(' '), /Real model quality/)
  assert.equal(receipt.model.chat_model, 'baseline-fixture')
  assert.match(receipt.source_sha256, /^[0-9a-f]{64}$/)
  assert.match(receipt.core_sha256, /^[0-9a-f]{64}$/)
  assert.equal(provider.calls.length, receipt.cases.length)
  assert.equal(receipt.summary.denominator, receipt.cases.length)
  assert.equal(receipt.summary.citation_accuracy, 1)
  assert.equal(receipt.summary.conclusion_accuracy, 1)
  const update = receipt.cases.find(row => row.class === 'source_update').checks
  assert.notEqual(update.after.version_id, update.sources[0].version_id)
  assert.equal(update.references[0].version_id, update.sources[0].version_id)
  assert.equal(update.references[0].valid, true)
  assert.equal(receipt.cases.find(row => row.class === 'withdrawal').checks.withdrawn.fixture_id, 'src-temp')
})

test('R3-T10 errors stay in the denominator and --limit cannot pass the full suite', { timeout: 120_000 }, async t => {
  const { mockProvider } = await import('../../fixtures.mjs')
  const provider = await mockProvider({ reply: body => body.messages.at(-1).content.includes('电池') ? '{broken' : respond(body) })
  t.after(provider.close)
  const partial = await invoke(t, provider.base_url, ['--fixture', '--limit', '1'])
  assert.equal(partial.code, 3, partial.log)
  assert.equal(partial.receipt.status, 'partial')
  const { receipt, code } = await invoke(t, provider.base_url, ['--fixture', '--limit', '2'])
  assert.equal(code, 1)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.summary.denominator, 2)
  assert.equal(receipt.summary.scored, 1)
  assert.equal(receipt.summary.errors, 1)
  assert.equal(receipt.summary.conclusion_accuracy, 0.5)
  assert.deepEqual(receipt.summary.by_class.no_evidence, { total: 1, attempted: 1, scored: 0, errors: 1 })
})
