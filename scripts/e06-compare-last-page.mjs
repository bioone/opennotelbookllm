// E06 "compare with the build before the change": one measurement, run twice.
//
// It asks the same question of the same material through the same endpoint and
// records what actually reached the model — which pages of the document appear
// in the request body, whether the value that only exists on the last page was
// sent, and what the answer cited. It asserts nothing, so it runs against a core
// built before the routing work as well as against the current one, and the two
// records can be put side by side.
//
// Usage:
//   $env:ON_CORE_BIN = '<core binary>'
//   node scripts/e06-compare-last-page.mjs --label after --out <path.json>
//
// The endpoint is tests/budget-fixture.mjs, so an over-budget body is refused by
// the endpoint and recorded as a rejection instead of being answered.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { startCore } from '../tests/fixtures.mjs'
import { budgetProvider, outboundBytes, outputReserve } from '../tests/budget-fixture.mjs'
import { MARKER, PAGES, QUESTION, longPages, replyFor } from '../tests/context-fixture.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const argv = process.argv.slice(2)
const option = name => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? '' : argv[index + 1]
}
const label = option('label') || 'run'
const out = option('out')
const window = Number(option('window') || 8192)
const sourceRevision = option('source-revision') || null

/**
 * Which of the fixture's pages the outbound body actually carried. A head page
 * names itself; the last page does not, so it is identified by its own opening
 * line instead of being inferred from the marker.
 */
function pagesIn(text) {
  const raw = String(text)
  const heads = [...raw.matchAll(/第 (\d+) 次巡检记录/g)].map(match => Number(match[1]))
  const answer = raw.includes('附录 C 演练结论') ? [PAGES] : []
  return [...new Set([...heads, ...answer])].sort((left, right) => left - right)
}

const git = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? null
const binary = process.env.ON_CORE_BIN || path.join(root, 'target', 'debug', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`)

const pages = longPages('zh')
const guard = await budgetProvider({ window, reply: replyFor('zh'), label: `compare-${label}` })
const app = await startCore()
const record = {
  label, window, binary, source_revision: sourceRevision ?? git(['rev-parse', 'HEAD']), platform: process.platform, arch: process.arch,
  pages: pages.length, chunks: null, input_budget_bytes: window - outputReserve(window),
  model_calls: null, outbound_bytes: null, outbound_over_input_budget: null,
  rejected_by_endpoint: null, marker: MARKER.zh, marker_reached_model: null,
  sent_pages: null, sent_pages_are_a_prefix: null, sent_evidence_count: null, answer_cited_page: null,
  coverage_mode: null, sections_covered: null, sections_total: null, tail_covered: null,
  context_plan_present: null, coverage_block_present: null,
  request_estimate_tokens: null, margin_estimate_tokens: null, error: null,
}

try {
  const request = async (method, route, body) => {
    const reply = await fetch(`http://127.0.0.1:${app.core.port}${route}`, {
      method, headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    })
    if (!reply.ok) throw new Error(`${method} ${route} → HTTP ${reply.status} ${await reply.text()}`)
    return reply.json()
  }
  await request('POST', '/api/providers', {
    name: 'Compare fixture', kind: 'openai', base_url: guard.base_url, chat_model: 'fixture-chat',
    is_default: true, source_chat_context_tokens: window,
  })
  const book = await request('POST', '/api/notebooks', { name: '末页对比' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Zephyr 演练报告', kind: 'pdf', pages })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '末页对比' })
  const detail = await request('GET', `/api/sources/${source.id}`)
  record.chunks = detail.chunks.length

  const result = await request('POST', '/api/chat', { session_id: session.id, message: QUESTION.zh, source_ids: [source.id] })
  const chat = guard.chatCalls()
  const body = chat.at(-1)?.body
  const sent = String(body?.messages?.at(-1)?.content ?? '')
  const reached = pagesIn(sent)
  record.model_calls = chat.length
  record.outbound_bytes = body ? outboundBytes(body) : null
  record.outbound_over_input_budget = record.outbound_bytes === null ? null : record.outbound_bytes > record.input_budget_bytes
  record.rejected_by_endpoint = guard.rejections.length
  record.marker_reached_model = sent.includes(MARKER.zh)
  record.sent_pages = reached
  record.sent_pages_are_a_prefix = reached.length > 0 && reached.every((page, index) => page === index + 1)
  record.sent_evidence_count = result.context_plan?.evidence_count ?? null
  record.answer_cited_page = result.message?.citations?.[0]?.page ?? null
  record.answer = result.message?.content ?? null
  // A core built before T06-B answers without a coverage block; that absence is
  // itself part of the comparison, so it is recorded rather than assumed.
  const plan = result.context_plan
  if (plan?.coverage) {
    record.coverage_mode = plan.coverage.mode
    record.sections_covered = plan.coverage.sections_covered
    record.sections_total = plan.coverage.sections_total
    record.tail_covered = plan.coverage.tail_covered
  }
  if (plan?.estimate) {
    record.request_estimate_tokens = plan.estimate.request_estimate_tokens
    record.margin_estimate_tokens = plan.estimate.margin_estimate_tokens
  }
  record.context_plan_present = Boolean(plan)
  record.coverage_block_present = Boolean(plan?.coverage)
  if (guard.failures.length) record.fixture_failures = guard.failures
} catch (error) {
  record.error = error.message
} finally {
  await app.cleanup()
  await guard.close()
}

if (out) {
  await mkdir(path.dirname(path.resolve(out)), { recursive: true })
  await writeFile(path.resolve(out), JSON.stringify(record, null, 2) + '\n')
}
console.log(JSON.stringify(record))
if (!record.error && record.marker_reached_model === false) process.exitCode = 3
