import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { outboundBytes } from './budget-fixture.mjs'
import { mockProvider, startCore } from './fixtures.mjs'

const window = 4096
const fact = 'The tide gauge logs the reading at noon.'
const outside = 'UNSELECTED_PAGE: Additional readings are confidential.'
const role = 'CATALOG_CURATOR: use the language of an archive catalogue.'
const defaults = { style: 'default', length: 'default' }
const shortStudy = { style: 'study', length: 'short' }
const longStudy = { style: 'study', length: 'long' }
const custom = { style: 'custom', length: 'default', custom_role: role }

function grounded(body) {
  const sent = body.messages.at(-1).content
  assert.match(sent, /\[1\] SOURCE:/)
  assert(sent.includes(fact), 'the cited fact must actually reach the model')
  assert(!sent.includes(outside), 'chat settings must never add eligible sources')
  assert(outboundBytes(body) + body.max_tokens <= window, 'the actual outbound request exceeds the configured window')
  return JSON.stringify({ outcome: 'answered', answer: 'The log is recorded at noon [1].', evidence: [{ ref: 1, quote: fact }] })
}

async function workspace(t, hooks = {}) {
  const app = await startCore()
  let reopened
  const reopen = async () => {
    await app.core.stop()
    reopened = await startCore(app.dataDir)
    return reopened.core.request.bind(reopened.core)
  }
  t.after(async () => {
    try { await reopened?.cleanup() } finally { await app.cleanup() }
  })
  const provider = await mockProvider({
    reply: hooks.reply ?? grounded,
    stream(body, res) {
      if (!body.stream) return false
      const value = grounded(body)
      const frame = (content, finish_reason) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\n\n`
      res.setHeader('content-type', 'text/event-stream')
      res.end(frame(value.slice(0, 11), null) + frame(value.slice(11), null) + frame('', 'stop') + 'data: [DONE]\n\n')
      return true
    },
  })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Settings fixture', kind: 'openai', chat_model: 'fixture-config',
    base_url: provider.base_url, source_chat_context_tokens: window, is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'Tide log', description: 'Original notebook description' })
  const other = await request('POST', '/api/notebooks', { name: 'Another notebook' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, content: fact, title: 'Tide gauge log', kind: 'text' })
  await request('POST', '/api/sources', { notebook_id: book.id, content: outside, title: 'Unselected page', kind: 'text' })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'Tide question' })
  const payload = overrides => ({
    session_id: session.id, message: 'When is the tide gauge reading logged?',
    provider_id: connection.id, source_ids: [source.id], mode: 'context', ...overrides,
  })
  const send = overrides => request('POST', '/api/chat', payload(overrides))
  const bookUrl = `/api/notebooks/${book.id}`
  const save = settings => request('PATCH', bookUrl, { chat_settings: settings })
  return { app, provider, request, reopen, book, other, source, session, payload, send, bookUrl, save }
}

function inspect(provider, result, source, expected) {
  assert.deepEqual(result.message.chat_settings, expected)
  assert.equal(result.message.answer_outcome.kind, 'cited')
  assert.equal(result.message.citations.length, 1)
  assert.equal(result.message.citations[0].source_id, source.id)
  assert.equal(result.message.citations[0].content, fact)
  const sent = provider.calls.at(-1).body
  assert.equal(sent.model, 'fixture-config')
  assert.equal(sent.max_tokens, result.context_plan.output_reserve_tokens)
  assert(outboundBytes(sent) <= result.context_plan.estimate.request_estimate_tokens)
  return sent
}

test('chat style and response length are independent of scope and model in HTTP and SSE', { timeout: 30_000 }, async t => {
  const { app, provider, request, source, payload, send, bookUrl, save } = await workspace(t)
  const initial = inspect(provider, await send(), source, defaults)
  const updated = await save(shortStudy)
  assert.deepEqual(updated.chat_settings, shortStudy)
  assert.equal(updated.description, 'Original notebook description')
  const short = inspect(provider, await send(), source, shortStudy)
  const studyStandard = { ...shortStudy, length: 'default' }
  const standard = inspect(provider, await send({ chat_settings: studyStandard }), source, studyStandard)
  const long = inspect(provider, await send({ chat_settings: longStudy }), source, longStudy)
  assert.notEqual(standard.messages[0].content, initial.messages[0].content, 'with length fixed the learning instructions still change')
  assert.equal(standard.max_tokens, initial.max_tokens)
  assert(short.max_tokens < standard.max_tokens)
  assert(long.max_tokens > standard.max_tokens)
  assert.deepEqual([initial, short, standard, long].map(call => call.messages.at(-1).content), Array(4).fill(initial.messages.at(-1).content))

  const stream = await fetch(`http://127.0.0.1:${app.core.port}/api/chat/stream`, {
    method: 'POST', headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload({ request_id: randomUUID(), chat_settings: { ...custom, custom_role: ` ${role} ` } })),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(stream.status, 200)
  assert.match(stream.headers.get('content-type'), /^text\/event-stream\b/)
  const frames = (await stream.text()).split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  const end = frames.at(-1)
  assert.equal(end?.type, 'complete', JSON.stringify(end))
  assert(!frames.some(frame => frame.type === 'delta'), 'structured model output must be held for grounding')
  const streamed = inspect(provider, end.result, source, custom)
  assert(streamed.messages.some(message => message.content.includes(role)))
  assert.equal(streamed.max_tokens, initial.max_tokens)
  assert.deepEqual((await request('GET', `${bookUrl}/workspace`)).notebook.chat_settings, shortStudy, 'a turn override must not edit notebook preferences')
})

test('a running turn retains its settings through concurrent edits, restart and portable backup', { timeout: 30_000 }, async t => {
  let began, finish
  const arrived = new Promise(resolve => { began = resolve })
  const released = new Promise(resolve => { finish = resolve })
  const { request, reopen, book, other, session, bookUrl, save, send } = await workspace(t, {
    async reply(body) { began(); await released; return grounded(body) },
  })
  await save(shortStudy)
  const pending = send()
  try {
    await Promise.race([arrived, delay(5000, undefined, { ref: false }).then(() => { throw new Error('the model never received the request') })])
    await save(custom)
  } finally { finish() }
  const turn = await pending
  assert.deepEqual(turn.message.chat_settings, shortStudy)
  assert.equal((await request('GET', `/api/notebooks/${other.id}/workspace`)).notebook.chat_settings, undefined)
  const recovered = await reopen()
  const restoredBook = (await recovered('GET', `${bookUrl}/workspace`)).notebook
  assert.deepEqual(restoredBook.chat_settings, custom)
  const history = (await recovered('GET', `/api/sessions/${session.id}`)).messages
  assert.deepEqual(history[1].chat_settings, shortStudy)
  assert.equal(history[0].chat_settings, undefined)

  const bundle = await recovered('GET', `${bookUrl}/export`)
  assert.equal(bundle.version, 17)
  const copied = await startCore()
  t.after(copied.cleanup)
  const receive = copied.core.request.bind(copied.core)
  async function importAs(portable) {
    const notebook = await receive('POST', '/api/import', { bundle: portable })
    const { sessions } = await receive('GET', `/api/notebooks/${notebook.id}/workspace`)
    const { messages } = await receive('GET', `/api/sessions/${sessions[0].id}`)
    return { notebook, message: messages.find(item => item.role === 'assistant') }
  }
  const copiedBook = await importAs(bundle)
  assert.deepEqual(copiedBook.notebook.chat_settings, custom)
  assert.deepEqual(copiedBook.message.chat_settings, shortStudy)
  assert.equal(copiedBook.message.citations[0].content, fact)
  const old = structuredClone(bundle)
  old.version = 16
  delete old.notebook.chat_settings
  delete old.sessions[0].messages[1].chat_settings
  const oldBook = await importAs(old)
  assert.equal(oldBook.notebook.chat_settings, undefined)
  assert.equal(oldBook.message.chat_settings, undefined)
  assert.deepEqual(oldBook.message.answer_outcome, copiedBook.message.answer_outcome)
  const malformed = structuredClone(bundle)
  malformed.sessions[0].messages[0].chat_settings = shortStudy
  await assert.rejects(importAs(malformed), error => error.status === 400)
  assert.equal((await receive('GET', '/api/notebooks')).length, 2, 'an invalid bundle cannot leave a notebook behind')
  await recovered('PATCH', `/api/notebooks/${book.id}`, { chat_settings: null })
  assert.equal((await recovered('GET', `${bookUrl}/workspace`)).notebook.chat_settings, undefined)
  assert.deepEqual((await recovered('GET', `/api/sessions/${session.id}`)).messages[1].chat_settings, shortStudy)
})

test('invalid settings and exact UTF-8 budget failures have no provider side effects', { timeout: 20_000 }, async t => {
  const { provider, request, source, session, send, save } = await workspace(t)
  await save(shortStudy)
  const invalid = [
    { style: 'researching', length: 'default' }, { style: 'default', length: 'unbounded' },
    { ...custom, custom_role: ' ' }, { ...custom, custom_role: '课'.repeat(401) },
    { ...shortStudy, custom_role: 'irrelevant' }, { ...shortStudy, source_ids: ['unscoped'] },
  ]
  for (const bad of invalid) {
    await assert.rejects(save(bad), error => error.status === 400)
    await assert.rejects(send({ chat_settings: bad }), error => error.status === 400)
  }
  assert.equal(provider.calls.length, 0)
  assert.deepEqual((await request('GET', `/api/sessions/${session.id}`)).messages, [])

  const message = `When does the tide gauge record data? ${'附'.repeat(440)}`
  inspect(provider, await send({ message }), source, shortStudy)
  const large = { style: 'custom', length: 'long', custom_role: '课'.repeat(399) }
  await assert.rejects(send({ message, chat_settings: large }), error => error.status === 400 && /4096|预算/.test(error.message))
  assert.equal(provider.calls.length, 1, 'the over-budget request must fail before dispatch')
  assert.equal((await request('GET', `/api/sessions/${session.id}`)).messages.length, 2)
})
