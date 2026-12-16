// R4-T07 (joint R3-T13 / R3-T29 / R3-T26): the configured concurrency caps
// simultaneous remote work, the same idempotency key is a promise about the
// same request (a changed selection conflicts instead of inheriting the old
// result), and the effective output limit sent on the wire is the one the
// ledger records.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

// The core reads this at startup. Every test in this file runs with one slot.
process.env.ON_JOB_CONCURRENCY = '1'

const SOURCE_A = '20 °C 干燥条件下中位响应时间 80 ms。'
const SOURCE_B = '对照条件下中位响应时间 90 ms。'

async function providerWith(reply) {
  return mockProvider({ reply })
}

async function configuredCore(provider) {
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-07 mock', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-07 工程' })
  const base = `/api/notebooks/${book.id}`
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Paper A', kind: 'text', content: SOURCE_A,
  })
  return { app, request, base, source }
}

function reportAnswer() {
  return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [] })
}

test('R4-T07: concurrency 1 queues parallel reports and never runs two remote calls at once', { timeout: 60_000 }, async () => {
  let active = 0
  let peak = 0
  const provider = await providerWith(async () => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 60))
    active -= 1
    return reportAnswer()
  })
  const { app, request, base } = await configuredCore(provider)
  try {
    const admitted = await Promise.all(Array.from({ length: 3 }, () => request('POST', `${base}/research-reports`, {
      question: '干燥条件下中位响应时间是多少？', budget: 1, background: true, client_request_id: randomUUID(),
    })))
    // Admission answers immediately; the waiting tasks are visibly queued.
    assert.deepEqual(admitted.map(job => job.status), ['queued', 'queued', 'queued'])
    const finals = await Promise.all(admitted.map(async job => waitForJob(request, await request('GET', `/api/jobs/${job.job_id}`))))
    assert.deepEqual(finals.map(job => job.status), ['completed', 'completed', 'completed'])
    assert.equal(peak, 1)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T07: the same idempotency key returns one digest job and a changed selection is a conflict', { timeout: 60_000 }, async () => {
  const provider = await providerWith(async () => reportAnswer())
  const { app, request, base, source } = await configuredCore(provider)
  try {
    const other = await request('POST', '/api/sources', {
      notebook_id: base.split('/').pop(), title: 'Paper B', kind: 'text', content: SOURCE_B,
    })
    const key = randomUUID()
    const first = await request('POST', `${base}/digest-job`, { idempotency_key: key, source_ids: [source.id, other.id] })
    // The same selection in another order is the same request.
    const same = await request('POST', `${base}/digest-job`, { idempotency_key: key, source_ids: [other.id, source.id] })
    assert.equal(same.id, first.id)
    assert.equal((await waitForJob(request, first)).status, 'completed')
    const callsAfterRun = provider.calls.length
    // A changed selection must not silently inherit the first result.
    await assert.rejects(
      request('POST', `${base}/digest-job`, { idempotency_key: key, source_ids: [source.id] }),
      { status: 409 },
    )
    assert.equal(provider.calls.length, callsAfterRun, 'a conflicted duplicate never reaches the provider')
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T07: the effective output limit is sent on the request and recorded in the ledger', { timeout: 60_000 }, async () => {
  const provider = await providerWith(async () => [
    '## 结论',
    '本实验测得延迟 42 ms。[1] 只测了一台设备。',
    '',
    '## 局限',
    '只测了一台设备，不能外推。[1]',
  ].join('\n'))
  const { app, request, base, source } = await configuredCore(provider)
  try {
    // The artifact report path asks for a source summary first; that first
    // call is where the intake probe saw an unsent limit next to a ledger 8192.
    const ack = await request('POST', `${base}/artifacts`, {
      background: true, client_request_id: randomUUID(), source_ids: [source.id], kind: 'report',
    })
    const job = await waitForJob(request, await request('GET', `/api/jobs/${ack.job_id}`))
    assert.equal(job.status, 'completed', job.error)
    const chat = provider.calls.filter(call => call.path.endsWith('/chat/completions'))
    assert.ok(chat.length >= 1)
    // Every chat request must carry the limit the ledger recorded; the probe's
    // defect was a call that sent none while the ledger claimed 8192.
    for (const call of chat) {
      const requestLimit = call.body.max_tokens ?? call.body.max_completion_tokens
      assert.ok(Number.isInteger(requestLimit) && requestLimit > 0, 'every adapter call actually sends an output limit')
    }
    const usage = await request('GET', `/api/jobs/${ack.job_id}/usage`)
    const chatRows = usage.requests.filter(row => row.capability === 'chat')
    assert.equal(chatRows.length, chat.length)
    for (const [index, row] of chatRows.entries()) {
      const requestLimit = chat[index].body.max_tokens ?? chat[index].body.max_completion_tokens
      assert.equal(row.output_limit, requestLimit)
      assert.equal(row.usage_source === 'unknown', false)
    }
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T07: cancelling a queued report never dispatches it once a slot frees', { timeout: 60_000 }, async () => {
  const gate = Promise.withResolvers()
  let firstStarted
  const started = new Promise(resolve => { firstStarted = resolve })
  let hold = true
  const provider = await providerWith(async () => {
    if (hold) {
      hold = false
      firstStarted()
      await gate.promise
    }
    return reportAnswer()
  })
  const { app, request, base } = await configuredCore(provider)
  try {
    const running = await request('POST', `${base}/research-reports`, {
      question: '第一问：响应时间是多少？', budget: 1, background: true, client_request_id: randomUUID(),
    })
    await started
    const queued = await request('POST', `${base}/research-reports`, {
      question: '第二问：响应时间是多少？', budget: 1, background: true, client_request_id: randomUUID(),
    })
    assert.equal(queued.status, 'queued')
    const cancelled = await request('POST', `/api/jobs/${queued.job_id}/cancel`, {})
    assert.equal(cancelled.status, 'cancelled')
    gate.resolve()
    assert.equal((await waitForJob(request, await request('GET', `/api/jobs/${running.job_id}`))).status, 'completed')
    assert.equal((await request('GET', `/api/jobs/${queued.job_id}`)).status, 'cancelled')
    const chat = provider.calls.filter(call => call.path.endsWith('/chat/completions'))
    assert.equal(chat.length, 1, 'the cancelled queued task never dispatched')
  } finally {
    gate.resolve()
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T07: a Studio job shares the same slot pool as deep research', { timeout: 60_000 }, async () => {
  const gate = Promise.withResolvers()
  let reportStarted
  const started = new Promise(resolve => { reportStarted = resolve })
  let hold = true
  let outlineCalls = 0
  const provider = await providerWith(async body => {
    const system = String(body.messages[0].content)
    if (system.startsWith('你是播客提纲编辑')) {
      outlineCalls += 1
      return '## 提纲\n讨论响应时间。'
    }
    if (hold) {
      hold = false
      reportStarted()
      await gate.promise
    }
    return reportAnswer()
  })
  const { app, request, base } = await configuredCore(provider)
  try {
    await request('POST', `${base}/research-reports`, {
      question: '干燥条件下中位响应时间是多少？', budget: 1, background: true, client_request_id: randomUUID(),
    })
    await started
    let outlineDone = false
    const outline = request('POST', `${base}/podcasts`, {
      title: '共享槽位', briefing: '只讨论响应时间这一条事实。', speaker_ids: ['speaker-host'],
    }).then(value => { outlineDone = true; return value })
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(outlineCalls, 0, 'the Studio job waits for the shared slot')
    assert.equal(outlineDone, false)
    gate.resolve()
    const episode = await outline
    assert.equal(episode.status, 'outlined')
    assert.equal(outlineCalls, 1)
  } finally {
    gate.resolve()
    await provider.close()
    await app.cleanup()
  }
})
