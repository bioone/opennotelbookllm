// R3-T20 budget contract: chapter deck generation is a metered Studio action.
// It must reserve the shared notebook request slot before any model dispatch,
// publish the deck through the job ticket, and count exactly one request.
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'

const cardsPath = book => `/api/notebooks/${book.id}/learning-decks`
const mapsPath = book => `/api/notebooks/${book.id}/mind-maps`
const usagePath = book => `/api/notebooks/${book.id}/usage`

const chapter = '章节资料中有唯一标记 CHAPTER-1258。'.repeat(8)
const cardRange = { start_char: 0, end_char: Array.from(chapter).length }
const sampleCards = ['第一问', '第二问', '第三问'].map(prompt => ({
  prompt, answer: '唯一标记', citation: 'CHAPTER-1258',
}))

function reply(body) {
  const system = String(body.messages[0].content)
  if (system.includes('学习卡编辑')) return JSON.stringify({ cards: sampleCards })
  if (system.startsWith('Mind map generation.')) {
    const input = JSON.parse(body.messages.at(-1).content)
    const [first] = input.evidence
    return JSON.stringify({
      title: '预算对照', summary: '预算资料。', citations: [],
      children: [{
        title: '唯一标记', summary: '记录。',
        citations: [{ ref: first.ref, quote: first.excerpt }], children: [],
      }],
    })
  }
  throw new Error('unexpected generation prompt: ' + system.slice(0, 40))
}

async function fixture(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Deck budget fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'deck-budget-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '章节预算本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '章节', kind: 'text', content: chapter,
  })
  return { app, request, provider, book, source }
}

// A provider that keeps the first generation in flight until the test releases
// it, so cancel and process death both land between reservation and reply.
async function heldFixture(t, { jobConcurrency } = {}) {
  const previous = process.env.ON_JOB_CONCURRENCY
  if (jobConcurrency !== undefined) process.env.ON_JOB_CONCURRENCY = String(jobConcurrency)
  let app
  try {
    app = await startCore()
  } finally {
    if (previous === undefined) delete process.env.ON_JOB_CONCURRENCY
    else process.env.ON_JOB_CONCURRENCY = previous
  }
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let hold = true
  const provider = await mockProvider({ reply: async body => {
    if (hold) { hold = false; entered.resolve(); await release.promise }
    return reply(body)
  } })
  t.after(async () => { release.resolve(); await app.cleanup(); await provider.close() })
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Deck hold fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'deck-hold-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '取消预算本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '章节', kind: 'text', content: chapter,
  })
  return { app, request, provider, book, source, entered, release }
}

// A dispatched request must never leave the ledger empty or fabricate a zero.
// The provider reply either finished (real counters) or the future was dropped
// (unknown_remote), and only those two shapes are honest.
function assertHonestDispatch(dispatch, { allowCompleted = true } = {}) {
  assert.equal(dispatch.capability, 'chat')
  if (dispatch.status === 'completed') {
    assert.equal(allowCompleted, true, 'a killed request cannot claim a completed ledger row')
    assert.deepEqual([dispatch.input_tokens, dispatch.output_tokens], [100, 30])
    assert.equal(dispatch.usage_source, 'provider')
    return
  }
  assert.equal(dispatch.status, 'unknown_remote')
  assert.deepEqual([dispatch.input_tokens, dispatch.output_tokens], [null, null])
  assert.equal(dispatch.usage_source, 'unknown')
}

test('R3-T20: zero request limit rejects chapter generation before any dispatch', { timeout: 35_000 }, async t => {
  const { app, request, provider, book, source } = await fixture(t)
  await request('PATCH', usagePath(book), { request_limit: 0 })
  // The already-verified control entry shares the same cap.
  await assert.rejects(request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: '限制对照' }),
    error => error.status === 409 && error.code === 'usage_budget_exhausted')
  const before = provider.calls.length
  await assert.rejects(request('POST', cardsPath(book), {
    title: '生成卡组', generate: { source_id: source.id, ...cardRange },
  }), error => error.status === 409 && error.code === 'usage_budget_exhausted')
  assert.equal(provider.calls.length, before, 'the exhausted deck must not reach the model')
  const usage = await request('GET', usagePath(book))
  assert.deepEqual([usage.request_limit, usage.request_count], [0, 0])
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).decks.length, 0)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM learning_decks').get().n, 0, 'no deck row')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM learning_cards').get().n, 0, 'no card row')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM research_usage').get().n, 0, 'no billed request')
    assert.equal(db.prepare('SELECT COALESCE(SUM(remaining),0) AS n FROM research_usage_holds').get().n, 0, 'no hold')
  } finally { db.close() }
})

test('R3-T20: an available budget still generates once and retries idempotently', { timeout: 35_000 }, async t => {
  const { request, provider, book, source } = await fixture(t)
  const command = {
    title: '后台生成卡组', background: true, client_request_id: randomUUID(),
    generate: { source_id: source.id, ...cardRange },
  }
  const submitted = await request('POST', cardsPath(book), command)
  assert.ok(submitted.job_id, 'the deck generation must be admitted as a job')
  assert.equal(submitted.kind, 'learning_deck')
  const job = await waitForJob(request, await request('GET', `/api/jobs/${submitted.job_id}`))
  assert.equal(job.status, 'completed', job.error)
  assert.equal(job.result.result_ref.kind, 'learning_deck')
  const deck = await request('GET', `/api/learning-decks/${job.result.result_ref.id}`)
  assert.equal(deck.cards.length, 3)
  const ledger = await request('GET', `/api/jobs/${job.id}/usage`)
  assert.equal(ledger.request_count, 1)
  assert.deepEqual(
    [ledger.requests[0].capability, ledger.requests[0].input_tokens, ledger.requests[0].output_tokens],
    ['chat', 100, 30])
  assert.equal((await request('GET', usagePath(book))).request_count, 1)
  const calls = provider.calls.length
  const retry = await request('POST', cardsPath(book), command)
  assert.equal(retry.job_id, job.id, 'the same client request id must reuse the job')
  assert.deepEqual(retry.result_ref, job.result.result_ref)
  assert.equal(provider.calls.length, calls, 'a retry must not dispatch again')
  await assert.rejects(request('POST', cardsPath(book), { ...command, title: '另一标题' }), { status: 409 })
  assert.equal(provider.calls.length, calls)
})

test('R3-T20: a Studio map and a deck generation cannot spend the last slot twice', { timeout: 45_000 }, async t => {
  const { request, provider, book, source } = await fixture(t)
  await request('PATCH', usagePath(book), { request_limit: 1 })
  const raced = await Promise.allSettled([
    request('POST', mapsPath(book), { title: '预算对照', source_ids: [source.id] }),
    request('POST', cardsPath(book), { title: '预算出卡', generate: { source_id: source.id, ...cardRange } }),
  ])
  const won = raced.filter(row => row.status === 'fulfilled')
  const lost = raced.filter(row => row.status === 'rejected')
  assert.equal(won.length, 1, JSON.stringify(raced.map(row => row.status === 'fulfilled' ? 'ok' : row.reason?.code)))
  assert.equal(lost.length, 1)
  assert.equal(lost[0].reason.status, 409)
  assert.equal(lost[0].reason.code, 'usage_budget_exhausted')
  assert.equal(provider.calls.length, 1, 'one slot can buy at most one dispatch')
  const usage = await request('GET', usagePath(book))
  assert.deepEqual([usage.request_count, usage.reserved_requests], [1, 0])
})

test('R3-T20: a dispatched deck cancelled mid-request keeps honest usage and publishes nothing', { timeout: 45_000 }, async t => {
  // One execution slot makes the probe below a proof that the cancelled worker
  // has left the slot, so a late provider reply can no longer write either.
  const fx = await heldFixture(t, { jobConcurrency: 1 })
  const command = {
    title: '取消的卡组', background: true, client_request_id: randomUUID(),
    generate: { source_id: fx.source.id, ...cardRange },
  }
  const submitted = await fx.request('POST', cardsPath(fx.book), command)
  assert.ok(submitted.job_id, 'the deck generation must be admitted as a job')
  assert.equal(submitted.kind, 'learning_deck')
  await fx.entered.promise
  const running = await fx.request('GET', `/api/jobs/${submitted.job_id}`)
  assert.equal(running.status, 'running', 'the provider is in flight inside a running job')
  assert.equal(running.result, null)

  const cancelled = await fx.request('POST', `/api/jobs/${submitted.job_id}/cancel`, {})
  assert.equal(cancelled.status, 'cancelled')
  fx.release.resolve()

  // A generation in a second notebook proves the single execution slot was
  // released again, i.e. the cancelled worker settled before these assertions.
  const probe = await fx.request('POST', '/api/notebooks', { name: '槽位探针本' })
  const probeSource = await fx.request('POST', '/api/sources', {
    notebook_id: probe.id, title: '章节', kind: 'text', content: chapter,
  })
  const probeDeck = await fx.request('POST', cardsPath(probe), {
    title: '槽位探针', generate: { source_id: probeSource.id, ...cardRange },
  })
  assert.equal(probeDeck.cards.length, 3, 'the slot is free, so the cancelled worker has settled')
  assert.equal(fx.provider.calls.length, 2)

  const job = await fx.request('GET', `/api/jobs/${submitted.job_id}`)
  assert.equal(job.status, 'cancelled', 'the cancelled job never becomes completed or failed')
  assert.equal(job.result, null)
  const workspace = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
  assert.equal(workspace.decks.length, 0, 'no deck was published for the cancelled request')

  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM learning_decks WHERE notebook_id=?').get(fx.book.id).n, 0, 'no deck row')
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM learning_cards c
      JOIN learning_decks d ON d.id=c.deck_id WHERE d.notebook_id=?`).get(fx.book.id).n, 0, 'no card row')
    assert.equal(db.prepare('SELECT COALESCE(SUM(remaining),0) AS n FROM research_usage_holds').get().n, 0, 'no leftover hold')
  } finally { db.close() }

  const ledger = await fx.request('GET', `/api/jobs/${submitted.job_id}/usage`)
  assert.equal(ledger.request_count, 1, 'a real dispatch is never billed as zero requests')
  assertHonestDispatch(ledger.requests[0])
  const usage = await fx.request('GET', usagePath(fx.book))
  assert.equal(usage.request_count, 1)
  assert.equal(usage.reserved_requests, 0)

  // The same client request id reuses the cancelled job; a rejected retry and
  // a resubmission may neither dispatch nor publish a second deck.
  const calls = fx.provider.calls.length
  const again = await fx.request('POST', cardsPath(fx.book), command)
  assert.equal(again.job_id, submitted.job_id, 'the same client request id must reuse the cancelled job')
  assert.equal(again.status, 'cancelled')
  await assert.rejects(fx.request('POST', `/api/jobs/${submitted.job_id}/retry`, {}), { status: 409 })
  assert.equal(fx.provider.calls.length, calls, 'neither resubmission nor retry may dispatch again')
  assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)).decks.length, 0)
})

test('R3-T20: core termination during a deck request preserves unknown usage without replay', { timeout: 45_000 }, async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let hold = true
  const app = await startCore()
  const provider = await mockProvider({ reply: async body => {
    if (hold) { hold = false; entered.resolve(); await release.promise }
    return reply(body)
  } })
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', {
      name: 'Deck power fixture', kind: 'openai', base_url: provider.base_url,
      chat_model: 'deck-power-fixture', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: '断电预算本' })
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '章节', kind: 'text', content: chapter,
    })
    const command = {
      title: '断电的卡组', background: true, client_request_id: randomUUID(),
      generate: { source_id: source.id, ...cardRange },
    }
    const submitted = await request('POST', cardsPath(book), command)
    assert.ok(submitted.job_id, 'the deck generation must be admitted as a job')
    await entered.promise
    assert.equal((await request('GET', `/api/jobs/${submitted.job_id}`)).status, 'running')
    assert.equal((await request('GET', `/api/jobs/${submitted.job_id}/usage`)).request_count, 1,
      'the reservation is durable before the request is dispatched')

    const exited = once(app.core.child, 'exit')
    assert(app.core.child.kill('SIGKILL'))
    await exited
    release.resolve()

    reopened = await startCore(app.dataDir)
    const read = reopened.core.request.bind(reopened.core)
    const failed = await read('GET', `/api/jobs/${submitted.job_id}`)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.remote_state, 'unknown')
    assert.equal(failed.retryable, false)
    assert.equal(failed.resumable, false)
    assert.equal(failed.result, null)
    assert.match(failed.error, /远程请求结果未知，未自动重试/)
    const history = await read('GET', `/api/jobs/${submitted.job_id}/steps`)
    assert.equal(history.steps[0].state, 'unknown_remote')
    assert.equal(history.events.at(-1).kind, 'job_interrupted')

    const ledger = await read('GET', `/api/jobs/${submitted.job_id}/usage`)
    assert.equal(ledger.request_count, 1, 'the dispatched request survives the process death')
    assertHonestDispatch(ledger.requests[0], { allowCompleted: false })
    assert.equal((await read('GET', usagePath(book))).request_count, 1)
    assert.equal(provider.calls.length, 1, 'the interrupted job is not replayed')

    const workspace = await read('GET', `/api/notebooks/${book.id}/workspace`)
    assert.equal(workspace.decks.length, 0)
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM learning_decks WHERE notebook_id=?').get(book.id).n, 0, 'no deck row')
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM learning_cards c
        JOIN learning_decks d ON d.id=c.deck_id WHERE d.notebook_id=?`).get(book.id).n, 0, 'no card row')
      assert.equal(db.prepare('SELECT COALESCE(SUM(remaining),0) AS n FROM research_usage_holds').get().n, 0, 'no leftover hold')
    } finally { db.close() }

    // Restart neither replays the request nor invents a retry: the failed job
    // stays failed and the same key reuses it without a second dispatch.
    await assert.rejects(read('POST', `/api/jobs/${submitted.job_id}/retry`, {}), { status: 409 })
    await assert.rejects(read('POST', `/api/jobs/${submitted.job_id}/resume`, { confirm_unknown_remote: true }), { status: 409 })
    const again = await read('POST', cardsPath(book), command)
    assert.equal(again.job_id, submitted.job_id)
    assert.equal(again.status, 'failed')
    assert.equal(provider.calls.length, 1, 'no second deck generation and no double billing')
    assert.equal((await read('GET', `/api/notebooks/${book.id}/workspace`)).decks.length, 0)
  } finally {
    release.resolve()
    await reopened?.cleanup()
    await app.cleanup()
    await provider.close()
  }
})
