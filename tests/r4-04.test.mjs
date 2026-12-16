// R4-T04: revocation must cover history and the output budget.
//
// The scenarios are driven through the real HTTP surface (notebook chat with
// the captured provider request, a single-notebook Ask, and the memory routes)
// so the assertions compare the stored state, the reported selection and the
// bytes that actually left the process.
//
//   * deleting an entry cuts the affected session replay at a recorded message
//     floor: the transcript stays visible, but neither the replayed assistant
//     answer nor the old user turn reaches the model again. That cuts the pair,
//     it is not a keyword filter over the text.
//   * editing the source note of a derived entry marks it stale
//     (`source_changed`) and pauses injection until the user re-confirms it;
//     a deleted source stays stale (`source_missing`) and cannot be
//     re-confirmed.
//   * the budget scan continues past oversized entries, and the reported
//     `selected` / `excluded` sets equal what the real request contains.
//   * an unrelated notebook keeps working unchanged.
//   * no reading or model action may create a long-term writing preference on
//     its own; only explicit memory routes with a known provenance do.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore } from './fixtures.mjs'

const window = 8192
const fact = 'The tide gauge logs the reading at noon.'
const question = 'When is the tide gauge reading logged?'
const ALPHA = 'MEMORY_ALPHA prefers concise units'
const BETA = 'MEMORY_BETA tracks the wet-season goal'
const GAMMA = 'MEMORY_GAMMA keeps the afternoon slot'
const OTHER = 'MEMORY_OTHER_PRIVATE island notebook marker'
const NOTE_MARK = 'MEMORY_NOTE follow the plan'

function markerFor(system) {
  if (!system.includes('[LEARNING_MEMORY]')) return 'MEMORY_ABSENT'
  if (system.includes(ALPHA)) return 'MEMORY_ALPHA'
  if (system.includes(BETA)) return 'MEMORY_BETA'
  if (system.includes(GAMMA)) return 'MEMORY_GAMMA'
  if (system.includes(OTHER)) return 'MEMORY_OTHER'
  if (system.includes(NOTE_MARK)) return 'MEMORY_NOTE'
  return 'MEMORY_PRESENT'
}

function providerReply(body) {
  const messages = body.messages || []
  if (body.model === 'fixture-plan') {
    return JSON.stringify({ reasoning: 'Find the tide record', searches: [{ term: 'tide', instructions: 'Find the tide record' }] })
  }
  if (body.model === 'fixture-individual') {
    const input = JSON.parse(messages.at(-1).content)
    const ref = input.evidence?.[0]?.ref
    return JSON.stringify(ref ? { blocks: [{ text: 'The tide gauge records at noon.', citations: [ref] }] } : { blocks: [] })
  }
  if (body.model === 'fixture-synthesis') {
    const input = JSON.parse(messages.at(-1).content)
    const citations = [...new Set(input.answers.flatMap(answer => answer.blocks.flatMap(block => block.citations)))]
    return JSON.stringify(citations.length
      ? { blocks: [{ text: 'The tide gauge records at noon.', citations }] }
      : { blocks: [], gaps: [] })
  }
  return JSON.stringify({
    outcome: 'answered',
    answer: `${markerFor(messages[0]?.content ?? '')}: The log is recorded at noon [1].`,
    evidence: [{ ref: 1, quote: fact }],
  })
}

async function setup(t, { reply = providerReply, stream } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply, stream })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connect = (name, isDefault = false) => request('POST', '/api/providers', {
    name, kind: 'openai', base_url: provider.base_url, chat_model: name, is_default: isDefault,
    embedding_model: 'fixture-embedding', source_chat_context_tokens: window,
  })
  const connection = await connect('fixture-chat', true)
  const book = await request('POST', '/api/notebooks', { name: 'R4-T04 book' })
  const other = await request('POST', '/api/notebooks', { name: 'R4-T04 other' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Tide gauge log', kind: 'text', content: fact })
  const otherSource = await request('POST', '/api/sources', { notebook_id: other.id, title: 'Island log', kind: 'text', content: `island tide record. ${fact}` })
  const memoryUrl = notebook => `/api/notebooks/${notebook.id}/memory`
  const entriesUrl = notebook => `${memoryUrl(notebook)}/entries`
  const memory = notebook => request('GET', memoryUrl(notebook))
  const setEnabled = (notebook, enabled) => request('PUT', memoryUrl(notebook), { enabled })
  const add = async (notebook, entry) => (await request('POST', entriesUrl(notebook), entry)).entry
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions') && call.body.model === 'fixture-chat')
  const chat = async ({ notebook = book, targetSource = source, session, message = question } = {}) => {
    const sessionId = session?.id ?? (await request('POST', '/api/sessions', { notebook_id: notebook.id, title: 'R4-T04 turn' })).id
    const result = await request('POST', '/api/chat', {
      session_id: sessionId, message, provider_id: connection.id, source_ids: [targetSource.id], mode: 'context',
    })
    return { result, call: chatCalls().at(-1).body, sessionId }
  }
  return { app, request, provider, connection, book, other, source, otherSource, memoryUrl, entriesUrl, memory, setEnabled, add, chat, chatCalls, dataDir: app.dataDir }
}

function maxSeq(dataDir, sessionId) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    return db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE session_id=?').get(sessionId).seq ?? 0
  } finally { db.close() }
}

test('R4-T04 deleting an entry cuts the same session replay at a recorded floor', { timeout: 90_000 }, async t => {
  const { request, book, source, entriesUrl, memory, setEnabled, add, chat, chatCalls, dataDir } = await setup(t)
  await setEnabled(book, true)
  const alpha = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'Same session' })
  const talk = message => chat({ session, message })

  const first = await talk(question)
  assert.ok(first.call.messages[0].content.includes(ALPHA), 'the enabled entry reaches the first request')
  assert.ok(first.result.message.content.includes('MEMORY_ALPHA'))
  const floorBefore = maxSeq(dataDir, session.id)
  assert.ok(floorBefore > 0)

  // The transcript keeps the answer; revocation is about replay, not display.
  const before = await request('GET', `/api/sessions/${session.id}`)
  assert.ok(before.messages.some(message => message.role === 'assistant' && message.content.includes('MEMORY_ALPHA')))

  const removed = await request('DELETE', `${entriesUrl(book)}/${alpha.id}`)
  assert.deepEqual(removed.entries, [])
  assert.ok(removed.lease && removed.lease.history_floor > 0, 'deletion must record a history floor')
  assert.equal(removed.lease.history_floor, floorBefore, 'the floor is the exact last message sequence at deletion')
  assert.ok(removed.lease.epoch >= 1, 'deletion advances the lease epoch')

  const second = await talk('A different question after the deletion.')
  const secondCall = second.call
  assert.ok(!secondCall.messages[0].content.includes('[LEARNING_MEMORY]'), 'the deleted entry no longer enters the system prompt')
  assert.ok(!secondCall.messages.some(message => String(message.content).includes('MEMORY_ALPHA')),
    'no replayed message may carry the revoked marker')
  assert.ok(!secondCall.messages.some(message => message.role === 'user' && message.content === question),
    'the old user turn is cut together with its answer, not filtered by keyword')
  assert.ok(second.result.message.content.includes('MEMORY_ABSENT'))

  // The deleted marker is still readable in the transcript.
  const after = await request('GET', `/api/sessions/${session.id}`)
  assert.ok(after.messages.some(message => message.role === 'assistant' && message.content.includes('MEMORY_ALPHA')))

  // History after the recorded floor keeps replaying; the cut is a boundary,
  // not a blanket wipe.
  await add(book, { text: GAMMA, kind: 'fact', provenance: 'user_entered' })
  const third = await talk('A third question with the new memory.')
  const thirdCall = third.call
  assert.ok(thirdCall.messages[0].content.includes(GAMMA), 'later memory works normally')
  assert.ok(thirdCall.messages.some(message => message.role === 'assistant' && String(message.content).includes('MEMORY_ABSENT')),
    'turns after the floor still replay')
  assert.ok(!thirdCall.messages.some(message => String(message.content).includes('MEMORY_ALPHA')))
  const view = await memory(book)
  assert.ok(!view.excluded.some(item => item.id === alpha.id), 'a deleted entry is gone, not merely excluded')
})

test('R4-T04 editing a derived note source pauses injection until re-confirmation', { timeout: 90_000 }, async t => {
  const { request, book, entriesUrl, memory, setEnabled, add, chat } = await setup(t)
  await setEnabled(book, true)
  const note = await request('POST', '/api/notes', { notebook_id: book.id, title: 'Plan note', content: 'OLDMEM use A.' })
  const derived = await add(book, { text: NOTE_MARK, kind: 'fact', provenance: 'from_note', source_ref: note.id })
  assert.equal(derived.stale, false)

  const first = await chat()
  assert.ok(first.call.messages[0].content.includes(NOTE_MARK))
  assert.ok(first.result.message.content.includes('MEMORY_NOTE'))

  await request('PATCH', `/api/notes/${note.id}`, { content: 'OLDMEM corrected to B.' })
  const changed = await memory(book)
  const staleEntry = changed.entries.find(entry => entry.id === derived.id)
  assert.equal(staleEntry.stale, true, 'a changed source marks the derived entry stale')
  assert.equal(staleEntry.stale_reason, 'source_changed')
  assert.deepEqual(changed.excluded, [{ id: derived.id, reason: 'source_changed' }])
  assert.deepEqual(changed.selected, [])
  assert.equal(changed.injectable_count, 0)

  const paused = await chat()
  assert.ok(!paused.call.messages[0].content.includes('[LEARNING_MEMORY]'), 'a stale entry pauses injection')
  assert.ok(!JSON.stringify(paused.call).includes(NOTE_MARK), 'the old derived text must not be sent')
  assert.ok(paused.result.message.content.includes('MEMORY_ABSENT'))

  const confirmed = (await request('PATCH', `${entriesUrl(book)}/${derived.id}`, { confirmed: true })).entry
  assert.equal(confirmed.stale, false, 'explicit re-confirmation clears the stale mark')
  assert.equal(confirmed.stale_reason, null)
  const resumed = await chat()
  assert.ok(resumed.call.messages[0].content.includes(NOTE_MARK), 're-confirmed memory is injected again')

  await request('DELETE', `/api/notes/${note.id}`)
  const missing = await memory(book)
  assert.equal(missing.entries.find(entry => entry.id === derived.id).stale_reason, 'source_missing')
  assert.deepEqual(missing.excluded, [{ id: derived.id, reason: 'source_missing' }])
  const gone = await chat()
  assert.ok(!JSON.stringify(gone.call).includes(NOTE_MARK))
  await assert.rejects(
    request('PATCH', `${entriesUrl(book)}/${derived.id}`, { confirmed: true }),
    error => error.status === 404 || error.status === 400,
    'a deleted source cannot be re-confirmed',
  )
})

test('R4-T04 the budget scan continues past oversized entries and matches the real request', { timeout: 90_000 }, async t => {
  const { book, memory, setEnabled, add, chat } = await setup(t)
  await setEnabled(book, true)
  const longText = '汉'.repeat(488) + 'LONGMARK'
  const long = await add(book, { text: longText, kind: 'preference', provenance: 'user_entered' })
  const long2 = await add(book, { text: '汉'.repeat(487) + 'LONG2MARK', kind: 'preference', provenance: 'user_entered' })
  const short = await add(book, { text: BETA, kind: 'goal', provenance: 'user_entered' })

  const view = await memory(book)
  assert.equal(view.injectable_count, 3, 'all three entries are eligible')
  assert.deepEqual(view.selected, [short.id], 'the short entry is still selected behind oversized ones')
  assert.deepEqual(view.excluded, [
    { id: long.id, reason: 'over_budget' },
    { id: long2.id, reason: 'over_budget' },
  ], 'oversized entries are excluded with a reason instead of shadowing the rest')

  const { call } = await chat()
  const system = call.messages[0].content
  const start = system.indexOf('[LEARNING_MEMORY]')
  const end = system.indexOf('[/LEARNING_MEMORY]') + '[/LEARNING_MEMORY]'.length
  assert.ok(start >= 0 && end > start, 'the block is present and delimited')
  const block = system.slice(start, end)
  assert.ok(block.length <= view.injection.max_bytes, `block ${block.length} exceeds the declared cap ${view.injection.max_bytes}`)
  assert.ok(block.includes(BETA), 'the short entry reaches the model')
  assert.ok(!block.includes('LONGMARK'), 'the oversized entries do not reach the model')

  // The reported sets are exactly the ones the real request carries.
  for (const entry of view.entries) {
    const line = `- ${entry.kind}: ${entry.text.replace(/\s+/g, ' ')}`
    const sent = block.includes(line)
    assert.equal(sent, view.selected.includes(entry.id), `selection report must equal the request for ${entry.id}`)
    assert.equal(sent, !view.excluded.some(item => item.id === entry.id), `exclusion report must equal the request for ${entry.id}`)
  }
})

test('R4-T04 an unrelated notebook keeps working while another notebook revokes', { timeout: 90_000 }, async t => {
  const { request, book, other, source, otherSource, entriesUrl, memoryUrl, memory, setEnabled, add, chat } = await setup(t)
  await setEnabled(book, true)
  await setEnabled(other, true)
  const alpha = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  await add(other, { text: OTHER, kind: 'fact', provenance: 'user_entered' })
  await request('DELETE', `${entriesUrl(book)}/${alpha.id}`)

  const otherView = await memory(other)
  assert.equal(otherView.lease.history_floor, 0, 'the untouched notebook keeps no revocation floor')
  assert.deepEqual(otherView.selected.map(id => otherView.entries.find(entry => entry.id === id).text), [OTHER])

  const talk = await chat({ notebook: other, targetSource: otherSource })
  const system = talk.call.messages[0].content
  assert.ok(system.includes(OTHER), 'the unrelated notebook still injects its own memory')
  assert.ok(!system.includes(ALPHA), 'the revoked notebook never leaks in')
  assert.ok(talk.result.message.content.includes('MEMORY_OTHER'))

  const first = await chat({ notebook: other, targetSource: otherSource })
  const session = await request('GET', `/api/sessions/${first.sessionId}`)
  assert.ok(session.messages.length >= 2, 'the unrelated notebook session is intact')
  assert.ok(!JSON.stringify(session.messages).includes(ALPHA))
  // The revocation in the first notebook did not touch the second notebook's route.
  assert.equal((await request('GET', memoryUrl(other))).enabled, true)
})

test('R4-T04 a single-notebook Ask follows the current selection and never replays revoked entries', { timeout: 90_000 }, async t => {
  const { request, provider, book, entriesUrl, memory, setEnabled, add } = await setup(t)
  await setEnabled(book, true)
  const plan = await request('POST', '/api/providers', { name: 'fixture-plan', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-plan' })
  const individual = await request('POST', '/api/providers', { name: 'fixture-individual', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-individual' })
  const synthesis = await request('POST', '/api/providers', { name: 'fixture-synthesis', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-synthesis' })
  const ask = async notebookIds => {
    const job = await request('POST', '/api/search/ask', {
      question: 'What does the tide record show?', notebook_ids: notebookIds, search_mode: 'text',
      strategy_provider_id: plan.id, answer_provider_id: individual.id, final_provider_id: synthesis.id,
    })
    for (let count = 0; count < 400; count++) {
      const receipt = await request('GET', `/api/search/ask/${job.id}`)
      if (!['queued', 'running'].includes(receipt.status)) {
        assert.equal(receipt.status, 'completed', receipt.error)
        return receipt
      }
      await delay(20)
    }
    assert.fail('Ask did not finish')
  }
  const synthesisInput = () => {
    const call = provider.calls.filter(item => item.path.endsWith('/chat/completions') && item.body.model === 'fixture-synthesis').at(-1)
    return JSON.parse(call.body.messages.at(-1).content)
  }
  const note = await request('POST', '/api/notes', { notebook_id: book.id, title: 'Ask plan note', content: 'OLDMEM use A.' })
  const derived = await add(book, { text: NOTE_MARK, kind: 'fact', provenance: 'from_note', source_ref: note.id })

  const first = await ask([book.id])
  assert.equal(first.status, 'completed')
  assert.ok(synthesisInput().learning_memory?.includes(NOTE_MARK), 'a fresh derived entry reaches the Ask synthesis')

  await request('PATCH', `/api/notes/${note.id}`, { content: 'OLDMEM corrected to B.' })
  const second = await ask([book.id])
  assert.equal(second.status, 'completed')
  assert.equal(synthesisInput().learning_memory, undefined, 'a changed source stops reaching Ask')

  await request('DELETE', `${entriesUrl(book)}/${derived.id}`)
  const third = await ask([book.id])
  assert.equal(third.status, 'completed')
  assert.equal(JSON.stringify(synthesisInput()).includes(NOTE_MARK), false, 'a deleted entry never re-enters Ask')
  assert.deepEqual((await memory(book)).entries, [])
})

test('R4-T04 a revocation during dispatch seals the answer that was in flight', { timeout: 90_000 }, async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let held = false
  const { request, book, entriesUrl, setEnabled, add, chat, chatCalls } = await setup(t, {
    reply: async body => {
      if (!held && body.messages?.[0]?.content?.includes(ALPHA)) {
        held = true
        await gate
      }
      return providerReply(body)
    },
  })
  await setEnabled(book, true)
  const alpha = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'Dispatch race' })

  const pending = chat({ session, message: question })
  for (let count = 0; count < 300 && !chatCalls().length; count++) await delay(10)
  assert.equal(chatCalls().length, 1, 'the provider call is in flight')

  // Revoke while the provider is still answering, then let the answer publish.
  await request('DELETE', `${entriesUrl(book)}/${alpha.id}`)
  release()
  const first = await pending
  assert.ok(first.result.message.content.includes('MEMORY_ALPHA'), 'the in-flight answer still publishes')

  const second = await chat({ session, message: 'Continue after the in-flight revocation.' })
  assert.ok(!second.call.messages.some(message => String(message.content).includes('MEMORY_ALPHA')),
    'the late answer is sealed behind the revocation floor')
  assert.ok(!second.call.messages.some(message => message.role === 'user' && message.content === question))
})

test('R4-T04 the streaming chat shares the same revocation floor', { timeout: 90_000 }, async t => {
  const streamReply = async (body, res) => {
    const marker = markerFor(body.messages?.[0]?.content ?? '')
    res.setHeader('content-type', 'text/event-stream')
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${marker}: The log is recorded at noon [1].` }, finish_reason: null }] })}\r\n\r\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] })}\r\n\r\n`)
    res.write('data: [DONE]\r\n\r\n')
    res.end()
    return true
  }
  const { app, request, book, source, connection, entriesUrl, setEnabled, add, chatCalls } = await setup(t, { stream: streamReply })
  await setEnabled(book, true)
  const alpha = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'Stream turn' })
  const streamTalk = async message => {
    const answer = await fetch(`http://127.0.0.1:${app.core.port}/api/chat/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: session.id, message, provider_id: connection.id, source_ids: [source.id], mode: 'context' }),
    })
    assert.equal(answer.status, 200)
    return answer.text()
  }

  const first = await streamTalk(question)
  assert.ok(first.includes('MEMORY_ALPHA'), 'the streaming answer sees the entry')
  await request('DELETE', `${entriesUrl(book)}/${alpha.id}`)
  const second = await streamTalk('A streaming question after the deletion.')
  assert.ok(second.includes('MEMORY_ABSENT'), 'the streaming answer no longer sees the entry')
  const call = chatCalls().at(-1).body
  assert.ok(!call.messages[0].content.includes('[LEARNING_MEMORY]'))
  assert.ok(!call.messages.some(message => String(message.content).includes('MEMORY_ALPHA')),
    'the streaming request does not replay the revoked answer')
})

test('R4-T04 no reading or model action writes a preference without explicit consent', { timeout: 90_000 }, async t => {
  const { request, book, entriesUrl, memory, setEnabled, chat } = await setup(t)
  await setEnabled(book, true)
  await chat()
  await chat({ message: 'Summarize the record for me.' })
  assert.deepEqual((await memory(book)).entries, [], 'chatting alone never creates a stored preference')

  const view = await memory(book)
  assert.equal(view.selected.length, 0)
  for (const provenance of ['from_model', 'observed', 'inferred', 'ai_generated', 'reading_history']) {
    await assert.rejects(
      request('POST', entriesUrl(book), { text: 'auto preference', kind: 'preference', provenance }),
      error => error.status === 400,
      `provenance ${provenance} must be refused`,
    )
  }
})
