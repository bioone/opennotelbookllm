// T06 tail: long-document routing and honest measurement/coverage reporting.
//
// The audit's gap: a document longer than the window reached the model
// head-first, so an answer that only exists on the last page could never be
// sent, and nothing observable said which sections were sent. This fixture puts
// the only usable evidence on the last page, checks the real outbound request,
// and prints the measured numbers.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const response = (core, method, path, body) => fetch(`http://127.0.0.1:${core.port}${path}`, {
  method, headers: { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
  signal: AbortSignal.timeout(20_000),
})

// Mirrors the planner's unit: one UTF-8 byte per token plus 8 bytes of framing.
const outboundBytes = body => (body.messages ?? [])
  .reduce((total, message) => total + Buffer.byteLength(String(message.content ?? '')) + 8, 0)

// Every head page repeats the question's words, so BM25 favours the head. Only
// the last page carries the value the question asks for.
const headPage = number => `第 ${number} 次巡检记录。Zephyr 平台的停机校验码需要每次挪机前重新核对，值班人员把 Zephyr 停机校验码填入记录表；历史记录显示 Zephyr 的停机校验码主要随环境温度漂移。`.repeat(8)
const filler = '演练附录记录了巡检流程、值班交接和温度漂移的原始读数，供复核使用。'.repeat(20)
const lastPage = `附录 C 演练结论。${filler}本次演练确认 Zephyr 的停机校验码为 ZR-77，该值只在本附录中给出，正文各页均未记录。`

async function workspace(t, { pages, window, kind = 'pdf' } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  // No embedding model, so ranking stays the deterministic sparse path.
  const model = await mockProvider({
    reply: body => {
      const sent = String(body.messages.at(-1)?.content ?? '')
      const label = [...sent.matchAll(/^\[(\d+)\] (?:SOURCE|NOTE|INSIGHT):[^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/gm)]
        .find(match => match[2].includes('ZR-77'))?.[1]
      // No label means the last page never arrived: answer honestly, and let the
      // test's own assertion name the real failure.
      return label ? `附录给出 Zephyr 的停机校验码为 ZR-77。[${label}]` : '本次证据中没有停机校验码的记录。'
    },
  })
  t.after(model.close)
  const request = async (method, path, body) => {
    const reply = await response(app.core, method, path, body)
    if (!reply.ok) throw new Error(`${method} ${path} → HTTP ${reply.status} ${await reply.text()}`)
    return reply.json()
  }
  await request('POST', '/api/providers', {
    name: 'Routing fixture', kind: 'openai', base_url: model.base_url, chat_model: 'fixture-chat',
    is_default: true, ...(window ? { source_chat_context_tokens: window } : {}),
  })
  const book = await request('POST', '/api/notebooks', { name: '长文路由' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Zephyr 演练报告', kind,
    ...(kind === 'pdf' ? { pages } : { content: pages.map(page => page.text).join('\n') }),
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '路由会话' })
  return { request, book, source, session, model, app }
}

const ask = (request, session, source, message = 'Zephyr 的停机校验码是多少？') =>
  request('POST', '/api/chat', { session_id: session.id, message, source_ids: [source.id] })

// Chunk → page map, so a test can say which sections the request actually carried.
async function sentPages(request, sourceId, chunkIds) {
  const detail = await request('GET', `/api/sources/${sourceId}`)
  const pages = new Map(detail.chunks.map(chunk => [chunk.id, chunk.page]))
  return chunkIds.map(id => pages.get(id))
}

test('T06 tail: an answer that only exists on the last page reaches the model', { timeout: 30_000 }, async t => {
  const pages = Array.from({ length: 12 }, (_, index) => ({ page: index + 1, text: index === 11 ? lastPage : headPage(index + 1) }))
  const { request, source, session, model } = await workspace(t, { pages, window: 8192 })
  const detail = await request('GET', `/api/sources/${source.id}`)
  const result = await ask(request, session, source)
  assert.equal(model.calls.length, 1)
  const body = model.calls[0].body
  const sent = String(body.messages.at(-1).content)
  const plan = result.context_plan
  const reached = await sentPages(request, source.id, plan.evidence_chunk_ids)
  const coverage = plan.coverage ?? {}
  const estimate = plan.estimate ?? {}
  console.log(`[T06 tail] document=${detail.content.length} chars/${detail.chunks.length} chunks window=${plan.window_tokens} input_budget=${estimate.input_budget_tokens} evidence_estimate=${estimate.evidence_estimate_tokens} fixed_estimate=${estimate.fixed_estimate_tokens} sent_pages=[${reached}] sent=${plan.evidence_count} covered_sections=[${(coverage.sections ?? []).map(section => `${section.kind}:${section.page ?? section.first_ordinal}`)}] mode=${coverage.mode} items=${coverage.coverage_items} swaps=${coverage.coverage_swaps} tails=${coverage.tails_covered}/${coverage.tails_total} margin=${estimate.margin_estimate_tokens}`)

  // The whole point: the last page's text reached the model, and so did its label.
  assert.ok(sent.includes('ZR-77'), 'the last page never reached the model')
  assert.equal(result.message.citations.length, 1)
  assert.equal(result.message.citations[0].page, 12)
  assert.equal(result.message.citations[0].content, lastPage)
  assert.ok(outboundBytes(body) <= plan.window_tokens - plan.output_reserve_tokens)

  // Routing, not a head truncation: the sent pages are not the first N pages.
  assert.ok(reached.includes(12))
  assert.ok(plan.evidence_count < detail.chunks.length, 'the fixture must not fit the whole document')
  assert.notDeepEqual(reached, Array.from({ length: reached.length }, (_, index) => index + 1), `a prefix would be pages 1..${reached.length}`)
  assert.equal(coverage.mode, 'ranked_with_tail')
  assert.equal(coverage.tail_covered, true)
  assert.ok(coverage.coverage_items >= 1)
  assert.ok(coverage.sections_total >= 12)
  assert.ok(coverage.sections.some(section => section.page === 12 && section.chunks_selected >= 1), JSON.stringify(coverage.sections))
  // The trade is named: which chunk made room, and which document end took it.
  assert.equal(coverage.trades.length, coverage.coverage_swaps)
  for (const trade of coverage.trades) {
    assert.ok(!plan.evidence_chunk_ids.includes(trade.dropped_chunk_id))
    assert.ok(plan.evidence_chunk_ids.includes(trade.added_chunk_id))
  }
  assert.ok(coverage.trades.some(trade => trade.added_chunk_id === result.message.citations[0].chunk_id))
})

test('T06 tail: a document that fits is sent whole and reports complete coverage', { timeout: 30_000 }, async t => {
  const pages = [{ page: 1, text: '第一页记录了巡检流程与交接要求。' }, { page: 2, text: lastPage }]
  const { request, source, session, model } = await workspace(t, { pages, window: 8192 })
  const result = await ask(request, session, source)
  const plan = result.context_plan
  assert.equal(plan.coverage.mode, 'complete')
  assert.equal(plan.coverage.coverage_items, 0)
  assert.equal(plan.coverage.coverage_swaps, 0)
  assert.equal(plan.coverage.tail_covered, true)
  assert.equal(plan.coverage.sections_covered, plan.coverage.sections_total)
  const sent = String(model.calls[0].body.messages.at(-1).content)
  assert.ok(sent.includes('ZR-77'))
  assert.ok(sent.includes('第一页'))
})

test('T06 tail: a page-less document is routed by position and reports its parts', { timeout: 30_000 }, async t => {
  // A page-less import is chunked by length, so its parts are positional: the
  // outline must still make the end of the document reachable and name it.
  const pages = Array.from({ length: 10 }, (_, index) => ({
    text: index === 9 ? `第 10 节 结论 ${lastPage}` : `第 ${index + 1} 节 巡检记录 Zephyr 停机校验码的主题在此节反复出现，用于说明巡检流程与停机校验码的记录方式。`.repeat(20),
  }))
  const { request, source, session, model } = await workspace(t, { pages, window: 16384, kind: 'markdown' })
  const detail = await request('GET', `/api/sources/${source.id}`)
  const result = await ask(request, session, source)
  const plan = result.context_plan
  const sent = String(model.calls[0].body.messages.at(-1).content)
  const reached = await sentPages(request, source.id, plan.evidence_chunk_ids)
  console.log(`[T06 tail] page-less document=${detail.content.length} chars/${detail.chunks.length} chunks sent_ordinals=[${plan.coverage.sections.flatMap(section => `${section.kind}:${section.first_ordinal}-${section.last_ordinal}`)}] sent=${plan.evidence_count} mode=${plan.coverage.mode} swaps=${plan.coverage.coverage_swaps}`)
  assert.ok(sent.includes('ZR-77'))
  assert.equal(plan.coverage.tail_covered, true)
  assert.ok(plan.evidence_count < detail.chunks.length, 'the fixture must not fit the whole document')
  assert.ok(plan.coverage.sections.length >= 1)
  const last = plan.coverage.sections.at(-1)
  assert.equal(last.last_ordinal, detail.chunks.length - 1, JSON.stringify(plan.coverage.sections))
  assert.ok(sent.includes(`CHUNK: ${plan.evidence_chunk_ids.at(-1)}`))
  assert.ok(reached.every(page => page === null))
})

test('T06 tail: the budget reports itself as an estimate with the margin it implies', { timeout: 30_000 }, async t => {
  const pages = [{ page: 1, text: lastPage }]
  const { request, source, session } = await workspace(t, { pages, window: 4096 })
  const result = await ask(request, session, source)
  const plan = result.context_plan
  assert.equal(plan.encoding, 'utf8-bytes-estimate')
  assert.equal(plan.estimated, true)
  assert.equal(plan.estimate.exact, false)
  assert.equal(plan.estimate.unit, 'utf8_bytes')
  assert.equal(plan.estimate.tokens_assumed_per_byte, 1)
  assert.equal(plan.estimate.input_budget_tokens, plan.window_tokens - plan.output_reserve_tokens)
  assert.equal(plan.estimate.margin_estimate_tokens, plan.estimate.input_budget_tokens - plan.estimate.request_estimate_tokens)
  assert.ok(plan.estimate.margin_estimate_tokens >= 0)
  assert.ok(plan.estimate.request_estimate_tokens >= plan.estimate.evidence_estimate_tokens)
  assert.equal(
    plan.estimate.evidence_estimate_tokens + plan.estimate.history_estimate_tokens + plan.estimate.fixed_estimate_tokens,
    plan.estimate.request_estimate_tokens,
  )
  assert.match(plan.estimate.note, /估算/)
})

test('T06 tail: an over-budget question says the number is an estimate', { timeout: 30_000 }, async t => {
  const pages = [{ page: 1, text: lastPage }]
  const { request, session, source, model } = await workspace(t, { pages, window: 2048 })
  await assert.rejects(
    request('POST', '/api/chat', { session_id: session.id, message: '请详细说明'.repeat(800), source_ids: [source.id] }),
    /超出当前模型窗口 2048 token.*估算/s,
  )
  assert.equal(model.calls.length, 0)
})
