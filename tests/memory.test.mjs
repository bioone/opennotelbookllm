// phase-3 task-memory: the per-notebook personalized learning memory.
//
// What this suite proves, against the real core and the captured provider
// request:
//   * it is opt-in and off by default; while off no entry text can appear in a
//     request and a repeated off request is byte-identical to the first one;
//   * enabling alone does not change a request while there is nothing to send;
//   * enabled entries reach notebook chat inside one delimited block, and the
//     effect reverses without a restart after edit, per-entry toggle, delete
//     and clear;
//   * entries are notebook-scoped: a marker in another notebook never appears,
//     and a path carrying an unknown or foreign notebook is rejected;
//   * a derived entry keeps the id of its note/objective, and deleting that
//     source marks the entry stale instead of silently keeping it current;
//   * everything survives a core restart, stored in `app_settings`;
//   * Ask injects the block only when exactly one notebook is scoped.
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
const LATER = 'MEMORY_LATER added while enabled'
const OTHER = 'MEMORY_OTHER_PRIVATE island notebook marker'

const chatAnswer = body => {
  const system = body.messages?.[0]?.content ?? ''
  const marker = !system.includes('[LEARNING_MEMORY]') ? 'MEMORY_ABSENT'
    : system.includes(ALPHA) ? 'MEMORY_ALPHA'
    : system.includes(BETA) ? 'MEMORY_BETA'
    : system.includes(OTHER) ? 'MEMORY_OTHER'
    : 'MEMORY_PRESENT'
  return JSON.stringify({
    outcome: 'answered',
    answer: `${marker}: The log is recorded at noon [1].`,
    evidence: [{ ref: 1, quote: fact }],
  })
}

function providerReply(body) {
  if (body.model === 'fixture-plan') {
    return JSON.stringify({ reasoning: 'Look for the tide record', searches: [{ term: 'tide', instructions: 'Find the tide record' }] })
  }
  const input = body.model === 'fixture-individual' || body.model === 'fixture-synthesis'
    ? JSON.parse(body.messages.at(-1).content)
    : null
  if (body.model === 'fixture-individual') {
    return JSON.stringify({ blocks: [{ text: 'The tide gauge records at noon.', citations: [input.evidence[0].ref] }] })
  }
  if (body.model === 'fixture-synthesis') {
    return JSON.stringify({ blocks: [{ text: 'The tide gauge records at noon.', citations: input.answers.flatMap(item => item.blocks.flatMap(block => block.citations)) }] })
  }
  return chatAnswer(body)
}

async function setup(t, options = {}) {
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
  const provider = await mockProvider({ reply: providerReply, ...options })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connect = (name, isDefault = false) => request('POST', '/api/providers', {
    name, kind: 'openai', base_url: provider.base_url, chat_model: name, is_default: isDefault,
    embedding_model: 'fixture-embedding', source_chat_context_tokens: window,
  })
  const connection = await connect('fixture-chat', true)
  const book = await request('POST', '/api/notebooks', { name: 'Tide memory book' })
  const other = await request('POST', '/api/notebooks', { name: 'Island notebook' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Tide gauge log', kind: 'text', content: fact })
  const otherSource = await request('POST', '/api/sources', { notebook_id: other.id, title: 'Island log', kind: 'text', content: `${OTHER} tide island record. ${fact}` })
  const memoryUrl = notebook => `/api/notebooks/${notebook.id}/memory`
  const entriesUrl = notebook => `${memoryUrl(notebook)}/entries`
  const memory = notebook => request('GET', memoryUrl(notebook))
  const setEnabled = (notebook, enabled) => request('PUT', memoryUrl(notebook), { enabled })
  const add = async (notebook, entry) => (await request('POST', entriesUrl(notebook), entry)).entry
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  const send = async ({ notebook = book, targetSource = source, message = question } = {}) => {
    const session = await request('POST', '/api/sessions', { notebook_id: notebook.id, title: 'Memory turn' })
    const result = await request('POST', '/api/chat', {
      session_id: session.id, message, provider_id: connection.id, source_ids: [targetSource.id], mode: 'context',
    })
    return { result, call: chatCalls().at(-1).body }
  }
  return { app, reopen, request, provider, connect, connection, book, other, source, otherSource, memoryUrl, entriesUrl, memory, setEnabled, add, send, chatCalls, dataDir: app.dataDir }
}

test('memory is opt-in and off by default; entries enter and leave the real request without a restart', { timeout: 60_000 }, async t => {
  const { request, book, memory, setEnabled, add, send, entriesUrl } = await setup(t)

  const initial = await memory(book)
  assert.equal(initial.enabled, false, 'memory must default to off')
  assert.deepEqual(initial.entries, [])
  assert.ok(initial.injection.max_entries > 0 && initial.injection.max_bytes > 0, 'the cap must be declared to callers')

  // While off, the request contains neither a memory block nor any marker.
  const firstOff = await send()
  assert.ok(!firstOff.call.messages[0].content.includes('[LEARNING_MEMORY]'), 'off means never injected')
  assert.ok(firstOff.result.message.content.includes('MEMORY_ABSENT'))
  const offShape = JSON.stringify(firstOff.call)

  // Enabling requires the explicit call; with no entries it still must not
  // change the request at all.
  const enabled = await setEnabled(book, true)
  assert.equal(enabled.enabled, true)
  const enabledEmpty = await send()
  assert.ok(!enabledEmpty.call.messages[0].content.includes('[LEARNING_MEMORY]'), 'an empty enabled memory has nothing to send')

  // Add: the entry text reaches the system message inside the delimited block,
  // and nothing else about the entry (not even its id) leaves the process.
  const entry = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  assert.equal(entry.text, ALPHA)
  assert.equal(entry.kind, 'preference')
  assert.equal(entry.provenance, 'user_entered')
  assert.equal(entry.source_ref, null)
  assert.equal(entry.enabled, true)
  assert.equal(entry.stale, false)
  assert.ok(entry.id)
  const withAlpha = await send()
  const alphaSystem = withAlpha.call.messages[0].content
  assert.ok(alphaSystem.includes('[LEARNING_MEMORY]'), 'the block delimiter must be present')
  assert.ok(alphaSystem.includes('[/LEARNING_MEMORY]'))
  assert.ok(alphaSystem.includes(ALPHA), 'the entry text must reach the model')
  assert.ok(!JSON.stringify(withAlpha.call).includes(entry.id), 'entry ids are local bookkeeping and never sent')
  assert.ok(withAlpha.result.message.content.includes('MEMORY_ALPHA'))

  // Edit: the next request carries the new text and not the old one.
  const edited = (await request('PATCH', `${entriesUrl(book)}/${entry.id}`, { text: BETA, kind: 'goal' })).entry
  assert.equal(edited.text, BETA)
  assert.equal(edited.kind, 'goal')
  const withBeta = await send()
  assert.ok(withBeta.call.messages[0].content.includes(BETA))
  assert.ok(!withBeta.call.messages[0].content.includes(ALPHA))
  assert.ok(withBeta.result.message.content.includes('MEMORY_BETA'))

  // Per-entry toggle: disabled means absent, re-enabled means present again.
  const toggledOff = (await request('PATCH', `${entriesUrl(book)}/${entry.id}`, { enabled: false })).entry
  assert.equal(toggledOff.enabled, false)
  assert.ok(!(await send()).call.messages[0].content.includes('[LEARNING_MEMORY]'))
  const toggledOn = (await request('PATCH', `${entriesUrl(book)}/${entry.id}`, { enabled: true })).entry
  assert.equal(toggledOn.enabled, true)
  assert.ok((await send()).call.messages[0].content.includes(BETA), 're-enabling needs no restart and takes effect on the next request')

  // Delete: absent immediately; deleting again is an explicit 404, never a silent success.
  const removed = await request('DELETE', `${entriesUrl(book)}/${entry.id}`)
  assert.deepEqual(removed.entries, [])
  const afterDelete = await send()
  assert.ok(!afterDelete.call.messages[0].content.includes('[LEARNING_MEMORY]'))
  const gone = await send()
  assert.equal(JSON.stringify(gone.call), offShape, 'with the memory off again the request is byte-identical to the first off request')
  await assert.rejects(request('DELETE', `${entriesUrl(book)}/${entry.id}`), error => error.status === 404)

  // A fresh add after that works; clearing all empties the list but keeps the
  // opt-in flag, and an unknown route for a missing notebook is refused.
  await add(book, { text: LATER, kind: 'fact', provenance: 'user_entered' })
  assert.ok((await send()).call.messages[0].content.includes(LATER))
  const cleared = await request('DELETE', entriesUrl(book))
  assert.deepEqual(cleared.entries, [])
  assert.equal(cleared.enabled, true, 'clear all keeps the opt-in decision')
  assert.ok(!(await send()).call.messages[0].content.includes('[LEARNING_MEMORY]'))
  await assert.rejects(request('GET', '/api/notebooks/does-not-exist/memory'), error => error.status === 404)
  await assert.rejects(request('PUT', '/api/notebooks/does-not-exist/memory', { enabled: true }), error => error.status === 404)
  await assert.rejects(request('POST', '/api/notebooks/does-not-exist/memory/entries', { text: 'x', kind: 'fact', provenance: 'user_entered' }), error => error.status === 404)
})

test('input validation and the injection cap are enforced', { timeout: 60_000 }, async t => {
  const { request, book, memory, setEnabled, add, entriesUrl, send } = await setup(t)
  await setEnabled(book, true)
  const bad = (body, label) => assert.rejects(
    request('POST', entriesUrl(book), body),
    error => error.status === 400,
    `${label} must be refused`,
  )
  await bad({ text: '', kind: 'fact', provenance: 'user_entered' }, 'empty text')
  await bad({ text: 'x'.repeat(501), kind: 'fact', provenance: 'user_entered' }, 'text over 500 chars')
  await bad({ text: 'ok', kind: 'unknown', provenance: 'user_entered' }, 'unknown kind')
  await bad({ text: 'ok', kind: 'fact', provenance: 'from_model' }, 'unknown provenance')
  await bad({ text: 'ok', kind: 'fact', provenance: 'from_note' }, 'derived entry without a source')
  await bad({ text: 'ok', kind: 'fact', provenance: 'user_entered', source_ref: 'anything' }, 'manual entry with a source')

  // The cap is enforced at injection time: at most `max_entries` lines and at
  // most `max_bytes` of block leave, while the store keeps every entry.
  const view = await memory(book)
  for (let index = 0; index < view.injection.max_entries + 8; index++) {
    await add(book, { text: `MEMORY_CAP_${index} ${'x'.repeat(120)}`, kind: 'fact', provenance: 'user_entered' })
  }
  const stored = await memory(book)
  assert.equal(stored.entries.length, view.injection.max_entries + 8, 'the whole list stays inspectable')
  const injected = await send()
  const system = injected.call.messages[0].content
  const start = system.indexOf('[LEARNING_MEMORY]')
  const end = system.indexOf('[/LEARNING_MEMORY]') + '[/LEARNING_MEMORY]'.length
  assert.ok(start >= 0 && end > start, 'the capped block is still delimited')
  const block = system.slice(start, end)
  assert.ok(block.length <= view.injection.max_bytes, `block ${block.length} exceeds the declared cap ${view.injection.max_bytes}`)
  const lines = block.split('\n').filter(line => line.startsWith('- '))
  assert.ok(lines.length >= 1 && lines.length <= view.injection.max_entries, `injected ${lines.length} entries`)
  assert.ok(lines.every(line => line.includes('MEMORY_CAP_')), 'only whole entries are injected')
})

test('another notebook never leaks in, and foreign ids are rejected', { timeout: 60_000 }, async t => {
  const { request, book, other, add, setEnabled, send, memoryUrl, entriesUrl, otherSource } = await setup(t)
  await setEnabled(book, true)
  await setEnabled(other, true)
  const alpha = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  const marker = await add(other, { text: OTHER, kind: 'fact', provenance: 'user_entered' })

  const inBook = await send()
  assert.ok(inBook.call.messages[0].content.includes(ALPHA))
  assert.ok(!inBook.call.messages[0].content.includes(OTHER), 'the other notebook entry must never appear')
  const inOther = await send({ notebook: other, targetSource: otherSource })
  assert.ok(inOther.call.messages[0].content.includes(OTHER))
  assert.ok(!inOther.call.messages[0].content.includes(ALPHA), 'the first notebook entry must never appear either')
  assert.deepEqual((await request('GET', memoryUrl(book))).entries.map(item => item.text), [ALPHA])
  assert.deepEqual((await request('GET', memoryUrl(other))).entries.map(item => item.text), [OTHER])

  // A foreign notebook id or a foreign entry id is a 404 on every route.
  await assert.rejects(request('GET', memoryUrl({ id: alpha.id })), error => error.status === 404)
  await assert.rejects(request('PATCH', `/api/notebooks/${book.id}/memory/entries/${marker.id}`, { text: 'x' }), error => error.status === 404)
  await assert.rejects(request('DELETE', `/api/notebooks/${book.id}/memory/entries/${marker.id}`), error => error.status === 404)
  await assert.rejects(request('PUT', `/api/notebooks/${marker.id}/memory`, { enabled: true }), error => error.status === 404)

  // A derived entry may only point at a note/objective of its own notebook.
  const note = await request('POST', '/api/notes', { notebook_id: other.id, title: 'Foreign note', content: 'secret' })
  await assert.rejects(
    request('POST', entriesUrl(book), { text: 'borrowed', kind: 'fact', provenance: 'from_note', source_ref: note.id }),
    error => error.status === 404,
    'a source from another notebook must not be linkable',
  )
})

test('derived entries follow their source and everything survives a restart', { timeout: 90_000 }, async t => {
  const { reopen, request, book, add, setEnabled, send, memory } = await setup(t)
  await setEnabled(book, true)
  const note = await request('POST', '/api/notes', { notebook_id: book.id, title: 'Tide note', content: 'The note remembers the noon reading.' })
  const objective = await request('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: 'Read the tide log' })

  const fromNote = await add(book, { text: 'MEMORY_STALE_NOTE read the tide note', kind: 'fact', provenance: 'from_note', source_ref: note.id })
  const fromObjective = await add(book, { text: 'MEMORY_GOAL finish the tide objective', kind: 'goal', provenance: 'from_objective', source_ref: objective.id })
  const manual = await add(book, { text: 'MEMORY_MANUAL stays', kind: 'preference', provenance: 'user_entered' })
  assert.equal(fromNote.source_ref, note.id)
  assert.equal(fromObjective.source_ref, objective.id)
  assert.equal(fromNote.stale, false)
  assert.equal(fromObjective.stale, false)
  assert.equal(fromNote.provenance, 'from_note')
  assert.equal(fromObjective.provenance, 'from_objective')

  const injected = await send()
  assert.ok(injected.call.messages[0].content.includes('MEMORY_STALE_NOTE'))
  assert.ok(injected.call.messages[0].content.includes('MEMORY_GOAL'))
  assert.ok(injected.call.messages[0].content.includes('MEMORY_MANUAL'))

  // Deleting the note marks its entry stale and stops injecting it; the stored
  // text and the working source_ref stay inspectable.
  await request('DELETE', `/api/notes/${note.id}`)
  const afterNote = await memory(book)
  const staleNote = afterNote.entries.find(item => item.id === fromNote.id)
  assert.equal(staleNote.stale, true, 'a derived entry whose source is gone is marked stale')
  assert.equal(staleNote.source_ref, note.id)
  const noNote = await send()
  assert.ok(!noNote.call.messages[0].content.includes('MEMORY_STALE_NOTE'), 'a stale entry is not injected')
  assert.ok(noNote.call.messages[0].content.includes('MEMORY_GOAL'))

  // Deleting the objective marks the second entry stale too; the manual entry
  // still works.
  await request('DELETE', `/api/notebooks/${book.id}/learning-objectives/${objective.id}`)
  const afterObjective = await memory(book)
  assert.equal(afterObjective.entries.find(item => item.id === fromObjective.id).stale, true)
  const noObjective = await send()
  assert.ok(!noObjective.call.messages[0].content.includes('MEMORY_GOAL'))
  assert.ok(noObjective.call.messages[0].content.includes('MEMORY_MANUAL'))

  // A restart keeps the opt-in flag, the entries and their stale flags; the
  // effect on requests is recomputed from storage, not from process state.
  const after = await reopen()
  const reopenedView = await after('GET', `/api/notebooks/${book.id}/memory`)
  assert.equal(reopenedView.enabled, true)
  assert.equal(reopenedView.entries.length, 3)
  assert.equal(reopenedView.entries.find(item => item.id === manual.id).stale, false)
  const session = await after('POST', '/api/sessions', { notebook_id: book.id, title: 'After restart' })
  const result = await after('POST', '/api/chat', {
    session_id: session.id, message: question, provider_id: (await after('GET', '/api/providers'))[0].id,
    source_ids: [(await after('GET', `/api/notebooks/${book.id}/workspace`)).sources[0].id], mode: 'context',
  })
  assert.ok(result.message.content.includes('MEMORY_PRESENT'))
})

test('Ask carries the block only when exactly one notebook is scoped and memory is on', { timeout: 90_000 }, async t => {
  const { request, book, other, add, setEnabled, provider } = await setup(t)
  const plan = await request('POST', '/api/providers', { name: 'fixture-plan', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-plan', is_default: false })
  const individual = await request('POST', '/api/providers', { name: 'fixture-individual', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-individual', is_default: false })
  const synthesis = await request('POST', '/api/providers', { name: 'fixture-synthesis', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-synthesis', is_default: false })
  await setEnabled(book, true)
  await setEnabled(other, true)
  await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  await add(other, { text: OTHER, kind: 'fact', provenance: 'user_entered' })
  const index = await request('POST', '/api/search/index', {})
  for (let count = 0; count < 250; count++) {
    const job = await request('GET', `/api/jobs/${index.id}`)
    if (!['queued', 'running'].includes(job.status)) { assert.equal(job.status, 'completed', job.error); break }
    if (count === 249) assert.fail('lexical index did not finish')
    await delay(20)
  }
  const askCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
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
      if (count === 399) assert.fail('Ask did not finish')
      await delay(20)
    }
  }
  const synthesisInput = () => {
    const call = askCalls().filter(item => item.body.model === 'fixture-synthesis').at(-1)
    return JSON.parse(call.body.messages.at(-1).content)
  }

  await ask([book.id])
  const scoped = synthesisInput()
  assert.ok(scoped.learning_memory?.includes('[LEARNING_MEMORY]'), 'a single scoped notebook carries its block')
  assert.ok(scoped.learning_memory.includes(ALPHA))
  assert.ok(!scoped.learning_memory.includes(OTHER))
  const own = await ask([other.id])
  assert.equal(own.status, 'completed')
  assert.ok(synthesisInput().learning_memory.includes(OTHER))

  const library = await ask([])
  assert.equal(library.status, 'completed')
  assert.equal(synthesisInput().learning_memory, undefined, 'a library-wide Ask has no single scope and must not inject')
  await setEnabled(book, false)
  await ask([book.id])
  assert.equal(synthesisInput().learning_memory, undefined, 'turning memory off removes the block from Ask too')
})

test('deleting one notebook erases only its own memory and journal rows', { timeout: 60_000 }, async t => {
  const { app, request, book, other, memory, setEnabled, add, memoryUrl } = await setup(t)
  await setEnabled(book, true)
  await setEnabled(other, true)
  await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  await add(book, { text: BETA, kind: 'goal', provenance: 'user_entered' })
  await add(other, { text: OTHER, kind: 'fact', provenance: 'user_entered' })
  await request('PUT', `/api/notebooks/${book.id}/learning-journal/2026-12-14/480`, { body: 'LOCAL-ONLY-JOURNAL-9336' })
  await request('PUT', `/api/notebooks/${other.id}/learning-journal/2026-12-14/480`, { body: 'OTHER-JOURNAL-8332' })

  // The historical four fields keep their exact shape for existing consumers;
  // the learning inventory is an explicit opt-in on the same endpoint.
  const legacy = await request('GET', `/api/notebooks/${book.id}/delete-preview`)
  assert.deepEqual(Object.keys(legacy).sort(),
    ['exclusive_source_count', 'note_count', 'session_count', 'shared_source_count'])
  const preview = await request('GET', `/api/notebooks/${book.id}/delete-preview?include=learning`)
  assert.equal(preview.learning_cleanup.memory_entries, 2)
  assert.equal(preview.learning_cleanup.journal_rows, 1)
  assert.equal(preview.learning_cleanup.relations_edges, 0)
  assert.equal(preview.learning_cleanup.quizzes, 0)
  assert.equal(preview.learning_cleanup.attempts, 0)
  assert.equal(preview.learning_cleanup.wrong_answer_notes, 0)
  assert.equal(preview.learning_cleanup.help_rows, 0)
  assert.deepEqual(
    Object.keys(preview.learning_cleanup.orphan_candidates).sort(),
    ['help_rows', 'notebook_documents', 'practice_scopes', 'wrong_answer_notes'],
    'unprovable rows are listed separately from the counts that will be purged',
  )

  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const rows = () => db.prepare('SELECT key,value FROM app_settings ORDER BY key').all()
    const before = rows()
    const deleted = await request('DELETE', `/api/notebooks/${book.id}`)
    assert.equal(deleted.ok, true)
    assert.equal(deleted.cleanup.memory_rows, 1)
    assert.equal(deleted.cleanup.journal_rows, 1)
    await assert.rejects(request('GET', memoryUrl(book)), error => error.status === 404)
    await assert.rejects(request('GET', `/api/notebooks/${book.id}/learning-journal`), error => error.status === 404)
    const after = rows()
    assert.deepEqual(after.filter(row => row.key.includes(book.id)), [],
      'no settings row may mention the deleted notebook')
    const siblingBefore = before.filter(row => row.key.includes(other.id))
    const siblingAfter = after.filter(row => row.key.includes(other.id))
    assert.deepEqual(siblingAfter, siblingBefore, 'the sibling notebook rows are byte-identical')
    const sibling = await memory(other)
    assert.equal(sibling.enabled, true)
    assert.deepEqual(sibling.entries.map(entry => entry.text), [OTHER])
  } finally { db.close() }
})
