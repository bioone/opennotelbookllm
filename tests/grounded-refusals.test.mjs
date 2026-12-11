import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mockProvider, startCore } from './fixtures.mjs'

const calibration = 'The alarm delay at room temperature is 42 ms.'
const conflicting = 'The alarm delay at room temperature is 58 ms.'
const heated = 'The alarm delay in the heated chamber is 58 ms.'
const withheld = 'PRIVATE_SELECTED_OUTSIDE: pressure is 932 kPa.'
const invented = 'FABRICATED_RAW_RESULT: pressure is 932 kPa.'
const structured = (outcome, answer, evidence = []) => JSON.stringify({ outcome, answer, evidence })

function citation(prompt, quote) {
  const start = prompt.indexOf(quote)
  assert(start >= 0, 'the simulated model must actually receive the cited quote')
  const labels = [...prompt.slice(0, start).matchAll(/^\s*\[(\d+)\]/gm)]
  assert(labels.length > 0)
  return { ref: Number(labels.at(-1)[1]), quote }
}

function model(body) {
  const prompt = body.messages.at(-1).content
  const all = body.messages.map(message => message.content).join('\n')
  assert(!all.includes(withheld))
  assert(!all.includes(invented), 'canonical refusal also protects subsequent prompt history')
  if (prompt.includes('UNSUPPORTED_QUESTION')) return structured('insufficient', invented)
  if (prompt.includes('LABEL_PREFIX')) {
    const first = citation(prompt, calibration)
    const second = citation(prompt, conflicting)
    const swapped = prompt.includes('SWAPPED_LABELS')
    const body = swapped
      ? `Group A: [${first.ref}] 58 ms.\nGroup B: [${second.ref}] 42 ms.`
      : `Group A: [${first.ref}] 42 ms.\nGroup B: [${second.ref}] 58 ms.`
    return structured('answered', body, [first, second])
  }
  if (prompt.includes('PLAIN_MISQUOTE')) return 'The alarm delay was 900 ms [1].'
  if (prompt.includes('INVALID_PROOF')) {
    const valid = citation(prompt, calibration)
    return structured('answered', `An ungrounded claim [${valid.ref}].`, [{ ...valid, quote: 'A nonexistent proof.' }])
  }
  const first = citation(prompt, calibration)
  if (prompt.includes('INVENTED_MEASURE')) {
    return structured('answered', `The delay was 900 ms [${first.ref}].`, [first])
  }
  if (prompt.includes('CONVERSION_QUESTION')) {
    return structured('answered', `That is 0.042 s, or 42 ms [${first.ref}].`, [first])
  }
  if (prompt.includes('CONFLICT_QUESTION')) {
    const second = citation(prompt, conflicting)
    return structured('conflict',
      `The room-temperature records disagree: 42 ms [${first.ref}] and 58 ms [${second.ref}].`, [first, second])
  }
  if (prompt.includes('DIFFERENT_CONDITIONS')) {
    const second = citation(prompt, heated)
    return structured('answered',
      `At room temperature the delay is 42 ms [${first.ref}]; in the heated chamber it is 58 ms [${second.ref}].`, [first, second])
  }
  if (prompt.includes('PARTIAL_QUESTION')) {
    return structured('partial', `The recorded alarm delay is 42 ms [${first.ref}].`, [first])
  }
  return structured('answered', `The delay is 42 ms at room temperature [${first.ref}].`, [first])
}

async function setup(t, options = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: model, ...options })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Grounded fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-evidence', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'Alarm evidence' })
  const outside = await request('POST', '/api/notebooks', { name: 'Outside scope' })
  const add = (notebook, title, content) => request('POST', '/api/sources', {
    notebook_id: notebook.id, title, content, kind: 'text',
  })
  const record = await add(book, 'Calibration log', calibration)
  const second = await add(book, 'Independent record', conflicting)
  const warm = await add(book, 'Heated chamber log', heated)
  await add(book, 'Unselected pressure record', withheld)
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'Scoped questions' })
  const sourceBase = `/api/notebooks/${book.id}/sources/${record.id}/chat/sessions`
  const sourceSession = await request('POST', sourceBase, { title: 'Only the calibration log' })
  const sourcePath = `${sourceBase}/${sourceSession.id}`
  return { app, provider, request, book, outside, record, second, warm, session, sourcePath }
}

const kind = (message, result) => message.answer_outcome?.kind ?? result?.outcome?.kind

async function streamResult(core, path, body) {
  const response = await fetch(`http://127.0.0.1:${core.port}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200, `unexpected HTTP ${response.status}`)
  let buffer = ''
  let complete = null
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const line = frame.split('\n').find(value => value.startsWith('data: '))
      if (!line) continue
      const event = JSON.parse(line.slice(6))
      if (event.type === 'error') assert.fail(event.message)
      if (event.type === 'complete') complete = event.result
    }
  }
  assert.ok(complete, 'the stream must publish a complete result')
  return complete
}

// R2-T06. A new answer that did not carry the structured envelope can never be
// published as cited: its labels were never checked quote by quote. It stays
// readable as an explicitly unverified answer, in the buffered and streamed
// notebook and source entrances alike, and an answer restored from a bundle
// that predates outcomes gets the same marker.
test('R2-T06: a plain-text reply is unverified, never cited, in all four entrances', { timeout: 60_000 }, async t => {
  const { app, request, book, record, session, sourcePath } = await setup(t)
  const question = 'PLAIN_MISQUOTE: what is the alarm delay?'
  const explain = 'Paraphrase recovery: when does the buzzer react?'

  const chat = await request('POST', '/api/chat', { session_id: session.id, message: question, source_ids: [record.id] })
  assert.equal(kind(chat.message, chat), 'legacy_unverified')
  assert.equal(chat.outcome.reason, 'citations_present')
  assert.match(chat.message.content, /900 ms/, 'the reply stays readable')
  assert.ok(chat.message.citations.length > 0, 'its snapshot stays readable, but unverified')

  const turn = (await request('POST', `${sourcePath}/messages`, { message: question })).turn
  assert.equal(turn.answer_outcome, 'legacy_unverified')
  assert.match(turn.answer, /900 ms/)

  const streamedChat = await streamResult(app.core, '/api/chat/stream', { session_id: session.id, message: question, mode: 'context', source_ids: [record.id] })
  assert.equal(kind(streamedChat.message, streamedChat), 'legacy_unverified')
  assert.match(streamedChat.message.content, /900 ms/)

  const streamedTurn = await streamResult(app.core, `${sourcePath}/messages/stream`, { message: question })
  assert.equal(streamedTurn.turn.answer_outcome, 'legacy_unverified')
  assert.match(streamedTurn.turn.answer, /900 ms/)

  // A correct structured answer in the same sessions is still cited, so the
  // marker above is about the envelope, not about the entrance.
  const cited = await request('POST', '/api/chat', { session_id: session.id, message: explain, source_ids: [record.id], mode: 'retrieval' })
  assert.equal(kind(cited.message, cited), 'cited')

  // An answer restored from a bundle that predates outcomes stays readable and
  // is marked legacy_unverified rather than cited.
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  const legacy = structuredClone(bundle)
  for (const item of legacy.sessions) {
    for (const message of item.messages) {
      if (message.role === 'assistant') delete message.answer_outcome
    }
  }
  const clean = await startCore()
  t.after(clean.cleanup)
  const imported = await clean.core.request('POST', '/api/import', { bundle: legacy })
  const workspace = await clean.core.request('GET', `/api/notebooks/${imported.id}/workspace`)
  const messages = (await clean.core.request('GET', `/api/sessions/${workspace.sessions[0].id}`)).messages
  const assistant = messages.filter(message => message.role === 'assistant')
  assert.ok(assistant.length >= 3)
  assert.ok(assistant.every(message => message.answer_outcome?.kind === 'legacy_unverified'), JSON.stringify(assistant.map(message => message.answer_outcome)))
  assert.ok(assistant.some(message => message.content.includes('900 ms')), 'the old text stays readable')
})
function canonical(message) {
  const text = message.content ?? message.answer
  assert.match(text, /依据不足|无法根据/)
  assert.doesNotMatch(text, /FABRICATED_RAW_RESULT|932 kPa/)
  assert.equal(message.citations.length, 0)
}

test('notebook chat distinguishes evidence, insufficiency, partial answers and conflict across save/reopen', { timeout: 35_000 }, async t => {
  const { app, request, book, record, second, warm, session } = await setup(t)
  const body = (message, source_ids = [record.id], mode = 'context') =>
    ({ session_id: session.id, message, source_ids, mode })
  const ask = (message, sourceIds, mode) => request('POST', '/api/chat', body(message, sourceIds, mode))

  const missing = await ask('UNSUPPORTED_QUESTION: What was the pressure?')
  assert.equal(kind(missing.message, missing), 'insufficient_evidence')
  canonical(missing.message)
  const { note } = await request('POST', `/api/notebooks/${book.id}/messages/${missing.message.id}/save-as-note`, {
    title: 'Pressure evidence gap', request_id: randomUUID(),
  })
  const saved = await request('GET', `/api/notes/${note.id}`)
  assert.match(saved.origin.original_answer, /依据不足|无法根据/)
  assert.equal(saved.origin.snapshots.length, 0)
  assert.doesNotMatch(saved.content, /FABRICATED_RAW_RESULT/)

  const answered = await ask('Paraphrase recovery: when does the buzzer react?', [record.id], 'retrieval')
  assert.equal(kind(answered.message, answered), 'cited')
  assert.match(answered.message.content, /42 ms/)
  assert.equal(answered.message.citations[0].source_id, record.id)
  const converted = await ask('CONVERSION_QUESTION: What is the equivalent value in seconds?')
  assert.equal(kind(converted.message, converted), 'cited')
  assert.match(converted.message.content, /0\.042 s/)

  const partial = await ask('PARTIAL_QUESTION: What are the delay and pressure?')
  assert.equal(kind(partial.message, partial), 'partial_evidence')
  assert.match(partial.message.content, /42 ms/)
  assert.equal(partial.message.citations.length, 1)
  const disputed = await ask('CONFLICT_QUESTION: What do the same-condition logs report?', [record.id, second.id])
  assert.equal(kind(disputed.message, disputed), 'conflicting_evidence')
  assert.match(disputed.message.content, /42 ms/)
  assert.match(disputed.message.content, /58 ms/)
  assert.deepEqual(new Set(disputed.message.citations.map(c => c.source_id)), new Set([record.id, second.id]))
  const byCondition = await ask('DIFFERENT_CONDITIONS: Compare room temperature with the heated chamber.', [record.id, warm.id])
  assert.equal(kind(byCondition.message, byCondition), 'cited')
  assert.match(byCondition.message.content, /heated chamber/)
  assert.equal(byCondition.message.citations.length, 2)

  await assert.rejects(ask('INVALID_PROOF'), error => [400, 422, 502].includes(error.status))
  await assert.rejects(ask('INVENTED_MEASURE'), error => [400, 422, 502].includes(error.status))
  const sessionPath = `/api/sessions/${session.id}`
  assert.equal((await request('GET', sessionPath)).messages.length, 12, 'an invalid proof cannot publish a half turn')
  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const turns = (await read('GET', sessionPath)).messages.filter(item => item.role === 'assistant')
    assert.deepEqual(turns.map(turn => turn.answer_outcome?.kind),
      ['insufficient_evidence', 'cited', 'cited', 'partial_evidence', 'conflicting_evidence', 'cited'])
    canonical(turns[0])
  } finally { await reopened.cleanup() }
})

test('single-source refusal remains saveable, idempotent and survives v16 portable restore', { timeout: 45_000 }, async t => {
  const { request, book, outside, record, sourcePath } = await setup(t)
  const mess = `${sourcePath}/messages`
  const { turn } = await request('POST', mess, { message: 'UNSUPPORTED_QUESTION: pressure?' })
  canonical(turn)
  assert.equal(turn.answer_outcome, 'insufficient')
  const action = `${mess}/${turn.id}/save-as-note`
  const payload = { request_id: randomUUID(), title: 'Insufficient source evidence' }
  const saved = await request('POST', action, payload)
  assert.equal((await request('POST', action, payload)).id, saved.id)
  const note = await request('GET', `/api/notes/${saved.id}`)
  assert.match(note.origin.original_answer, /依据不足|无法根据/)
  assert.deepEqual(note.origin.snapshots, [])
  assert.doesNotMatch(note.content, /FABRICATED_RAW_RESULT/)
  await assert.rejects(request('POST', action.replace(book.id, outside.id), { request_id: randomUUID() }),
    error => [400, 404].includes(error.status))

  const supported = (await request('POST', mess, { message: 'What is the recorded delay?' })).turn
  assert.equal(supported.answer_outcome, 'answered')
  assert.match(supported.answer, /42 ms/)
  assert.equal(supported.citations[0].source_id, record.id)
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 16)
  const clean = await startCore()
  t.after(clean.cleanup)
  const restore = clean.core.request.bind(clean.core)
  const imported = await restore('POST', '/api/import', { bundle })
  const work = await restore('GET', `/api/notebooks/${imported.id}/workspace`)
  const importedRecord = work.sources.find(item => item.title === 'Calibration log')
  const sessions = `/api/notebooks/${imported.id}/sources/${importedRecord.id}/chat/sessions`
  const [loaded] = await restore('GET', sessions)
  const recovered = (await restore('GET', `${sessions}/${loaded.id}`)).turns
  assert.deepEqual(recovered.map(item => item.answer_outcome), ['insufficient', 'answered'])
  assert.match(recovered[1].answer, /42 ms/)
  canonical(recovered[0])
})

test('a long legacy source excerpt saves and round-trips as the exact note snapshot', { timeout: 25_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => 'The archived entry is documented [1].' })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Legacy source response', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture',
    is_default: true, source_chat_context_tokens: 65536,
  })
  const notebook = await request('POST', '/api/notebooks', { name: 'Legacy field notes' })
  const content = 'Daily observation on the north river. '.repeat(55)
  const source = await request('POST', '/api/sources', { notebook_id: notebook.id, title: 'North river', kind: 'text', content })
  const sessions = `/api/notebooks/${notebook.id}/sources/${source.id}/chat/sessions`
  const session = await request('POST', sessions, { title: 'Read the archive' })
  const messages = `${sessions}/${session.id}/messages`
  const { turn } = await request('POST', messages, { message: 'What does the archived entry document?' })
  assert.equal(turn.citations.length, 1)
  const [citation] = turn.citations
  assert.equal(citation.kind, 'source_excerpt')
  assert.equal(citation.content.length, 2090)
  assert.equal(citation.content, content)
  const note = await request('POST', `${messages}/${turn.id}/save-as-note`, { request_id: randomUUID() })
  assert.deepEqual(note.origin.snapshots, [citation])

  const bundle = await request('GET', `/api/notebooks/${notebook.id}/export`)
  assert.equal(bundle.version, 16)
  const clean = await startCore()
  t.after(clean.cleanup)
  const read = clean.core.request.bind(clean.core)
  const copy = await read('POST', '/api/import', { bundle })
  const restored = await read('GET', `/api/notebooks/${copy.id}/workspace`)
  const saved = await read('GET', `/api/notes/${restored.notes.find(item => item.title === note.title).id}`)
  assert.equal(saved.origin.original_answer, turn.answer)
  assert.equal(saved.origin.snapshots[0].content, content)
  assert.equal(saved.origin.snapshots[0].content_hash, citation.content_hash)
  const target = await read('GET', `/api/notebooks/${copy.id}/notes/${saved.id}/citations/${citation.label}/resolve`)
  assert.equal(target.status, 'snapshot_only', 'the legacy citation has no immutable chunk locator')
  assert.equal(target.open_current, false)
  assert.equal(target.citation.content, content)
  assert.equal(provider.calls.length, 1)
})

// R2-T12. A heading or a list marker before the first label must not flip how
// the whole answer's numbers are attributed: every claim is checked against the
// label it actually sits beside. Swapping two labels' numbers still fails.
test('R2-T12: a prefix label after a heading is checked at its own claim, and swapped numbers still fail', { timeout: 30_000 }, async t => {
  const { request, record, second, session } = await setup(t)
  const ask = question => request('POST', '/api/chat', { session_id: session.id, message: question, source_ids: [record.id, second.id], mode: 'context' })
  const answered = await ask('LABEL_PREFIX: compare the recorded delays')
  assert.equal(answered.outcome.kind, 'cited')
  assert.match(answered.message.content, /Group A: \[1\] 42 ms/)
  assert.match(answered.message.content, /Group B: \[2\] 58 ms/)
  assert.equal(answered.message.citations.length, 2)

  await assert.rejects(ask('LABEL_PREFIX SWAPPED_LABELS: compare the recorded delays'), error => error.status === 502)
})
