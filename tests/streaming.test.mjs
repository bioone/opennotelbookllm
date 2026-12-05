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
