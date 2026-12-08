// T06 / E06 acceptance matrix: the protocol asks for 4K, 8K and a long window,
// Chinese and English, a long history, an answer on the first page and an answer
// on the last page, with a model endpoint that refuses an over-budget body and a
// comparison against the build from before the routing work.
//
// Every case measures the request that the endpoint actually received, and the
// endpoint itself is the one that rejects. Measured numbers are also written as
// JSON when ON_E06_MATRIX names a path, so the E06 receipt can carry the numbers
// this run observed instead of a summary written by hand.
//
// What this file does NOT prove: that a real provider tokenizes like this
// estimate, that any answer is correct, or that the desktop renders anything —
// the reader half is a separate Electron run.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { startCore } from './fixtures.mjs'
import { budgetProvider, outboundBytes, outputReserve } from './budget-fixture.mjs'
import { MARKER, PAGES, QUESTION, headAnswerPages, longPages, replyFor, shortPages } from './context-fixture.mjs'

const MATRIX_OUT = process.env.ON_E06_MATRIX || ''
const measured = []

after(async () => {
  if (!MATRIX_OUT || measured.length === 0) return
  await mkdir(path.dirname(MATRIX_OUT), { recursive: true })
  await writeFile(MATRIX_OUT, JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, cases: measured }, null, 2) + '\n')
})

const response = (core, method, path, body) => fetch(`http://127.0.0.1:${core.port}${path}`, {
  method, headers: { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
  signal: AbortSignal.timeout(30_000),
})

async function workspace(t, { pages, window, label, lang = 'zh', budgetOverride, kind = 'pdf' }) {
  const app = await startCore()
  t.after(app.cleanup)
  const model = await budgetProvider({ window, budgetOverride, label, reply: replyFor(lang) })
  t.after(model.close)
  const request = async (method, path, body) => {
    const reply = await response(app.core, method, path, body)
    if (!reply.ok) {
      const detail = model.failures.length ? `\nfixture failures: ${model.failures.join('\n')}` : ''
      throw new Error(`${method} ${path} → HTTP ${reply.status} ${await reply.text()}${detail}`)
    }
    return reply.json()
  }
  await request('POST', '/api/providers', {
    name: `${label} provider`, kind: 'openai', base_url: model.base_url, chat_model: 'fixture-chat',
    is_default: true, source_chat_context_tokens: window,
  })
  const book = await request('POST', '/api/notebooks', { name: `${label} notebook` })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: `${label} source`, kind,
    ...(kind === 'pdf' ? { pages } : { content: pages.map(page => page.text).join('\n') }),
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: `${label} session` })
  const ask = (message = QUESTION[lang], sessionId = session.id) =>
    request('POST', '/api/chat', { session_id: sessionId, message, source_ids: [source.id] })
  return { request, book, source, session, model, app, ask }
}

/** Everything the matrix records for one case, measured rather than assumed. */
function record(id, { window, lang, plan, model, pages, detail }) {
  const chat = model.chatCalls()
  const last = chat.at(-1)
  const entry = {
    id, window, lang, pages: pages.length, chunks: detail.chunks.length, characters: detail.content.length,
    marker: MARKER[lang],
    chat_calls: chat.length,
    rejected_by_endpoint: model.rejections.length,
    outbound_bytes: last?.bytes ?? null,
    input_budget_bytes: window - outputReserve(window),
    mode: plan.coverage.mode,
    sections_total: plan.coverage.sections_total,
    sections_covered: plan.coverage.sections_covered,
    tails_total: plan.coverage.tails_total,
    tails_covered: plan.coverage.tails_covered,
    tail_covered: plan.coverage.tail_covered,
    coverage_items: plan.coverage.coverage_items,
    coverage_swaps: plan.coverage.coverage_swaps,
    history_pairs_included: plan.history_pairs_included,
    history_pairs_omitted: plan.history_pairs_omitted,
    evidence_count: plan.evidence_count,
    request_estimate_tokens: plan.estimate.request_estimate_tokens,
    margin_estimate_tokens: plan.estimate.margin_estimate_tokens,
    encoding: plan.encoding,
    sent_pages: plan.evidence_chunk_ids.map(chunkId => detail.chunks.find(chunk => chunk.id === chunkId)?.page ?? null),
  }
  measured.push(entry)
  return entry
}

for (const window of [4096, 8192, 16384]) {
  for (const lang of ['zh', 'en']) {
    const id = `e06_${window / 1024}k_${lang}_answer_on_last_page`
    test(id, { timeout: 60_000 }, async t => {
      const pages = longPages(lang)
      const { request, source, model, ask } = await workspace(t, { pages, window, label: id, lang })
      const detail = await request('GET', `/api/sources/${source.id}`)
      const result = await ask()
      const plan = result.context_plan
      const sent = String(model.chatCalls()[0].body.messages.at(-1).content)
      const entry = record(id, { window, lang, plan, model, pages, detail })
      console.log(`[E06] ${JSON.stringify(entry)}`)

      // The endpoint that would have answered measured the request and let it
      // through; the test does not get to make that claim for it.
      assert.equal(model.rejections.length, 0, JSON.stringify(model.rejections))
      assert.equal(model.chatCalls().length, 1)
      assert.ok(outboundBytes(model.chatCalls()[0].body) <= window - outputReserve(window))
      // The value that only exists at the end of the document reached the model,
      // and it is the section the answer cites.
      assert.ok(sent.includes(MARKER[lang]), `${id}: the last page never reached the model`)
      assert.equal(result.message.citations.length, 1)
      assert.equal(result.message.citations[0].page, PAGES)
      // Coverage is reported, and it says the whole document did not go.
      assert.equal(plan.coverage.mode, 'ranked_with_tail')
      assert.equal(plan.coverage.tail_covered, true)
      assert.ok(plan.coverage.sections_total >= PAGES)
      assert.ok(plan.coverage.sections_covered < plan.coverage.sections_total)
      assert.ok(plan.coverage.sections.some(section => section.page === PAGES && section.chunks_selected >= 1))
      assert.ok(plan.evidence_count < detail.chunks.length, 'the fixture must not fit the whole document')
      // The budget describes itself as an estimate of bytes, never as a token count.
      assert.equal(plan.encoding, 'utf8-bytes-estimate')
      assert.equal(plan.estimated, true)
      assert.equal(plan.estimate.exact, false)
      assert.equal(plan.estimate.unit, 'utf8_bytes')
      assert.equal(plan.estimate.tokens_assumed_per_byte, 1)
      assert.equal(plan.estimate.input_budget_tokens, window - outputReserve(window))
      assert.ok(plan.estimate.request_estimate_tokens <= plan.estimate.input_budget_tokens)
      assert.ok(plan.estimate.margin_estimate_tokens >= 0)
      assert.match(plan.estimate.note, /估算/)
      assert.equal(entry.rejected_by_endpoint, 0)
    })
  }
}

test('e06_8k_zh_answer_on_first_page', { timeout: 60_000 }, async t => {
  const window = 8192, lang = 'zh', id = 'e06_8k_zh_answer_on_first_page'
  const pages = headAnswerPages(lang)
  const { request, source, model, ask } = await workspace(t, { pages, window, label: id, lang })
  const detail = await request('GET', `/api/sources/${source.id}`)
  const result = await ask()
  const plan = result.context_plan
  const sent = String(model.chatCalls()[0].body.messages.at(-1).content)
  const entry = record(id, { window, lang, plan, model, pages, detail })
  console.log(`[E06] ${JSON.stringify(entry)}`)
  assert.equal(model.rejections.length, 0)
  assert.ok(sent.includes(MARKER[lang]), `sent pages ${JSON.stringify(entry.sent_pages)}`)
  assert.equal(result.message.citations[0].page, 1)
  assert.ok(plan.evidence_count < detail.chunks.length, 'the fixture must not fit the whole document')
  assert.ok(plan.coverage.sections.some(section => section.page === 1), JSON.stringify(plan.coverage.sections))
})

test('e06_8k_zh_long_history', { timeout: 90_000 }, async t => {
  const window = 8192, lang = 'zh', id = 'e06_8k_zh_long_history'
  const pages = longPages(lang)
  const { request, source, session, model, ask } = await workspace(t, { pages, window, label: id, lang })
  const detail = await request('GET', `/api/sources/${source.id}`)
  // Six committed turns first, each long enough that the whole history cannot
  // fit beside the evidence the question under test needs.
  for (let index = 0; index < 6; index++) {
    await request('POST', '/api/chat', {
      session_id: session.id, source_ids: [source.id],
      message: `第 ${index + 1} 个补充问题：${'请逐条列出巡检记录的差异，并说明每条判断的依据。'.repeat(40)}`,
    })
  }
  assert.equal(model.rejections.length, 0, JSON.stringify(model.rejections))
  const result = await ask()
  const plan = result.context_plan
  const sent = String(model.chatCalls().at(-1).body.messages.at(-1).content)
  record(id, { window, lang, plan, model, pages, detail })
  assert.equal(model.rejections.length, 0)
  // The history gave way, the evidence did not: the value at the end still arrived.
  assert.ok(plan.history_pairs_omitted > 0, JSON.stringify(plan.history_pairs_omitted))
  assert.equal(plan.history_pairs_included + plan.history_pairs_omitted, 6)
  assert.ok(sent.includes(MARKER[lang]))
  assert.equal(result.message.citations[0].page, PAGES)
})

test('e06_8k_zh_whole_document_fits', { timeout: 60_000 }, async t => {
  const window = 8192, lang = 'zh', id = 'e06_8k_zh_whole_document_fits'
  const pages = shortPages(lang)
  const { request, source, model, ask } = await workspace(t, { pages, window, label: id, lang })
  const detail = await request('GET', `/api/sources/${source.id}`)
  const result = await ask()
  const plan = result.context_plan
  record(id, { window, lang, plan, model, pages, detail })
  assert.equal(model.rejections.length, 0)
  assert.equal(plan.coverage.mode, 'complete')
  assert.equal(plan.coverage.sections_covered, plan.coverage.sections_total)
  assert.equal(plan.coverage.tail_covered, true)
  const sent = String(model.chatCalls()[0].body.messages.at(-1).content)
  assert.ok(sent.includes(MARKER[lang]))
})

test('e06_over_budget_question_is_refused_before_any_outbound_call', { timeout: 60_000 }, async t => {
  const window = 2048, lang = 'zh', id = 'e06_over_budget_question'
  const pages = longPages(lang)
  const { request, source, model, session } = await workspace(t, { pages, window, label: id, lang })
  const before = model.calls.length
  await assert.rejects(
    request('POST', '/api/chat', { session_id: session.id, message: '请详细说明'.repeat(800), source_ids: [source.id] }),
    /超出当前模型窗口 2048 token.*估算/s,
  )
  measured.push({ id, window, lang, chat_calls: model.calls.length - before, rejected_by_endpoint: model.rejections.length, refused_before_provider: true })
  assert.equal(model.calls.length - before, 0, 'an over-long question must fail before any embedding or model call')
})

test('e06_endpoint_guard_rejects_when_the_budget_shrinks', { timeout: 60_000 }, async t => {
  // Reverse verification for every "no rejection" above: point the same guard at
  // a budget the same turn cannot fit. If this does not go red, the guard is
  // decorative and the passing cases prove nothing.
  const window = 8192, lang = 'zh', id = 'e06_endpoint_guard_rejects_when_the_budget_shrinks'
  const pages = longPages(lang)
  const { request, source, model, ask } = await workspace(t, { pages, window, label: id, lang, budgetOverride: 64 })
  const before = model.chatCalls().length
  await assert.rejects(ask(), /413|预算|窗口|容量|过大|失败|provider|模型服务/i)
  measured.push({
    id, window, lang, guard_budget_bytes: 64, rejected_by_endpoint: model.rejections.length,
    refused_turn: true, chat_calls_measured: model.chatCalls().length - before,
    refusal_sample: model.rejections.at(-1) ?? null,
  })
  assert.equal(model.rejections.length, 1, `the endpoint guard recorded ${model.rejections.length} rejections`)
  assert.ok(model.rejections[0].bytes > model.rejections[0].budget)
  assert.ok(model.rejections[0].bytes <= window - outputReserve(window), 'the refused body was a body the planner itself considered to fit')
  assert.equal((await request('GET', `/api/sources/${source.id}`)).chunks.length > 0, true)
})
