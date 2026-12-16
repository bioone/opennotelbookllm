import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { startCore, waitForJob } from '../fixtures.mjs'
import './studio-usage.mjs'

const answer = { blocks: [{ text: '样本记录已保存。', citations: [1] }], gaps: [] }

async function setup(t, respond) {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const calls = []
  const server = createServer(async (req, res) => {
    let text = ''
    req.setEncoding('utf8')
    for await (const chunk of req) text += chunk
    calls.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET') return res.end(JSON.stringify({ query: { pages: [] } }))
    const data = await respond(JSON.parse(text), calls.length)
    res.end(JSON.stringify(data))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  await request('POST', '/api/providers', {
    name: 'Usage fixture', kind: 'openai', chat_model: 'usage-test',
    base_url: base + '/v1', api_key: 'test-secret-not-for-ledger', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '用量测试' })
  await request('POST', '/api/sources', { notebook_id: book.id, title: '测试', content: '样本记录已保存。' })
  const path = `/api/notebooks/${book.id}`
  const total = () => request('GET', path + '/usage')
  const limit = request_limit => request('PATCH', path + '/usage', { request_limit })
  const details = id => request('GET', `/api/jobs/${id}/usage`)
  const start = async (fields = {}) => {
    const response = await request('POST', path + '/research-reports', {
      background: true, question: 'PRIVATE_QUERY 样本记录如何？', budget: 1,
      search_base_url: base + '/api.php', ...fields,
    })
    // R4-T07: admission answers as soon as the task is durable; the shared
    // slot is taken by the runner afterwards, so the receipt is `queued`.
    assert.equal(response.status, 'queued')
    return { id: response.job_id, status: response.status }
  }
  return { app, book, request, calls, total, limit, details, start }
}
const message = (report, usage) => ({ choices: [{ message: { content: JSON.stringify(report) } }], usage })

test('T29 shared research quota reserves a slot before dispatch, survives restart and never stores prompts', async t => {
  const fx = await setup(t, () => message(answer, { prompt_tokens: 31, completion_tokens: 8 }))
  assert.equal((await fx.total()).request_limit, null)
  assert.equal((await fx.limit(1)).request_limit, 1)
  const runs = await Promise.all([fx.start(), fx.start()])
  const results = await Promise.all(runs.map(job => waitForJob(fx.request, job)))
  assert.deepEqual(results.map(row => row.status).sort(), ['completed', 'failed'])
  assert.equal(fx.calls.length, 1)
  const ledger = await fx.details(results.find(row => row.status === 'completed').id)
  assert.equal(ledger.request_limit, 3)
  assert.equal(ledger.request_count, 1)
  assert.equal(ledger.requests[0].step_key, 'synthesis:0')
  assert.equal(ledger.requests[0].model, 'usage-test')
  assert.equal(ledger.requests[0].usage_source, 'provider')
  assert.equal(ledger.estimated, false)
  assert.equal(ledger.cost, null)
  assert.doesNotMatch(JSON.stringify(ledger), /PRIVATE_QUERY|样本记录|test-secret-not-for-ledger|127\.0\.0\.1/)
  const total = await fx.total()
  assert.deepEqual([total.input_tokens, total.output_tokens, total.request_count], [31, 8, 1])
  await fx.app.core.stop()
  const resumed = await startCore(fx.app.dataDir)
  try {
    assert.deepEqual(await resumed.core.request('GET', `/api/notebooks/${fx.book.id}/usage`), total)
  } finally { await resumed.cleanup() }
})

test('T29 missing or partial provider usage is marked, live search counted, replay and invalid limits excluded', async t => {
  const first = { ...answer, gaps: [{ kind: 'unsupported', text: '温度条件' }] }
  const fx = await setup(t, (_, count) => count === 1 ? message(first) : message(first, { prompt_tokens: 40 }))
  await assert.rejects(fx.limit(-1))
  await assert.rejects(fx.limit(1.2))
  await assert.rejects(fx.limit(undefined))
  const done = await waitForJob(fx.request, await fx.start())
  assert.equal(done.status, 'completed', done.error)
  const usage = await fx.details(done.id)
  assert.deepEqual([usage.request_count, usage.search_requests, usage.chat_requests], [2, 1, 1])
  assert.equal(usage.estimated, true)
  assert.ok(usage.input_tokens > 0 && usage.output_tokens > 0)
  assert.equal(usage.requests[0].usage_source, 'estimated')
  const replay = await waitForJob(fx.request, await fx.start({ recording: { id: 'offline', queries: [{ q: '温度条件', hits: [] }] }, search_base_url: undefined }))
  assert.equal(replay.status, 'completed', replay.error)
  const second = await fx.details(replay.id)
  assert.equal(second.request_count, 1)
  assert.equal(second.requests[0].usage_source, 'mixed')
  assert.equal(second.input_tokens, 40)
  assert.ok(second.output_tokens > 0)
  assert.equal((await fx.limit(null)).request_limit, null)
})

test('T29 a rejected provider reply consumes one request with unknown tokens and cost', async t => {
  const fx = await setup(t, () => ({ malformed: true }))
  const done = await waitForJob(fx.request, await fx.start())
  assert.equal(done.status, 'failed')
  const usage = await fx.details(done.id)
  assert.equal(usage.request_count, 1)
  assert.equal(usage.unknown_requests, 1)
  assert.deepEqual([usage.input_tokens, usage.output_tokens, usage.cost], [null, null, null])
})

test('T29 cancelling an in-flight call keeps the reservation and its unknown cost', { timeout: 20_000 }, async t => {
  const reached = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fx = await setup(t, async () => {
    reached.resolve()
    await release.promise
    return message(answer)
  })
  await fx.limit(1)
  const { id } = await fx.start()
  try {
    await reached.promise
    assert.equal((await fx.details(id)).requests[0].status, 'pending')
    const cancelled = await fx.request('POST', '/api/jobs/' + id + '/cancel', {})
    assert.equal(cancelled.status, 'cancelled')
    const pending = await fx.details(id)
    assert.equal(pending.requests[0].status, 'unknown_remote')
    assert.equal(pending.unknown_requests, 1)
    assert.deepEqual([pending.input_tokens, pending.output_tokens, pending.cost], [null, null, null])
    const next = await waitForJob(fx.request, await fx.start())
    assert.equal(next.status, 'failed')
    assert.equal(fx.calls.length, 1)
  } finally { release.resolve() }
})

test('T29 a cap reached after synthesis saves the supported part without sending search', async t => {
  const fx = await setup(t, () => message({ ...answer, gaps: [{ kind: 'unsupported', text: '温度条件' }] }))
  await fx.limit(1)
  const done = await waitForJob(fx.request, await fx.start())
  assert.equal(done.status, 'completed', done.error)
  const report = await fx.request('GET', '/api/research-reports/' + done.id)
  assert.equal(report.stop_reason, 'usage_budget_exhausted')
  assert.equal(report.blocks.length, 1)
  assert.equal(report.unresolved.length, 1)
  assert.equal(fx.calls.length, 1)
  assert.equal((await fx.total()).search_requests, 0)
})

test('T29 interrupted requests stay unknown across restart without refund or replay', { timeout: 25_000 }, async t => {
  const reached = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fx = await setup(t, async () => {
    reached.resolve()
    await release.promise
    return message(answer)
  })
  await fx.limit(1)
  const { id } = await fx.start()
  let resumed
  try {
    await reached.promise
    await fx.app.core.stop()
    resumed = await startCore(fx.app.dataDir)
    const ledger = await resumed.core.request('GET', '/api/jobs/' + id + '/usage')
    assert.equal(ledger.request_count, 1)
    assert.equal(ledger.requests[0].status, 'unknown_remote')
    assert.deepEqual([ledger.input_tokens, ledger.output_tokens, ledger.cost], [null, null, null])
    const total = await resumed.core.request('GET', '/api/notebooks/' + fx.book.id + '/usage')
    assert.deepEqual([total.request_limit, total.request_count, total.unknown_requests], [1, 1, 1])
    assert.equal(fx.calls.length, 1)
  } finally {
    release.resolve()
    await resumed?.cleanup()
  }
})
