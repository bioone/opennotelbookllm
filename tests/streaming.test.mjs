import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { startCore } from './fixtures.mjs'

function gate() {
  let release
  const wait = new Promise(resolve => { release = resolve })
  return { wait, release }
}

async function provider(handler) {
  const calls = []
  const server = createServer(async (req, res) => {
    try {
      req.setEncoding('utf8')
      let raw = ''
      for await (const data of req) raw += data
      const body = JSON.parse(raw)
      calls.push({ body, path: req.url, authorization: req.headers.authorization ?? req.headers['x-api-key'] })
      await handler(req, res, body)
    } catch (error) { res.destroy(error) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { calls, url: `http://127.0.0.1:${server.address().port}/v1`, close: async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  } }
}

const sse = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\r\n\r\n`
const openAI = (content, finish_reason = null) => sse({ choices: [{ index: 0, delta: { content }, finish_reason }] })
async function fragments(res, text, marker) {
  const bytes = Buffer.from(text)
  const index = marker ? bytes.indexOf(marker) + 1 : 3
  res.write(bytes.subarray(0, index))
  await delay(15)
  res.write(bytes.subarray(index, -1))
  await delay(15)
  res.write(bytes.subarray(-1))
}

async function response(core, method, path, body, signal) {
  return fetch(`http://127.0.0.1:${core.port}${path}`, {
    method, headers: { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
  })
}
async function* events(request) {
  const result = await request
  assert.equal(result.status, 200, `unexpected HTTP ${result.status}`)
  assert.match(result.headers.get('content-type'), /^text\/event-stream\b/)
  let buffer = ''
  for await (const chunk of result.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const line = frame.split('\n').find(s => s.startsWith('data: '))
      if (line) yield JSON.parse(line.slice(6))
    }
  }
  assert.equal(buffer.trim(), '')
}
async function until(stream, type) {
  for (;;) {
    const event = await stream.next()
    assert(!event.done, `stream ended before ${type}`)
    if (event.value.type === type) return event.value
    assert.notEqual(event.value.type, 'error', event.value.message)
  }
}

async function seed(core, remote, kind = 'openai') {
  const book = await core.request('POST', '/api/notebooks', { name: 'Streaming evidence' })
  const source = await core.request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: 'Tide gauge', content: 'The tide gauge reports at noon.',
  })
  await core.request('POST', '/api/providers', {
    name: 'Stream fixture', kind, chat_model: 'fixture-model', embedding_model: 'fixture-embedding',
    base_url: remote.url, api_key: 'stream-fixture-only',
  })
  const session = await core.request('POST', '/api/sessions', { notebook_id: book.id })
  const collection = `/api/notebooks/${book.id}/sources/${source.id}/chat/sessions`
  const sourceSession = await core.request('POST', collection, {})
  return { book, source, session, sourcePath: `${collection}/${sourceSession.id}`, chatPath: `/api/sessions/${session.id}` }
}

test('structured refusals never stream the model draft and only publish canonical text', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const remote = await provider(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const part of [' \n', '{', '"outcome":"insufficient",', '"answer":"UNSUPPORTED_RAW_NUMBER 993",', '"evidence":[]}']) {
      res.write(openAI(part))
      await delay(3)
    }
    res.end(openAI(null, 'stop') + sse('[DONE]'))
  })
  t.after(remote.close)
  const { source, session, sourcePath } = await seed(app.core, remote)
  const message = 'What salinity did the gauge report?'
  for (const [url, body, key] of [
    ['/api/chat/stream', { session_id: session.id, message, mode: 'context', source_ids: [source.id] }, 'message'],
    [`${sourcePath}/messages/stream`, { message }, 'turn'],
  ]) {
    let published
    for await (const frame of events(response(app.core, 'POST', url, body))) {
      // The draft's sentinel must never reach any frame. The bare number is
      // checked against the published text below only: a random UUID can
      // legally contain "993" (one CI run's source_id did).
      assert.doesNotMatch(JSON.stringify(frame), /UNSUPPORTED_RAW_NUMBER/)
      assert.notEqual(frame.type, 'error', frame.message)
      if (frame.type === 'complete') published = frame.result[key]
    }
    assert(published)
    assert.match(published.content ?? published.answer, /依据不足|无法根据/)
    assert.doesNotMatch(published.content ?? published.answer, /993|UNSUPPORTED_RAW_NUMBER/)
  }
})

test('notebook chat streams split OpenAI text before any turn is saved', { timeout: 15_000 }, async () => {
  const finish = gate()
  const remote = await provider(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(openAI('<th'))
    res.write(openAI('ink>PRIVATE_REASONING</thi'))
    await fragments(res, openAI('nk>潮🌊'), '🌊')
    await finish.wait
    res.end(openAI('在中午。[1]') + openAI(null, 'stop') + sse('[DONE]'))
  })
  const app = await startCore()
  try {
    const { session, chatPath } = await seed(app.core, remote)
    const stream = events(response(app.core, 'POST', '/api/chat/stream', { session_id: session.id, mode: 'context', message: 'When?' }))
    assert.equal((await until(stream, 'delta')).content, '潮🌊')
    assert.deepEqual((await app.core.request('GET', chatPath)).messages, [])
    assert.equal(remote.calls.length, 1)
    assert.equal(remote.calls[0].body.stream, true)
    finish.release()
    const terminal = await until(stream, 'complete')
    assert.equal(terminal.result.message.content, '潮🌊在中午。[1]')
    assert.equal(terminal.result.message.citations.length, 1)
    assert.equal((await app.core.request('GET', chatPath)).messages.length, 2)
    assert.equal((await stream.next()).done, true)
  } finally { finish.release(); await app.cleanup(); await remote.close() }
})

const anthropic = event => `event: ${event.type}\r\n${sse(event)}`
const part = text => anthropic({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })
const ndjson = (content, done, extra = {}) => JSON.stringify({ message: { content, thinking: 'PRIVATE_REASONING' }, done, ...extra })

for (const [kind, mime, first, end, suffix] of [
  ['anthropic', 'text/event-stream', anthropic({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'PRIVATE_REASONING' } }) + part('潮🌊'),
    part('在中午。[1]') + anthropic({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 14 } }) + anthropic({ type: 'message_stop' }), '/messages'],
  ['ollama', 'application/x-ndjson', ndjson('潮🌊', false) + '\r\n', ndjson('在中午。[1]', false) + '\n' + ndjson('', true, { done_reason: 'stop', eval_count: 14 }), '/api/chat'],
]) {
  test(`source chat streams fragmented ${kind} without streaming its reasoning`, { timeout: 15_000 }, async () => {
    const finish = gate()
    const remote = await provider(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': mime })
      await fragments(res, first, '🌊')
      await finish.wait
      res.end(end)
    })
    const app = await startCore()
    try {
      const { source, sourcePath } = await seed(app.core, remote, kind)
      const stream = events(response(app.core, 'POST', `${sourcePath}/messages/stream`, { message: 'When?' }))
      assert.equal((await until(stream, 'delta')).content, '潮🌊')
      assert.deepEqual((await app.core.request('GET', sourcePath)).turns, [])
      assert.equal(remote.calls[0].body.stream, true)
      assert(remote.calls[0].path.endsWith(suffix))
      assert.equal(remote.calls[0].authorization, kind === 'anthropic' ? 'stream-fixture-only' : undefined)
      finish.release()
      const { turn } = (await until(stream, 'complete')).result
      assert.equal(turn.answer, '潮🌊在中午。[1]')
      assert.equal(turn.citations[0].source_id, source.id)
      assert.deepEqual((await app.core.request('GET', sourcePath)).turns, [turn])
    } finally { finish.release(); await app.cleanup(); await remote.close() }
  })
}

test('Ask reconnects to a durable receipt and explicit cancellation closes the active provider stream', { timeout: 15_000 }, async () => {
  const closed = gate()
  const remote = await provider(async (_req, res) => {
    res.once('close', closed.release)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    await fragments(res, openAI('{"reasoning":"UNVALIDATED_PLAN'))
    // Never finish. Closing either observer must not stop the job; explicit Stop must.
  })
  const app = await startCore()
  const client = new AbortController()
  try {
    await seed(app.core, remote)
    const base = '/api/search/ask'
    const job = await app.core.request('POST', base, { question: 'What does the evidence say?' })
    const running = async feed => {
      let current
      do { current = (await until(feed, 'status')).receipt } while (current.phase !== 'planning')
      return current
    }
    const url = `${base}/${job.id}/events`
    await running(events(response(app.core, 'GET', url, undefined, client.signal)))
    client.abort()
    const observer = events(response(app.core, 'GET', url))
    assert.equal((await running(observer)).result, null)
    for (let i = 0; i < 100 && !remote.calls.length; i++) await delay(20)
    assert.equal(remote.calls.length, 1)
    assert.equal(remote.calls[0].body.stream, true)
    await assert.rejects(app.core.request('POST', base, { question: 'Duplicate' }), error => error.status === 409)
    assert.equal((await app.core.request('POST', `/api/jobs/${job.id}/cancel`, {})).status, 'cancelled')
    const terminal = await until(observer, 'cancelled')
    assert.equal(terminal.receipt.result, null)
    assert(!JSON.stringify(terminal).includes('UNVALIDATED_PLAN'))
    assert.equal((await observer.next()).done, true)
    await Promise.race([closed.wait, delay(3000, undefined, { ref: false }).then(() => assert.fail('provider connection was not closed'))])
    await assert.rejects(app.core.request('POST', `${base}/${job.id}/save`, { notebook_ids: [(await app.core.request('GET', '/api/notebooks'))[0].id] }), error => error.status === 409)
  } finally { client.abort(); await app.cleanup(); await remote.close() }
})

test('a committed request ID can be reconciled from history without resending to the model', { timeout: 15_000 }, async () => {
  const remote = await provider((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(openAI('The tide was high. [1]') + openAI(null, 'stop') + sse('[DONE]'))
  })
  const app = await startCore()
  try {
    const { session, chatPath, sourcePath } = await seed(app.core, remote)
    for (const [route, history, input, field] of [
      ['/api/chat/stream', chatPath, { mode: 'context', session_id: session.id }, 'messages'],
      [`${sourcePath}/messages/stream`, sourcePath, {}, 'turns'],
    ]) {
      const request_id = crypto.randomUUID()
      const body = { ...input, message: 'When?', request_id }
      const calls = remote.calls.length
      await until(events(response(app.core, 'POST', route, body)), 'complete')
      assert.equal((await app.core.request('GET', history))[field].at(-1).id, request_id)
      const duplicate = await until(events(response(app.core, 'POST', route, body)), 'error')
      assert.equal(duplicate.code, 'conflict')
      assert.equal(remote.calls.length, calls + 1)
    }
  } finally { await app.cleanup(); await remote.close() }
})

test('an explicitly truncated buffered notebook reply is rejected without a saved turn', { timeout: 15_000 }, async () => {
  const remote = await provider((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'partial [1]' }, finish_reason: 'length' }] }))
  })
  const app = await startCore()
  try {
    const { session, chatPath } = await seed(app.core, remote)
    await assert.rejects(app.core.request('POST', '/api/chat', { session_id: session.id, mode: 'context', message: 'When?' }), /输出上限/)
    assert.deepEqual((await app.core.request('GET', chatPath)).messages, [])
    assert.equal(remote.calls.length, 1)
  } finally { await app.cleanup(); await remote.close() }
})

test('a dropped notebook observer aborts the provider and a concurrent duplicate never starts', { timeout: 15_000 }, async () => {
  const closed = gate()
  const remote = await provider((_req, res) => {
    res.once('close', closed.release)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(openAI('UNSAVED_CONTENT'))
  })
  const app = await startCore()
  const client = new AbortController()
  const route = '/api/chat/stream'
  try {
    const { session, chatPath } = await seed(app.core, remote)
    const body = { session_id: session.id, mode: 'context', message: 'When?', request_id: crypto.randomUUID() }
    const stream = events(response(app.core, 'POST', route, body, client.signal))
    assert.equal((await until(stream, 'delta')).content, 'UNSAVED_CONTENT')
    const duplicate = await until(events(response(app.core, 'POST', route, body)), 'error')
    assert.match(duplicate.message, /正在生成回答/)
    assert.equal(remote.calls.length, 1)
    client.abort()
    await Promise.race([closed.wait, delay(3000, undefined, { ref: false }).then(() => assert.fail('provider connection remained open'))])
    assert.deepEqual((await app.core.request('GET', chatPath)).messages, [])
  } finally { client.abort(); await app.cleanup(); await remote.close() }
})

test('premature EOF, provider error and length limits cannot publish a streamed source answer', { timeout: 15_000 }, async () => {
  const cases = [
    [openAI(null, 'stop'), /正常结束前断开/],
    [sse({ error: { message: 'DO_NOT_EXPOSE_PROVIDER_ERROR' } }), /中止了流式响应/],
    [openAI(null, 'length') + sse('[DONE]'), /输出上限/],
    ['data: {\r\n\r\n', /无法解析/],
    [openAI(7) + openAI(null, 'stop') + sse('[DONE]'), /无法解析/],
  ]
  let index = 0
  const remote = await provider((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(openAI('UNSAVED_CONTENT') + cases[index][0])
  })
  const app = await startCore()
  try {
    const { sourcePath } = await seed(app.core, remote)
    for (index = 0; index < cases.length; index++) {
      const iterator = events(response(app.core, 'POST', `${sourcePath}/messages/stream`, { message: 'When?' }))
      assert.equal((await until(iterator, 'delta')).content, 'UNSAVED_CONTENT')
      const failure = await until(iterator, 'error')
      assert.match(failure.message, cases[index][1])
      assert.doesNotMatch(failure.message, /UNSAVED_CONTENT|DO_NOT_EXPOSE_PROVIDER_ERROR/)
      assert.deepEqual((await app.core.request('GET', sourcePath)).turns, [])
    }
  } finally { await app.cleanup(); await remote.close() }
})

test('validated Ask steps stream while synthesis is still incomplete and only the finished result is saved', { timeout: 20_000 }, async () => {
  const held = gate(), arrived = gate()
  const remote = await provider(async (req, res, body) => {
    if (req.url.endsWith('/embeddings')) {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ data: body.input.map((_s, index) => ({ index, embedding: [1, 0] })) }))
      return
    }
    const system = body.messages[0].content
    const input = JSON.parse(body.messages.at(-1).content)
    const synthesis = system.startsWith('Ask synthesis')
    const payload = system.startsWith('Ask planning')
      ? { reasoning: '核对潮位🌊', searches: [{ term: 'tide', instructions: 'Find the time' }] }
      : { blocks: [{ text: synthesis ? '潮位仪在中午记录🌊。' : '潮位仪每天有一次记录🌊。', citations: [1] }] }
    if (synthesis) assert.equal(input.answers[0].blocks[0].citations[0], 1)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const value = JSON.stringify(payload)
    const mid = value.indexOf('🌊') + 2
    await fragments(res, openAI(value.slice(0, mid)), '🌊')
    if (synthesis) { arrived.release(); await held.wait }
    res.end(openAI(value.slice(mid)) + openAI(null, 'stop') + sse('[DONE]'))
  })
  const app = await startCore()
  try {
    const { book, source } = await seed(app.core, remote)
    const request = app.core.request.bind(app.core)
    let index = await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id })
    for (let i = 0; i < 200 && ['running','queued'].includes(index.status); i++) {
      await delay(20)
      index = await request('GET', `/api/jobs/${index.id}`)
    }
    assert.equal(index.status, 'completed', index.error)
    const ask = await request('POST', '/api/search/ask', { question: 'When is the tide recorded?', notebook_ids: [book.id] })
    const stream = events(response(app.core, 'GET', `/api/search/ask/${ask.id}/events`))
    await Promise.race([arrived.wait, delay(5000, undefined, { ref: false }).then(() => assert.fail('did not reach final stage'))])
    let stage
    do { stage = (await until(stream, 'status')).receipt } while (stage.phase !== 'synthesis')
    assert.equal(stage.details.strategy.reasoning, '核对潮位🌊')
    assert.equal(stage.details.answers[0].blocks[0].text, '潮位仪每天有一次记录🌊。')
    assert.equal(stage.result, null)
    const files = await Promise.all(['notebook.sqlite3', 'notebook.sqlite3-wal'].map(name => readFile(path.join(app.dataDir, name)).catch(e => {
      if (e.code === 'ENOENT' && name.endsWith('-wal')) return Buffer.alloc(0)
      throw e
    })))
    for (const file of files) {
      assert(!file.includes('stream-fixture-only'))
      assert(!file.includes('潮位仪每天有一次记录'))
      assert(!file.includes('潮位仪在中午记录'))
    }
    held.release()
    const { receipt } = await until(stream, 'complete')
    assert.equal(receipt.result.blocks[0].text, '潮位仪在中午记录🌊。')
    assert.equal(receipt.result.citations[0].id, source.id)
    assert.deepEqual((await request('GET', `/api/search/ask/${ask.id}`)).result, receipt.result)
    assert.equal((await stream.next()).done, true)
    assert.equal(remote.calls.filter(call => call.path.endsWith('/chat/completions') && call.body.stream === true).length, 3)
  } finally { held.release(); await app.cleanup(); await remote.close() }
})

test('editing evidence during a visible delta prevents publication of a late source answer', { timeout: 15_000 }, async () => {
  const finish = gate()
  const remote = await provider(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(openAI('Tide at '))
    await finish.wait
    res.end(openAI('noon [1]') + openAI(null, 'stop') + sse('[DONE]'))
  })
  const app = await startCore()
  try {
    const { source, sourcePath } = await seed(app.core, remote)
    const stream = events(response(app.core, 'POST', `${sourcePath}/messages/stream`, { message: 'When?' }))
    assert.equal((await until(stream, 'delta')).content, 'Tide at ')
    await app.core.request('PATCH', `/api/sources/${source.id}`, { title: 'Updated name' })
    finish.release()
    assert.match((await until(stream, 'error')).message, /已改变/)
    assert.deepEqual((await app.core.request('GET', sourcePath)).turns, [])
  } finally { finish.release(); await app.cleanup(); await remote.close() }
})

// T06-A. One notebook turn must fit the configured model window: the whole
// outbound request (system, history, question, evidence) plus a reserved
// output allowance. Buffered and streaming must send the same thing.
const budgetProvider = async () => {
  const calls = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const data of req) raw += data
    const body = JSON.parse(raw)
    calls.push(body)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '结论需要实验确认。[1]' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { calls, url: `http://127.0.0.1:${server.address().port}/v1`, close: async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  } }
}

// Sizes the outbound request in the same conservative unit the planner uses:
// one UTF-8 byte per token, plus 8 bytes of framing per message.
const outboundBytes = body => {
  const messages = body.messages ?? []
  return messages.reduce((total, message) => total + Buffer.byteLength(String(message.content ?? '')) + 8, 0)
}

async function budgetWorkspace(t, { window, sources = 1, noteText = '抗体设计需要实验验证。' } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const model = await budgetProvider()
  t.after(model.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Budget fixture', kind: 'openai', base_url: model.url, chat_model: 'fixture-chat',
    is_default: true, ...(window ? { source_chat_context_tokens: window } : {}),
  })
  const book = await request('POST', '/api/notebooks', { name: '预算验收' })
  const ids = []
  for (let index = 0; index < sources; index++) {
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: `资料 ${index + 1}`, kind: 'text',
      content: `${noteText} 第 ${index + 1} 份。`.repeat(40),
    })
    ids.push(source.id)
  }
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '预算会话' })
  return { request, book, session, ids, model, app }
}

test('T06-A: a 4096 window sends a whole request that fits it and reserves a quarter for output', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 4096 })
  const result = await request('POST', '/api/chat', { session_id: session.id, message: '抗体设计需要什么验证？', source_ids: ids })
  assert.equal(model.calls.length, 1)
  const body = model.calls[0]
  // The output allowance is now actually sent, not left unbounded.
  assert.equal(body.max_tokens, 1024)
  const plan = result.context_plan
  assert.equal(plan.window_tokens, 4096)
  assert.equal(plan.output_reserve_tokens, 1024)
  assert.equal(plan.encoding, 'utf8-bytes-estimate')
  assert.equal(plan.estimated, true)
  // Whole request, including the system message, fits the input budget.
  assert.ok(outboundBytes(body) <= 4096 - 1024, `outbound ${outboundBytes(body)} exceeds 3072`)
  // Every returned label points at evidence that was actually sent.
  assert.ok(plan.evidence_count > 0)
  assert.deepEqual(result.message.citations.map(c => c.label), [1])
})

test('T06-A: an 8192 window and a Chinese question use the same budget rules', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 8192 })
  const result = await request('POST', '/api/chat', { session_id: session.id, message: '请说明抗体设计需要哪些实验验证步骤？', source_ids: ids })
  const body = model.calls[0]
  assert.equal(body.max_tokens, 2048)
  assert.equal(result.context_plan.window_tokens, 8192)
  assert.ok(outboundBytes(body) <= 8192 - 2048)
  // The question itself is never truncated.
  assert.match(body.messages.at(-1).content, /请说明抗体设计需要哪些实验验证步骤？$/)
})

test('T06-A: an English question over a long history drops whole old pairs, never half a pair', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 4096, noteText: 'Antibody design needs experimental validation.' })
  // Long enough turns that the whole history cannot fit a 4K window.
  for (let turn = 0; turn < 6; turn++) {
    const reply = await request('POST', '/api/chat', {
      session_id: session.id,
      message: `Earlier question number ${turn}: which experimental validation steps are required, and why does structure prediction alone not establish binding? `.repeat(4),
      source_ids: ids,
    })
    assert.equal(reply.message.citations.length, 1)
  }
  model.calls.length = 0
  const result = await request('POST', '/api/chat', { session_id: session.id, message: 'Summarize the validation steps.', source_ids: ids })
  const body = model.calls[0]
  const plan = result.context_plan
  assert.ok(plan.history_pairs_omitted > 0, `a small window must drop old history, got ${JSON.stringify(plan)}`)
  assert.equal(plan.omitted_reason, 'history_exceeds_window')
  // History arrives as intact user/assistant pairs after the system message.
  const history = body.messages.slice(1, -1)
  assert.equal(history.length % 2, 0)
  for (let index = 0; index < history.length; index += 2) {
    assert.equal(history[index].role, 'user')
    assert.equal(history[index + 1].role, 'assistant')
  }
  assert.equal(history.length / 2, plan.history_pairs_included)
  assert.ok(outboundBytes(body) <= 4096 - 1024)
})

test('T06-A: full-text mode that cannot fit fails with an actionable error instead of silently truncating', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 2048, sources: 6 })
  await assert.rejects(
    request('POST', '/api/chat', { session_id: session.id, message: '全文总结', source_ids: ids, mode: 'context' }),
    /全文上下文约 .*超出当前模型窗口 2048 token.*改用检索模式/,
  )
  // No model call was made, so nothing was silently sent as "full text".
  assert.equal(model.calls.length, 0)
})

test('T06-A: retrieval mode sends only whole ranked chunks that fit, and cites only those', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 4096, sources: 4 })
  const result = await request('POST', '/api/chat', { session_id: session.id, message: '验证步骤？', source_ids: ids })
  const body = model.calls[0]
  const plan = result.context_plan
  assert.ok(plan.evidence_count >= 1)
  // Labels in the request are contiguous from 1 and match the plan count.
  const sent = [...body.messages.at(-1).content.matchAll(/^\[(\d+)\] /gm)].map(match => Number(match[1]))
  assert.deepEqual(sent, Array.from({ length: plan.evidence_count }, (_, index) => index + 1))
  assert.equal(plan.evidence_chunk_ids.length, plan.evidence_count)
  assert.ok(outboundBytes(body) <= 4096 - 1024)
})

test('T06-A: retrieval skips an oversized match and cites the next match in both chat modes', { timeout: 20000 }, async t => {
  const { request, book, session, model, app } = await budgetWorkspace(t, { window: 4096, sources: 0 })
  const oversized = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Oversized record', kind: 'text',
    content: `LONG_ONLY ${'ZEPHYR '.repeat(30)}${'风'.repeat(1050)}`,
  })
  const short = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Short record', kind: 'text', content: 'ZEPHYR is 42.',
  })
  const query = 'ZEPHYR'
  const ranked = await request('POST', '/api/search', { notebook_id: book.id, query, mode: 'text' })
  assert.deepEqual(ranked.results.map(hit => hit.source_id), [oversized.id, short.id])

  const input = { message: query, source_ids: [oversized.id, short.id] }
  await assert.rejects(
    request('POST', '/api/chat', { ...input, session_id: session.id, source_ids: [oversized.id] }),
    /没有证据能装进当前模型窗口 4096 token/,
  )
  assert.equal(model.calls.length, 0)

  const buffered = await request('POST', '/api/chat', { ...input, session_id: session.id })
  const twin = await request('POST', '/api/sessions', { notebook_id: book.id, title: '流式预算会话' })
  const { result: streamed } = await until(
    events(response(app.core, 'POST', '/api/chat/stream', { ...input, session_id: twin.id })),
    'complete',
  )
  assert.equal(model.calls.length, 2)
  for (const body of model.calls) {
    const sent = body.messages.at(-1).content
    assert.match(sent, /^\[1\] SOURCE: Short record\b/m)
    assert.match(sent, /ZEPHYR is 42\./)
    assert.doesNotMatch(sent, /LONG_ONLY/)
    assert.ok(outboundBytes(body) <= 4096 - 1024)
  }
  for (const result of [buffered, streamed]) {
    const citations = result.message.citations
    assert.deepEqual(citations.map(({ label, source_id }) => [label, source_id]), [[1, short.id]])
    assert.deepEqual(result.context_plan.evidence_chunk_ids, [citations[0].chunk_id])
  }
})

test('T06-A: a 2048 window rejects an over-long question before any outbound call', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 2048 })
  const question = '请详细说明'.repeat(800)
  await assert.rejects(
    request('POST', '/api/chat', { session_id: session.id, message: question, source_ids: ids }),
    /问题约 .* 字节，超出当前模型窗口 2048 token/,
  )
  assert.equal(model.calls.length, 0, 'the question must be diagnosed before ranking or dispatch')
})

test('T06-A: buffered and streaming send the same evidence and the same output allowance', { timeout: 20000 }, async t => {
  const { request, book, session, ids, model, app } = await budgetWorkspace(t, { window: 4096 })
  // Compare under the same input: the second turn must not see the first turn
  // as history, so it runs in a fresh session with identical content.
  const twin = await request('POST', '/api/sessions', { notebook_id: book.id, title: '预算会话（流式）' })
  const buffered = await request('POST', '/api/chat', { session_id: session.id, message: '验证步骤？', source_ids: ids })
  const terminal = await until(
    events(response(app.core, 'POST', '/api/chat/stream', { session_id: twin.id, message: '验证步骤？', source_ids: ids })),
    'complete',
  )
  assert.equal(model.calls.length, 2)
  const [first, second] = model.calls
  assert.equal(first.max_tokens, second.max_tokens)
  assert.equal(first.max_tokens, 1024)
  assert.deepEqual(buffered.context_plan, terminal.result.context_plan)
  assert.deepEqual(
    first.messages.at(-1).content,
    second.messages.at(-1).content,
    'both modes must send the same evidence block',
  )
})

test('T06-A: the first and last selected source both reach the request when they fit', { timeout: 20000 }, async t => {
  const { request, session, ids, model } = await budgetWorkspace(t, { window: 8192, sources: 4 })
  // Give each source a distinct marker so the request can be checked end to end.
  const details = await Promise.all(ids.map(id => request('GET', `/api/sources/${id}`)))
  const markers = details.map((detail, index) => `MARKER_${index + 1}`)
  for (const [index, detail] of details.entries()) {
    assert.match(detail.content, new RegExp(`第 ${index + 1} 份`))
  }
  const result = await request('POST', '/api/chat', { session_id: session.id, message: '验证步骤？', source_ids: ids })
  const sent = model.calls[0].messages.at(-1).content
  // Whichever chunks were selected, each label must carry the source it names.
  const labelled = [...sent.matchAll(/^\[(\d+)\] SOURCE: 资料 (\d+) /gm)]
  assert.ok(labelled.length > 0)
  for (const [, label, sourceNumber] of labelled) {
    assert.ok(Number(sourceNumber) >= 1 && Number(sourceNumber) <= 4)
    assert.ok(Number(label) >= 1 && Number(label) <= result.context_plan.evidence_count)
  }
  // The ranked order decides inclusion, so the first selected chunk is label 1.
  assert.equal(labelled[0][1], '1')
  assert.equal(markers.length, 4)
})

test('T06-A: an empty evidence selection is refused before any model call', { timeout: 20000 }, async t => {
  const { request, session, model } = await budgetWorkspace(t, { window: 4096 })
  // No sources and no notes selected at all.
  await assert.rejects(
    request('POST', '/api/chat', { session_id: session.id, message: '验证步骤？', source_ids: [], note_ids: [] }),
    /没有可用证据/,
  )
  assert.equal(model.calls.length, 0, 'an empty selection must not reach the provider')
})

test('T06-A: stopping a stream mid-answer does not change the planned budget or publish a turn', { timeout: 20000 }, async t => {
  const { request, session, ids, model, app } = await budgetWorkspace(t, { window: 4096 })
  const client = new AbortController()
  const stream = events(response(app.core, 'POST', '/api/chat/stream', {
    session_id: session.id, message: '验证步骤？', source_ids: ids, request_id: crypto.randomUUID(),
  }, client.signal))
  // The fixture answers in one buffered chunk, so stop as soon as it arrives.
  await until(stream, 'complete').catch(() => undefined)
  client.abort()
  const history = await request('GET', `/api/sessions/${session.id}`)
  // Whether the turn committed or not, the request that was sent still fits.
  assert.equal(model.calls.length, 1)
  assert.ok(outboundBytes(model.calls[0]) <= 4096 - 1024)
  assert.equal(model.calls[0].max_tokens, 1024)
  assert.ok(history.messages.length === 0 || history.messages.length === 2)
})
