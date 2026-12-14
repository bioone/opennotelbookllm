// T08/R2-T06. "No evidence, no citation" has to be an observable result instead
// of a silent pass. A notebook turn now reports what it stood on:
//   legacy_unverified     - a plain-text reply: readable, but no quote was checked
//   cited                 - a structured answer whose quotes were verified
//   model_omitted         - evidence matched, but the reply carried no [n] label
//   insufficient_evidence - the turn's own ranking matched nothing to cite
// Only the last one is a judgement the system made, and only there does the
// saved answer name the missing basis itself.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

// The reader renders this marker as an explicit notice, so the string is a
// contract between the core and the desktop UI rather than a log line.
const MARKER = '> 依据不足：'
// One reply text for both zero-citation turns: only the evidence differs
// between them, so the outcome cannot be explained by the wording.
const UNCITED = '本次资料没有给出与该问题相关的结论。'
const MATCHING = 'NO_LABEL 潮位计如何保留原始记录？'
const UNRELATED = 'NO_LABEL quarterly salary forecast for 2031'
const SOURCE = '潮位计必须在同一基准点校准，读数与原始记录同时保留。'.repeat(40)

const answer = latest => {
  const prompt = String(latest)
  if (prompt.includes('NO_LABEL')) return UNCITED
  if (prompt.includes('UNIQUE_STRUCTURED_QUESTION')) {
    return JSON.stringify({
      outcome: 'answered',
      answer: '唯一的基准记录用于结构化回答验证。[1]',
      evidence: [{ ref: 1, quote: '唯一的基准记录用于结构化回答验证。' }],
    })
  }
  return '读数与原始记录同时保留。[1]'
}

async function seed(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: body => answer(body.messages?.at(-1)?.content) })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Outcome fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '依据' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '潮位计记录', kind: 'text', content: SOURCE,
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '依据会话' })
  return { app, request, provider, book, source, session }
}

test('T08: a turn distinguishes unverified plain text, model omissions and insufficient evidence, and verifies a structured answer', { timeout: 30_000 }, async t => {
  const { request, provider, book, source, session } = await seed(t)

  // 1. Evidence that matches, but a plain-text reply: the label is kept for
  //    reading and the turn is explicitly unverified, never cited.
  const cited = await request('POST', '/api/chat', {
    session_id: session.id, message: '潮位计如何保留原始记录？', source_ids: [source.id],
  })
  assert.equal(cited.outcome.kind, 'legacy_unverified')
  assert.equal(cited.outcome.reason, 'citations_present')
  assert.equal(cited.outcome.citation_count, 1)
  assert.ok(cited.outcome.matched_items > 0, `a matching question must reach evidence: ${JSON.stringify(cited.outcome)}`)
  assert.equal(cited.outcome.relevance_measured, true)
  assert.ok(cited.outcome.evidence_items > 0)
  assert.equal(cited.message.citations[0].label, 1)
  assert.ok(!cited.message.content.includes(MARKER), 'an unverified answer is not a refusal')

  // 2. The same evidence, a reply the model left uncited. It still saves, and
  //    the turn says which side dropped the citation.
  const omitted = await request('POST', '/api/chat', {
    session_id: session.id, message: MATCHING, source_ids: [source.id],
  })
  assert.equal(omitted.outcome.kind, 'model_omitted_citations')
  assert.equal(omitted.outcome.reason, 'reply_had_no_labels')
  assert.ok(omitted.outcome.matched_items > 0, 'the evidence did match; this is the model side')
  assert.equal(omitted.outcome.citation_count, 0)
  assert.deepEqual(omitted.message.citations, [], 'a zero citation reply must still save cleanly')
  assert.equal(omitted.message.content, UNCITED, 'the reply is saved as the model wrote it')
  assert.ok(!omitted.message.content.includes(MARKER), 'a model side omission is not a system refusal')

  // 3. Reverse check. The same reply text over evidence the ranking never
  //    reached. The witness is the same ranking the turn used: the question must
  //    match nothing at all, or the comparison proves nothing.
  const probe = await request('POST', '/api/search', { notebook_id: book.id, query: UNRELATED, mode: 'text' })
  assert.deepEqual(probe.results, [], 'the unrelated question must match no stored text')
  const missing = await request('POST', '/api/chat', {
    session_id: session.id, message: UNRELATED, source_ids: [source.id],
  })
  assert.equal(missing.outcome.kind, 'insufficient_evidence')
  assert.equal(missing.outcome.reason, 'retrieval_matched_nothing')
  assert.equal(missing.outcome.matched_items, 0, 'nothing the turn sent was measured as relevant')
  assert.notEqual(missing.outcome.kind, omitted.outcome.kind, 'the same reply text must not hide a different evidence state')
  assert.deepEqual(missing.message.citations, [])
  assert.ok(missing.message.content.startsWith(MARKER), 'the saved answer must name the missing basis')
  assert.ok(!missing.message.content.includes(UNCITED), 'a refusal must not carry the unverified model prose')

  // Every turn saved once, in order, and the state is readable back.
  // 4. A correct structured answer is still verified: the envelope is what
  //    'cited' means now.
  const unique = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '唯一记录', content: '唯一的基准记录用于结构化回答验证。',
  })
  const structuredCited = await request('POST', '/api/chat', {
    session_id: session.id, message: 'UNIQUE_STRUCTURED_QUESTION', source_ids: [unique.id],
  })
  assert.equal(structuredCited.outcome.kind, 'cited')
  assert.equal(structuredCited.outcome.reason, 'verified_excerpts')
  assert.equal(structuredCited.message.citations[0].label, 1)

  const history = await request('GET', `/api/sessions/${session.id}`)
  assert.deepEqual(history.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  assert.equal(history.messages[3].content, UNCITED)
  assert.ok(!history.messages[3].content.includes(MARKER))
  assert.equal(history.messages[5].content, missing.message.content)
  assert.deepEqual(history.messages[5].answer_outcome, missing.outcome)
  assert.equal(history.messages[7].answer_outcome.kind, 'cited')
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${missing.message.id}/save-as-note`, {
    title: '待补资料的问题', request_id: crypto.randomUUID(),
  })
  assert.equal(saved.note.origin.original_answer, missing.message.content)
  assert.deepEqual(saved.note.origin.snapshots, [])
  assert.equal(provider.calls.length, 4, 'every turn was answered by the model, none was silently dropped')
})

test('a paraphrased zero-hit question can still cite exact proof from the actual fallback', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const quote = '该次复核通过了质量检查。'
  const provider = await mockProvider({ reply: body => {
    assert.ok(body.messages.at(-1).content.includes(quote), 'the exact original reached the model')
    return JSON.stringify({
      outcome: 'answered', answer: 'It passed the quality check. [1]',
      evidence: [{ ref: 1, quote }],
    })
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Exact excerpt fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '跨语言资料' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '测试记录', content: `说明。\n${quote}\n初始条件已核实。`,
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '跨语言问答' })
  const result = await request('POST', '/api/chat', {
    session_id: session.id, message: 'Did the review pass?', mode: 'retrieval', source_ids: [source.id],
  })
  assert.equal(result.outcome.matched_items, 0)
  assert.equal(result.outcome.kind, 'cited')
  assert.equal(result.outcome.reason, 'verified_excerpts')
  assert.equal(result.message.citations[0].content, quote)
  assert.ok(result.message.citations[0].excerpt_anchor.start_char > 0)
  const history = await request('GET', `/api/sessions/${session.id}`)
  assert.deepEqual(history.messages[1].answer_outcome, result.outcome)
})

test('T08: a streaming turn reports the same outcome as the buffered one', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const stream = async (body, res) => {
    if (!body.stream) return false
    const content = answer(body.messages?.at(-1)?.content)
    const frame = value => `data: ${JSON.stringify(value)}\r\n\r\n`
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(
      frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
      + frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      + 'data: [DONE]\r\n\r\n',
    )
    return true
  }
  const provider = await mockProvider({ reply: body => answer(body.messages?.at(-1)?.content), stream })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Outcome stream fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '依据流式' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '潮位计记录', kind: 'text', content: SOURCE })
  const buffered = await request('POST', '/api/sessions', { notebook_id: book.id, title: '缓冲' })
  const streamed = await request('POST', '/api/sessions', { notebook_id: book.id, title: '流式' })

  const one = await request('POST', '/api/chat', { session_id: buffered.id, message: UNRELATED, source_ids: [source.id] })
  const terminal = await until(events(response(app.core, 'POST', '/api/chat/stream', {
    session_id: streamed.id, message: UNRELATED, source_ids: [source.id],
  })), 'complete')
  assert.equal(one.outcome.kind, 'insufficient_evidence')
  assert.deepEqual(terminal.result.outcome, one.outcome, 'the two HTTP modes must report the same grounding')
  assert.ok(terminal.result.message.content.includes(MARKER))
  const history = await request('GET', `/api/sessions/${streamed.id}`)
  assert.ok(history.messages[1].content.includes(MARKER), 'the streamed turn publishes the same answer it reported')
})

test('T08: full-text mode never claims the system found no evidence', { timeout: 30_000 }, async t => {
  const { request, source, session } = await seed(t)
  // The user asked for the whole context, so the ranking is not the check. A
  // reply that cites nothing is the model's omission, and the saved answer says
  // nothing the system did not measure.
  const result = await request('POST', '/api/chat', {
    session_id: session.id, message: UNRELATED, source_ids: [source.id], mode: 'context',
  })
  assert.equal(result.outcome.kind, 'model_omitted_citations')
  assert.equal(result.outcome.relevance_measured, false)
  assert.equal(result.outcome.matched_items, 0)
  assert.ok(!result.message.content.includes(MARKER), 'an explicit full-text turn is not a system refusal')
})

test('T08: a label outside the sent evidence is still a hard error, not an outcome', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '这条回答引用了一个不存在的编号。[999]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Outcome fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '伪造编号' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '潮位计记录', kind: 'text', content: SOURCE })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '伪造会话' })
  await assert.rejects(
    request('POST', '/api/chat', { session_id: session.id, message: '潮位计如何保留原始记录？', source_ids: [source.id] }),
    /不在提供的证据中/,
  )
  const history = await request('GET', `/api/sessions/${session.id}`)
  assert.deepEqual(history.messages, [], 'an invalid label must not commit a partial turn')
})

// R3-T02. Keep both the false-positive and false-negative sides of attribution.
test('R3-T02: a claim cannot borrow a neighbouring reference quantity', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const recordA = 'Record A measured an alarm delay of 42 ms.'
  const recordB = 'Record B measured an alarm delay of 900 ms.'
  let render
  const provider = await mockProvider({ reply: body => {
    const prompt = String(body.messages.at(-1).content)
    const refOf = quote => {
      const at = prompt.indexOf(quote)
      assert.ok(at >= 0, 'both originals reached the model')
      const labels = [...prompt.slice(0, at).matchAll(/^\s*\[(\d+)\]/gm)]
      assert.ok(labels.length)
      return Number(labels.at(-1)[1])
    }
    const a = refOf(recordA), b = refOf(recordB)
    return JSON.stringify({
      outcome: 'answered',
      answer: render(a, b),
      evidence: [{ ref: a, quote: '42 ms' }, { ref: b, quote: '900 ms' }],
    })
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Borrow fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '借用检查' })
  const a = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Record A', kind: 'text', content: recordA,
  })
  const b = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Record B', kind: 'text', content: recordB,
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '借用会话' })
  const ask = answer => {
    render = answer
    return request('POST', '/api/chat', {
      session_id: session.id, message: 'Compare the alarm delays of Record A and Record B.',
      source_ids: [a.id, b.id], mode: 'context',
    })
  }
  await assert.rejects(ask((x, y) => `Record A: 42 ms [${x}]. Record B: 42 ms [${y}].`), /数值或单位/)
  await assert.rejects(ask((x, y) => `甲为 42 ms [${x}]，乙为 42 ms（满载条件下）[${y}]。`), /数值或单位/)
  const history = await request('GET', `/api/sessions/${session.id}`)
  assert.deepEqual(history.messages, [], 'a borrowed quantity must not commit a cited turn')
  const valid = await ask((x, y) => `甲为 42 ms [${x}]，乙为 900 ms（满载条件下）[${y}]。`)
  assert.equal(valid.outcome.kind, 'cited')
  const postfix = await ask((x, y) => `A: .042 s. [${x}] B: 900 ms. [${y}]`)
  assert.equal(postfix.outcome.kind, 'cited')
})

// Local SSE helpers: the streaming turn has to carry the same outcome object.
async function response(core, method, path, body, signal) {
  return fetch(`http://127.0.0.1:${core.port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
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
      const line = frame.split('\n').find(part => part.startsWith('data: '))
      if (line) yield JSON.parse(line.slice(6))
    }
  }
  assert.equal(buffer.trim(), '')
}
async function until(stream, type) {
  for await (const event of stream) {
    if (event.type === 'error') assert.fail(`stream failed: ${event.message}`)
    if (event.type === type) return event
  }
  assert.fail(`stream ended before a ${type} event`)
}
