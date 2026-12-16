// R4-T11: historical preferences must have a traceable basis and be correctable.
//
// Every scenario goes through the real HTTP surface and compares the stored
// state, the profile explanation and the bytes that actually left the process
// (the captured provider request body), so a green run says the request, not a
// helper, obeyed the rule.
//
//   * revoking a basis isolates its dependents by dependency closure. A stored
//     summary that was derived from a revoked preference can never re-enter a
//     request, in the live turn or in a replayed session; the transcript itself
//     stays readable. Cyclic dependencies terminate.
//   * an old workspace backup restored after the revocation cannot silently
//     resurrect the revoked item: the restored entries are sealed and isolated
//     (`restore_unverified`) until the user explicitly acknowledges the restore.
//   * one normalized key has at most one active value; two opposite genres in
//     the same slot coexist; the same key with a contradictory value is
//     disputed and never injected.
//   * memory stays off by default and every entry explains its basis.
//   * a legacy v1 document (no bookkeeping fields) still reads and still works.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { binary, mockProvider, startCore } from './fixtures.mjs'

const run = promisify(execFile)
const window = 8192
const fact = 'The tide gauge logs the reading at noon.'
const question = 'When is the tide gauge reading logged?'

const ALPHA = 'MEMORY_ALPHA prefers concise units'
const SUMMARY = 'MEMORY_SUMMARY follows the alpha rule of thumb'
const STYLE_LEAD = 'MEMORY_STYLE_LEAD lead with the conclusion'
const STYLE_ASK = 'MEMORY_STYLE_ASK open with the question'
const SLOT_V1 = 'MEMORY_SLOT_V1 close with one sentence'
const SLOT_V2 = 'MEMORY_SLOT_V2 close with a checklist'
const LEGACY = 'MEMORY_LEGACY survives the old document shape'
const GAMMA = 'MEMORY_GAMMA keeps the afternoon slot'

const MARKS = [ALPHA, SUMMARY, STYLE_LEAD, STYLE_ASK, SLOT_V1, SLOT_V2, LEGACY, GAMMA]

function markerFor(system) {
  if (!system.includes('[LEARNING_MEMORY]')) return 'MEMORY_ABSENT'
  for (const mark of MARKS) if (system.includes(mark)) return `MEMORY_${mark.split('_')[1]}`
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

async function setup(t, { reply = providerReply, stream, dir } = {}) {
  const dataDir = dir ?? undefined
  const app = await startCore(dataDir)
  t.after(app.cleanup)
  const provider = await mockProvider({ reply, stream })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connect = (name, isDefault = false) => request('POST', '/api/providers', {
    name, kind: 'openai', base_url: provider.base_url, chat_model: name, is_default: isDefault,
    embedding_model: 'fixture-embedding', source_chat_context_tokens: window,
  })
  const connection = await connect('fixture-chat', true)
  const book = await request('POST', '/api/notebooks', { name: 'R4-T11 book' })
  const other = await request('POST', '/api/notebooks', { name: 'R4-T11 other' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Tide gauge log', kind: 'text', content: fact })
  const memoryUrl = notebook => `/api/notebooks/${notebook.id}/memory`
  const entriesUrl = notebook => `${memoryUrl(notebook)}/entries`
  const memory = notebook => request('GET', memoryUrl(notebook))
  // GET /memory is already the explainable view: scope/epoch, restore
  // generation, per-entry state/basis/dependencies and the minimal ledger all
  // ride on the existing, desktop-allowlisted route.
  const profile = memory
  const setEnabled = (notebook, enabled) => request('PUT', memoryUrl(notebook), { enabled })
  const add = async (notebook, entry) => (await request('POST', entriesUrl(notebook), entry)).entry
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions') && call.body.model === 'fixture-chat')
  const chat = async ({ notebook = book, targetSource = source, session, message = question } = {}) => {
    const sessionId = session?.id ?? (await request('POST', '/api/sessions', { notebook_id: notebook.id, title: 'R4-T11 turn' })).id
    const result = await request('POST', '/api/chat', {
      session_id: sessionId, message, provider_id: connection.id, source_ids: [targetSource.id], mode: 'context',
    })
    return { result, call: chatCalls().at(-1).body, sessionId }
  }
  const askProviders = async () => ({
    plan: await request('POST', '/api/providers', { name: 'fixture-plan', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-plan' }),
    individual: await request('POST', '/api/providers', { name: 'fixture-individual', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-individual' }),
    synthesis: await request('POST', '/api/providers', { name: 'fixture-synthesis', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-synthesis' }),
  })
  const synthesisInput = () => {
    const call = provider.calls.filter(item => item.path.endsWith('/chat/completions') && item.body.model === 'fixture-synthesis').at(-1)
    return call ? JSON.parse(call.body.messages.at(-1).content) : null
  }
  return { app, request, provider, connection, book, other, source, memoryUrl, entriesUrl, memory, profile, setEnabled, add, chat, chatCalls, askProviders, synthesisInput, dataDir: app.dataDir }
}

function entryOf(view, id) {
  const entry = view.entries.find(item => item.id === id)
  assert.ok(entry, `entry ${id} must stay visible in the inventory`)
  return entry
}

function requestText(call, mark) {
  return JSON.stringify(call).includes(mark)
}

test('R4-T11 a revoked basis and its summary dependents leave every request, while history stays', { timeout: 150_000 }, async t => {
  const { request, book, entriesUrl, memory, profile, setEnabled, add, chat, askProviders, synthesisInput } = await setup(t)
  await setEnabled(book, true)
  const alpha = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered', genre: '报告' })
  const summary = await add(book, { text: SUMMARY, kind: 'fact', provenance: 'user_entered', depends_on: [alpha.id] })
  assert.notEqual(alpha.id, summary.id)

  const before = await profile(book)
  assert.deepEqual(entryOf(before, summary.id).depends_on, [alpha.id], 'the dependency edge must be recorded and explainable')
  assert.ok(before.scope.epoch >= 1)

  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'R4-T11 closure' })
  const first = await chat({ session })
  assert.ok(first.call.messages[0].content.includes(ALPHA), 'the declared entry reaches the request')
  assert.ok(first.call.messages[0].content.includes(SUMMARY), 'the dependent summary reaches the request')
  assert.ok(first.result.message.content.includes('MEMORY_ALPHA'))

  const removal = await request('DELETE', `${entriesUrl(book)}/${alpha.id}`)
  assert.ok(removal.lease.history_floor > 0, 'revoking a basis must cut the replay boundary')
  assert.ok(!removal.entries.some(entry => entry.id === alpha.id), 'the revoked entry is gone from the inventory')
  assert.deepEqual(removal.isolated, [summary.id], 'the dependency closure must name every isolated dependent')
  assert.equal(removal.revoked, true, 'the removed id enters the revocation ledger')

  const after = await memory(book)
  const kept = entryOf(after, summary.id)
  assert.equal(kept.text, SUMMARY, 'the dependent stays visible: nothing deletes the user work')
  assert.equal(kept.state, 'isolated')
  assert.equal(kept.state_reason, 'basis_revoked')
  assert.deepEqual(after.excluded, [{ id: summary.id, reason: 'basis_revoked' }])
  assert.deepEqual(after.selected, [])
  assert.equal(after.injectable_count, 0)

  // The revoked text and its dependent summary may not appear anywhere in the
  // next request, not in the system prompt and not in a replayed message.
  const second = await chat({ session, message: 'Another question after the revocation.' })
  assert.equal(requestText(second.call, ALPHA), false, 'the revoked basis must not re-enter the request')
  assert.equal(requestText(second.call, SUMMARY), false, 'the isolated summary must not re-enter the request')
  assert.equal(second.call.messages[0].content.includes('[LEARNING_MEMORY]'), false)
  assert.ok(second.result.message.content.includes('MEMORY_ABSENT'))

  // History keeps the earlier answer visible; revocation is about what is sent.
  const transcript = await request('GET', `/api/sessions/${session.id}`)
  assert.ok(transcript.messages.some(message => message.content.includes('MEMORY_ALPHA')), 'history stays readable')

  // The revocation ledger is minimal: uuid, time, reason. No text, no slot.
  const ledger = (await profile(book)).revoked
  assert.ok(ledger.some(item => item.object_uuid === alpha.id))
  assert.equal(JSON.stringify(ledger).includes(ALPHA), false, 'the ledger must not carry the revoked text')
  assert.equal(JSON.stringify(ledger).includes('报告'), false, 'the ledger must not carry a slot or genre')

  // The shared guard covers the Ask synthesis path as well.
  const askProvidersValue = await askProviders()
  const ask = async () => {
    const job = await request('POST', '/api/search/ask', {
      question: 'What does the tide record show?', notebook_ids: [book.id], search_mode: 'text',
      strategy_provider_id: askProvidersValue.plan.id, answer_provider_id: askProvidersValue.individual.id,
      final_provider_id: askProvidersValue.synthesis.id,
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
  await ask()
  assert.equal(synthesisInput().learning_memory, undefined, 'an isolated summary must not reach Ask')

  // Explicit re-confirmation is the correction path: the user may adopt the
  // dependent again after seeing what happened.
  const corrected = await request('PATCH', `${entriesUrl(book)}/${summary.id}`, { confirmed: true })
  assert.equal(corrected.entry.state, 'active', corrected.entry.state_reason)
  const third = await chat({ session, message: 'Ask again after re-confirming the summary.' })
  assert.ok(third.call.messages[0].content.includes(SUMMARY), 'an explicitly re-confirmed entry works again')
  assert.equal(requestText(third.call, ALPHA), false, 'the deleted basis never comes back with it')
})

test('R4-T11 cyclic dependencies terminate and the whole closure is isolated', { timeout: 120_000 }, async t => {
  const { request, book, entriesUrl, memory, profile, setEnabled, add, chat } = await setup(t)
  await setEnabled(book, true)
  const a = await add(book, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })
  const b = await add(book, { text: SUMMARY, kind: 'fact', provenance: 'user_entered', depends_on: [a.id] })
  const c = await add(book, { text: GAMMA, kind: 'goal', provenance: 'user_entered', depends_on: [b.id] })
  // Close a cycle: A depends on B, B depends on A, C hangs off B.
  await request('PATCH', `${entriesUrl(book)}/${a.id}`, { depends_on: [b.id] })
  const cyclic = await profile(book)
  assert.deepEqual(entryOf(cyclic, a.id).depends_on, [b.id])
  assert.deepEqual(entryOf(cyclic, c.id).depends_on, [b.id])

  // Deleting a root of a cycle must terminate and reach the transitive end.
  const removal = await request('DELETE', `${entriesUrl(book)}/${b.id}`)
  assert.deepEqual([...removal.isolated].sort(), [a.id, c.id].sort(), 'the closure must reach every dependent, once')

  const view = await memory(book)
  assert.equal(entryOf(view, a.id).state, 'isolated')
  assert.equal(entryOf(view, c.id).state, 'isolated')
  assert.deepEqual(view.excluded.map(item => item.reason).sort(), ['basis_revoked', 'basis_revoked'])

  const { call } = await chat({ message: 'After the cyclic revocation.' })
  assert.equal(requestText(call, ALPHA), false, 'the isolated cycle member must not be sent')
  assert.equal(requestText(call, SUMMARY), false, 'the deleted cycle member must not be sent')
  assert.equal(requestText(call, GAMMA), false, 'the transitive dependent must not be sent')
})

test('R4-T11 one key keeps one active value and opposite genres coexist', { timeout: 120_000 }, async t => {
  const { request, book, entriesUrl, memory, profile, setEnabled, add, chat } = await setup(t)
  await setEnabled(book, true)
  const lead = await add(book, { text: STYLE_LEAD, kind: 'preference', provenance: 'user_entered', genre: '报告' })
  const ask = await add(book, { text: STYLE_ASK, kind: 'preference', provenance: 'user_entered', genre: '讲义' })
  let view = await memory(book)
  assert.deepEqual(view.selected.sort(), [lead.id, ask.id].sort(), 'opposite genres in the same slot both stay eligible')

  // The same key and the same value is one item: the second explicit act is an
  // independent confirmation, not a duplicate copy.
  const again = await add(book, { text: STYLE_LEAD, kind: 'preference', provenance: 'user_entered', genre: '报告' })
  assert.equal(again.id, lead.id, 'the same key and value must resolve to the same item')
  view = await memory(book)
  assert.equal(view.entries.length, 2, 'no duplicate item was created')
  const confirmed = entryOf(await profile(book), lead.id)
  assert.ok(confirmed.basis.length >= 2, 'the repeated explicit act is recorded as an independent confirmation')

  // The same key with a contradictory value is disputed and never injected.
  const first = await add(book, { text: SLOT_V1, kind: 'preference', provenance: 'user_entered', genre: '报告', slot: 'closing' })
  const second = await add(book, { text: SLOT_V2, kind: 'preference', provenance: 'user_entered', genre: '报告', slot: 'closing' })
  assert.notEqual(first.id, second.id, 'a conflicting value is stored so the user can inspect it')
  view = await memory(book)
  assert.deepEqual(view.excluded, [
    { id: first.id, reason: 'conflict' },
    { id: second.id, reason: 'conflict' },
  ])
  assert.equal(view.selected.includes(first.id), false)
  assert.equal(view.selected.includes(second.id), false)
  const conflictProfile = await profile(book)
  assert.equal(entryOf(conflictProfile, first.id).state, 'disputed')
  assert.equal(entryOf(conflictProfile, second.id).state, 'disputed')
  const { call } = await chat({ message: 'After the slot conflict.' })
  assert.equal(requestText(call, SLOT_V1), false, 'a disputed value must not be sent')
  assert.equal(requestText(call, SLOT_V2), false, 'the other disputed value must not be sent')
  assert.ok(call.messages[0].content.includes(STYLE_LEAD), 'the unrelated key keeps working')
  assert.ok(call.messages[0].content.includes(STYLE_ASK))

  // Correcting one side of the conflict leaves exactly one active value.
  await request('PATCH', `${entriesUrl(book)}/${first.id}`, { text: SLOT_V2 })
  view = await memory(book)
  assert.ok(view.selected.includes(first.id), 'the corrected value becomes active again')
  assert.equal(view.selected.includes(second.id), false, 'the duplicate copy is not injected twice')
  const duplicate = view.excluded.find(item => item.id === second.id)
  assert.equal(duplicate?.reason, 'duplicate')
  const sent = view.selected.map(id => entryOf(view, id).text)
  assert.equal(sent.filter(text => text === SLOT_V2).length, 1, 'one key sends exactly one value')
})

test('R4-T11 default is off, every item explains its basis, and legacy documents stay readable', { timeout: 150_000 }, async t => {
  const dataDir = path.join(await mkdtemp(path.join(tmpdir(), 'on-r4-11-legacy-')), 'workspace')
  await mkdir(dataDir, { recursive: true })

  let app = await startCore(dataDir)
  let request = app.core.request.bind(app.core)
  const provider = await mockProvider({ reply: providerReply })
  // One deterministic teardown: the core and the mock provider first, the
  // directory last. Windows keeps the SQLite handle until the core exits.
  t.after(async () => {
    await app.cleanup().catch(() => {})
    await provider.close().catch(() => {})
    await rm(path.dirname(dataDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  })
  const connection = await request('POST', '/api/providers', {
    name: 'fixture-chat', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
    embedding_model: 'fixture-embedding', source_chat_context_tokens: window,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-T11 legacy book' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Tide gauge log', kind: 'text', content: fact })
  const memoryUrl = `/api/notebooks/${book.id}/memory`
  const entriesUrl = `${memoryUrl}/entries`
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions') && call.body.model === 'fixture-chat')
  const chat = async message => {
    const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'R4-T11 legacy turn' })
    const result = await request('POST', '/api/chat', {
      session_id: session.id, message, provider_id: connection.id, source_ids: [source.id], mode: 'context',
    })
    return { result, call: chatCalls().at(-1).body }
  }

  // Off by default, and off means nothing is sent even though an entry exists
  // in a foreign notebook.
  const initial = await request('GET', memoryUrl)
  assert.equal(initial.enabled, false, 'memory stays opt-in')
  const initialProfile = await request('GET', memoryUrl)
  assert.equal(initialProfile.scope.read_ok, false)
  assert.equal(initialProfile.restore, null)
  assert.ok(initialProfile.scope.epoch >= 0)
  const off = await chat(question)
  assert.equal(off.call.messages[0].content.includes('[LEARNING_MEMORY]'), false)

  await request('PUT', memoryUrl, { enabled: true })
  const declared = (await request('POST', entriesUrl, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })).entry
  const note = await request('POST', '/api/notes', { notebook_id: book.id, title: 'Plan note', content: 'R4-T11 plan.' })
  const derived = (await request('POST', entriesUrl, { text: SUMMARY, kind: 'fact', provenance: 'from_note', source_ref: note.id })).entry
  const explained = await request('GET', memoryUrl)
  const declaredView = entryOf(explained, declared.id)
  assert.equal(declaredView.origin, 'declared')
  assert.equal(declaredView.state, 'active')
  assert.ok(declaredView.approved_at, 'an explicit declaration records when it was approved')
  assert.equal(declaredView.basis.length, 1)
  assert.equal(declaredView.basis[0].kind, 'declare')
  assert.equal(declaredView.basis[0].actor, 'self')
  const derivedView = entryOf(explained, derived.id)
  assert.equal(derivedView.origin, 'derived')
  assert.equal(derivedView.basis[0].kind, 'declare')
  assert.equal(derivedView.basis[0].actor, 'mixed', 'a derived item names the source and the user act separately')

  // Rewrite the document into the pre-R4 shape: no policy_version, no state,
  // no key hints. An old workspace must read back and keep working.
  await app.cleanup()
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    const legacy = {
      enabled: true,
      entries: [{
        id: 'legacy-entry', text: LEGACY, kind: 'fact', provenance: 'user_entered', enabled: true,
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
      }],
    }
    db.prepare('INSERT OR REPLACE INTO app_settings(key,value) VALUES(?,?)').run(`memory.v1:${book.id}`, JSON.stringify(legacy))
  } finally { db.close() }

  app = await startCore(dataDir)
  request = app.core.request.bind(app.core)
  const legacyView = await request('GET', memoryUrl)
  assert.equal(legacyView.enabled, true)
  assert.deepEqual(legacyView.entries.map(entry => entry.text), [LEGACY])
  const legacyProfile = await request('GET', memoryUrl)
  const legacyEntry = entryOf(legacyProfile, 'legacy-entry')
  assert.equal(legacyEntry.origin, 'legacy', 'older items are explained as legacy, not as a fabricated declaration')
  assert.equal(legacyEntry.state, 'active')
  const legacyChat = await chat(question)
  assert.ok(legacyChat.call.messages[0].content.includes(LEGACY), 'an old workspace keeps injecting its stored items')
})

test('R4-T11 an old backup restore is sealed until the user explicitly accepts it', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-11-restore-'))
  const live = path.join(area, 'workspace')
  const staging = path.join(area, 'staged')
  const archive = path.join(area, 'old-backup.zip')
  await mkdir(live, { recursive: true })

  // A workspace that once held a preference and a summary derived from it.
  let app = await startCore(live)
  let request = app.core.request.bind(app.core)
  const provider = await mockProvider({ reply: providerReply })
  // One deterministic teardown: core and provider first, directory last.
  t.after(async () => {
    await app.cleanup().catch(() => {})
    await provider.close().catch(() => {})
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  })
  const connection = await request('POST', '/api/providers', {
    name: 'fixture-chat', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
    embedding_model: 'fixture-embedding', source_chat_context_tokens: window,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-T11 restored book' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Tide gauge log', kind: 'text', content: fact })
  const memoryUrl = `/api/notebooks/${book.id}/memory`
  const entriesUrl = `${memoryUrl}/entries`
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions') && call.body.model === 'fixture-chat')
  const chat = async message => {
    const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'R4-T11 restore turn' })
    const result = await request('POST', '/api/chat', {
      session_id: session.id, message, provider_id: connection.id, source_ids: [source.id], mode: 'context',
    })
    return { result, call: chatCalls().at(-1).body }
  }

  await request('PUT', memoryUrl, { enabled: true })
  const alpha = (await request('POST', entriesUrl, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })).entry
  await request('POST', entriesUrl, { text: SUMMARY, kind: 'fact', provenance: 'user_entered', depends_on: [alpha.id] })
  const first = await chat(question)
  assert.ok(first.call.messages[0].content.includes(ALPHA))
  await app.cleanup()

  // The backup is taken before the revocation.
  await run(binary, ['--workspace-backup', live, archive])

  // Revoke now. The live database holds the revocation ledger; the archive does not.
  app = await startCore(live)
  request = app.core.request.bind(app.core)
  await request('DELETE', `${entriesUrl}/${alpha.id}`)
  const revoked = await chat('After the revocation, before the restore.')
  assert.equal(requestText(revoked.call, ALPHA), false)
  await app.cleanup()

  // Restore the old backup into a fresh staged workspace and open it.
  await mkdir(staging, { recursive: true })
  await run(binary, ['--workspace-unpack', archive, staging])
  app = await startCore(staging)
  request = app.core.request.bind(app.core)

  const memory = await request('GET', memoryUrl)
  assert.ok(memory.restore, 'the restored workspace must report that it came from a backup')
  assert.equal(memory.entries.some(entry => entry.text === ALPHA), true, 'the restored data is visible to review')
  const sealed = entryOf(memory, alpha.id)
  assert.equal(sealed.state, 'restored')
  assert.equal(sealed.state_reason, 'restore_unverified')
  assert.ok(memory.excluded.some(item => item.id === alpha.id && item.reason === 'restore_unverified'))
  assert.equal(memory.injectable_count, 0, 'an unverified restore injects nothing')

  const restoredChat = await chat('After the old backup restore.')
  assert.equal(restoredChat.call.messages[0].content.includes('[LEARNING_MEMORY]'), false,
    'an old backup may not silently resurrect a revoked item')
  assert.equal(requestText(restoredChat.call, ALPHA), false)
  assert.equal(requestText(restoredChat.call, SUMMARY), false)

  const profile = await request('GET', memoryUrl)
  assert.ok(profile.restore?.marker, 'the restore generation is recorded')
  assert.equal(profile.scope.epoch >= 1, true)

  // A stale epoch is refused: the decision must be made against what the user saw.
  await assert.rejects(
    request('PUT', memoryUrl, { enabled: true, epoch: profile.scope.epoch + 5, acknowledge_restore: true }),
    error => error.status === 409 || error.status === 400,
    'an acknowledgement with a stale epoch must be refused',
  )

  // Only an explicit acknowledgement releases the restored items.
  const accepted = await request('PUT', memoryUrl, { enabled: true, epoch: profile.scope.epoch, acknowledge_restore: true })
  assert.equal(entryOf(accepted, alpha.id).state, 'active')
  assert.equal(accepted.excluded.some(item => item.id === alpha.id), false)
  const afterAccept = await chat('After accepting the restored data.')
  assert.ok(afterAccept.call.messages[0].content.includes(ALPHA), 'the accepted restored item is usable again')
})
