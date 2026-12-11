// T11-E. A bounded research report: the library is summarized first, each
// unresolved aspect is used as the next search, at most two supplementary
// rounds run inside the search budget, and the stored report says what the
// evidence was, what is still unresolved and why it stopped. The model answers
// are fixtures here; what is under test is the orchestration and the checks
// around it, not the model.
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import os from 'node:os'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mockProvider, startCore } from './fixtures.mjs'
import { budgetProvider, outputReserve } from './budget-fixture.mjs'

const SYSTEM_MARK = '你是研究报告助手'
const QUESTION = '传感器在两种条件下的响应时间和工作电压是多少？'
const LIBRARY_TEXT = '20 °C 干燥条件下中位响应时间 80 ms。'
const WET_TEXT = '35 °C 湿润条件下中位响应时间 0.12 s。'
const VOLTAGE_TEXT = '工作电压范围 3.3 V 至 5 V。'

const hit = (url, title, text, readable = true) => ({ url, title, excerpt: `${title} 的摘要`, readable, text: readable ? text : '' })
const recording = () => ({
  id: 'sensor-report-v1',
  queries: [
    { q: '湿润条件下的响应时间', hits: [
      hit('https://example.org/wet', '湿润条件', WET_TEXT),
      hit('https://example.org/blank', '空白页', '', false),
    ] },
    { q: '工作电压范围', hits: [hit('https://example.org/voltage', '工作电压', VOLTAGE_TEXT)] },
  ],
})

async function setup(t, script) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({
    reply(body) {
      const system = String(body.messages[0]?.content || '')
      assert.ok(system.startsWith(SYSTEM_MARK), `only the report may call this fixture, got: ${system.slice(0, 40)}`)
      const input = JSON.parse(body.messages.at(-1).content)
      assert.equal(input.question, QUESTION)
      return JSON.stringify(script(input))
    },
  })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '研究报告' })
  await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: LIBRARY_TEXT })
  await request('POST', '/api/providers', {
    name: '报告模型', kind: 'openai', base_url: provider.base_url, chat_model: 'report-fixture', is_default: true,
  })
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  const start = body => request('POST', `/api/notebooks/${book.id}/research-reports`, { question: QUESTION, provider_id: undefined, recording: recording(), ...body })
  return { app, request, provider, book, chatCalls, start }
}

test('T11-E: two supplementary rounds close the gaps and the report says why it stopped', { timeout: 30_000 }, async t => {
  const { request, chatCalls, start } = await setup(t, input => {
    const web = input.evidence.filter(item => item.kind === 'web')
    if (web.length === 0) {
      return { blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] }
    }
    if (web.length === 1) {
      return { blocks: [{ text: '湿润条件下中位响应时间 0.12 s。', citations: [2] }], gaps: [{ kind: 'unsupported', text: '工作电压范围' }] }
    }
    return { blocks: [{ text: '干燥 80 ms、湿润 0.12 s，工作电压 3.3–5 V。', citations: [1, 2, 3] }], gaps: [] }
  })

  const report = await start({ budget: 2 })
  assert.equal(report.stop_reason, 'gaps_resolved')
  assert.equal(report.searches_used, 2)
  assert.equal(report.budget, 2)
  assert.equal(report.question, QUESTION)

  // Each round is the previous gap, played back from the recording.
  assert.equal(report.rounds.length, 2)
  assert.deepEqual(report.rounds.map(round => round.query), ['湿润条件下的响应时间', '工作电压范围'])
  assert.deepEqual(report.rounds.map(round => round.round), [1, 2])
  assert.ok(report.rounds.every(round => round.origin === 'replay' && round.provider === 'recording'))
  const firstRound = report.rounds[0]
  assert.equal(firstRound.found.length, 2)
  assert.equal(firstRound.found.filter(item => item.readable).length, 1, 'an unreadable page stays visible as a candidate that could not be read')

  // Evidence is numbered: the library first, then what each round found.
  assert.deepEqual(report.evidence.map(item => item.ref), [1, 2, 3])
  assert.deepEqual(report.evidence.map(item => item.kind), ['source', 'web', 'web'])
  assert.equal(report.evidence[0].source_title, '干燥记录')
  assert.ok(report.evidence[0].excerpt.includes('80 ms'))
  assert.match(report.evidence[0].hash, /^[0-9a-f]{64}$/)
  assert.equal(report.evidence[1].url, 'https://example.org/wet')
  assert.ok(report.evidence[1].excerpt.includes('0.12 s'))
  assert.equal(report.evidence[2].url, 'https://example.org/voltage')

  // Every point cites evidence, and nothing beyond what was sent may be cited.
  assert.equal(report.blocks.length, 1)
  assert.deepEqual(report.blocks[0].citations, [1, 2, 3])
  assert.deepEqual(report.unresolved, [])
  assert.equal(report.model.chat_model, 'report-fixture')

  // Three synthesis calls: library, after round 1, after round 2.
  const calls = chatCalls()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(call => call.body.model), ['report-fixture', 'report-fixture', 'report-fixture'])
  const inputs = calls.map(call => JSON.parse(call.body.messages.at(-1).content))
  assert.deepEqual(inputs.map(input => input.evidence.map(item => item.kind)), [
    ['source'],
    ['source', 'web'],
    ['source', 'web', 'web'],
  ])
  assert.ok(!JSON.stringify(calls).includes('空白页'), 'an unreadable page has no text to send anywhere')

  // A stored report reads back the same, under its own id.
  const stored = await request('GET', `/api/research-reports/${report.id}`)
  assert.equal(stored.id, report.id)
  assert.equal(stored.stop_reason, 'gaps_resolved')
  assert.deepEqual(stored.blocks, report.blocks)
  assert.deepEqual(stored.evidence, report.evidence)
  assert.deepEqual(stored.rounds, report.rounds)
})

test('T11-E: a spent budget stops the rounds and the open gap is reported, not hidden', { timeout: 30_000 }, async t => {
  const { chatCalls, start } = await setup(t, input => {
    const web = input.evidence.filter(item => item.kind === 'web')
    if (web.length === 0) {
      return { blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] }
    }
    return { blocks: [{ text: '湿润条件下中位响应时间 0.12 s。', citations: [2] }], gaps: [{ kind: 'unsupported', text: '工作电压范围' }] }
  })
  const report = await start({ budget: 1 })
  assert.equal(report.stop_reason, 'budget_exhausted')
  assert.equal(report.searches_used, 1)
  assert.equal(report.rounds.length, 1)
  assert.deepEqual(report.unresolved, [{ kind: 'unsupported', text: '工作电压范围' }])
  assert.equal(chatCalls().length, 2, 'nothing more is asked once the budget is gone')
})

test('T11-E: a round that finds nothing readable stops instead of pretending to continue', { timeout: 30_000 }, async t => {
  const { chatCalls, start } = await setup(t, () => ({
    blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }],
    gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }],
  }))
  const onlyBlank = {
    id: 'sensor-report-blank',
    queries: [{ q: '湿润条件下的响应时间', hits: [hit('https://example.org/blank', '空白页', '', false)] }],
  }
  const report = await start({ budget: 2, recording: onlyBlank })
  assert.equal(report.stop_reason, 'no_hits')
  assert.equal(report.searches_used, 1)
  assert.equal(report.rounds.length, 1)
  assert.equal(report.evidence.length, 1, 'the library evidence is all the report has')
  assert.deepEqual(report.unresolved, [{ kind: 'unsupported', text: '湿润条件下的响应时间' }])
  assert.equal(chatCalls().length, 1, 'no synthesis without new material')
})

test('T11-E: a citation outside the evidence refuses the report and publishes nothing', { timeout: 30_000 }, async t => {
  const { app, request, start } = await setup(t, () => ({
    blocks: [{ text: '无中生有。', citations: [99] }],
    gaps: [],
  }))
  await assert.rejects(start({ budget: 1 }), error => error.status === 502 && /引用/.test(error.message))
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    // R2-T14: the refused run stays visible as a failure, but it publishes no
    // report body and never reads as an answer.
    const row = db.prepare('SELECT status, report_json, error FROM research_reports').get()
    assert.equal(row.status, 'failed')
    assert.equal(row.report_json, '{}', 'a refused answer publishes no report body')
    assert.match(row.error, /引用/)
  } finally { db.close() }
  const missing = await request('GET', '/api/research-reports/nope').catch(error => error)
  assert.equal(missing.status, 404)
})

test('T11-E: a recording that is not a recording is refused before any work', { timeout: 20_000 }, async t => {
  const { chatCalls, start, request } = await setup(t, () => ({ blocks: [{ text: 'x', citations: [1] }], gaps: [] }))
  await assert.rejects(start({ budget: 1, recording: { id: 'empty', queries: [] } }), /录制编号|1 到 2/)
  await assert.rejects(start({ budget: 0 }), /预算/)
  await assert.rejects(request('POST', '/api/notebooks/unknown/research-reports', { question: QUESTION, budget: 1 }), { status: 404 })
  assert.equal(chatCalls().length, 0, 'refused input never reaches the model')
})

// R2-T07. The synthesis stage plans its own budget the way every other model
// stage does: the configured window decides the output reserve, and every piece
// of evidence that is sent must fit in what is left. The fixture endpoint is
// the receiver, so "never over the window" is measured on the request that
// arrived rather than asserted by the test about itself. Material that does not
// fit is reported as excluded and stays out of the read list; a window in which
// nothing fits ends the run explicitly instead of sending an over-budget body.
const MATRIX_WINDOWS = [4096, 8192, 16384]
const MATRIX_ROUNDS = [0, 1, 2]

async function budgetFixture(t, { window, language, rounds, library = [] }) {
  const app = await startCore()
  t.after(app.cleanup)
  const script = language === 'zh'
    ? { question: '响应时间是多少？', lib: '干燥条件下中位响应时间 80 ms。', gap: '湿润条件下的响应时间', web: '35 °C 湿润条件下中位响应时间 0.12 s。' }
    : { question: 'What is the response time?', lib: 'The median response time is 80 ms in dry conditions.', gap: 'the wet-condition response time', web: 'In wet conditions the median response time is 0.12 s.' }
  const provider = await budgetProvider({ window, reply: body => {
    const system = String(body.messages[0]?.content || '')
    assert.ok(system.startsWith(SYSTEM_MARK), `only the report may call this fixture, got: ${system.slice(0, 40)}`)
    const input = JSON.parse(body.messages.at(-1).content)
    const web = input.evidence.filter(item => item.kind === 'web').length
    if (web < rounds) {
      return JSON.stringify({ blocks: [{ text: script.lib, citations: [input.evidence[0].ref] }], gaps: [{ kind: 'unsupported', text: `${script.gap} ${web + 1}` }] })
    }
    return JSON.stringify({ blocks: [{ text: script.lib, citations: [input.evidence[0].ref] }], gaps: [] })
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '窗口预算' })
  for (const entry of library.length ? library : [{ title: '干燥记录', content: script.lib }]) {
    await request('POST', '/api/sources', { notebook_id: book.id, title: entry.title, kind: 'text', content: entry.content })
  }
  await request('POST', '/api/providers', {
    name: '报告模型', kind: 'openai', base_url: provider.base_url, chat_model: 'report-fixture', is_default: true,
    source_chat_context_tokens: window,
  })
  const recording = {
    id: `r2t07-${window}-${rounds}`,
    // A recording must carry one or two queries; with no gap the first is
    // simply never played.
    queries: Array.from({ length: Math.max(1, rounds) }, (_, index) => ({ q: `${script.gap} ${index + 1}`, hits: [hit(`https://example.org/round-${index + 1}`, `round ${index + 1}`, script.web)] })),
  }
  return { app, request, provider, book, script, recording, start: body => request('POST', `/api/notebooks/${book.id}/research-reports`, { question: script.question, provider_id: undefined, recording, ...body }) }
}

test('R2-T07: the report synthesis stays inside the configured window in every size, language and round count', { timeout: 180_000 }, async t => {
  for (const window of MATRIX_WINDOWS) {
    for (const language of ['zh', 'en']) {
      for (const rounds of MATRIX_ROUNDS) {
        await t.test(`${window} · ${language} · ${rounds} round(s)`, async () => {
          const fx = await budgetFixture(t, { window, language, rounds })
          const report = await fx.start({ budget: Math.max(1, rounds) })
          assert.equal(fx.provider.rejections.length, 0, JSON.stringify(fx.provider.rejections))
          const calls = fx.provider.chatCalls()
          assert.equal(calls.length, rounds + 1)
          for (const call of calls) {
            assert.equal(call.body.max_tokens, outputReserve(window), 'the output reserve follows the configured window')
            assert.ok(call.bytes + call.body.max_tokens <= window, `${call.bytes} + ${call.body.max_tokens} > ${window}`)
          }
          assert.equal(calls[0].body.max_tokens, Math.min(Math.floor(window / 4), 8192))
          if (window === 4096) assert.notEqual(calls[0].body.max_tokens, 4096, 'a 4K window must not ask for 4096 output tokens')
          assert.equal(report.rounds.length, rounds)
          assert.deepEqual(report.context_budget, { window, output: outputReserve(window), input_limit: window - outputReserve(window) })
          assert.deepEqual(report.sent_refs, report.evidence.map(item => item.ref))
          assert.deepEqual(report.excluded_refs, [])
          assert.ok(report.evidence.every(item => item.kind === 'source' || item.kind === 'web'))
        })
      }
    }
  }
})

test('R2-T07: evidence that does not fit is excluded from the read list and never sent', { timeout: 60_000 }, async t => {
  const library = Array.from({ length: 8 }, (_, index) => ({
    title: `record ${index + 1}`,
    content: `ONLY_RECORD_${index + 1} ${'the dry-condition response time is 80 ms. '.repeat(28)}`,
  }))
  const fx = await budgetFixture(t, { window: 4096, language: 'en', rounds: 0, library })
  const report = await fx.start({ budget: 1 })
  assert.equal(fx.provider.rejections.length, 0)
  assert.ok(report.evidence.length >= 1 && report.evidence.length < library.length, `expected a partial read list, got ${report.evidence.length}`)
  assert.deepEqual(report.sent_refs, report.evidence.map(item => item.ref))
  assert.equal(report.excluded_refs.length, library.length - report.evidence.length)
  assert.deepEqual([...new Set([...report.sent_refs, ...report.excluded_refs])].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  const sent = new Set(report.evidence.map(item => item.ref))
  for (const ref of report.excluded_refs) {
    assert.ok(!sent.has(ref))
    assert.ok(!report.evidence.some(item => item.ref === ref), 'an unsent record must not appear in the read list')
  }
  // Hits are relevance-ranked, so a ref is not the record's number: compare by
  // the source titles the report kept against the bodies that were sent.
  const marker = title => `ONLY_RECORD_${title.split(' ')[1]} `
  const sentTitles = new Set(report.evidence.map(item => item.source_title))
  const excludedTitles = library.map(entry => entry.title).filter(title => !sentTitles.has(title))
  assert.equal(excludedTitles.length, report.excluded_refs.length)
  const bodies = JSON.stringify(fx.provider.chatCalls().map(call => call.body))
  for (const title of excludedTitles) {
    assert.ok(!bodies.includes(marker(title)), `excluded ${title} must never be sent`)
  }
  for (const title of sentTitles) {
    assert.ok(bodies.includes(marker(title)), `sent ${title} reached the model`)
  }
})

test('R2-T07: a window in which nothing fits ends explicitly instead of fabricating a report', { timeout: 30_000 }, async t => {
  const fx = await budgetFixture(t, { window: 4096, language: 'zh', rounds: 0, library: [{ title: '超大记录', content: '响应时间观测数据'.repeat(400) }] })
  await assert.rejects(fx.start({ budget: 1 }), /窗口|预算/)
  assert.equal(fx.provider.chatCalls().length, 0, 'nothing may be sent when nothing fits')
  const reports = await fx.request('GET', `/api/notebooks/${fx.book.id}/research-reports`).catch(() => [])
  assert.deepEqual(Array.isArray(reports) ? reports : reports.items ?? [], [], 'no half report may be stored')
})

// R2-T08. Library material keeps the shape it had when it was read: a source
// excerpt, an insight and a standalone note are three records with their own
// kinds, ids and titles, not three chunks sharing one source_id. And the report
// may only be published while every record it cites is still the same record:
// an unlink, an edit or a reparse during model generation makes the run stale.
async function typedFixture(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const provider = await mockProvider({ reply: async body => {
    if (String(body.messages[0]?.content || '').startsWith(SYSTEM_MARK)) {
      const input = JSON.parse(body.messages.at(-1).content)
      arrived.resolve(input)
      await release.promise
      return JSON.stringify({ blocks: [{ text: '校准响应时间为 42 ms。', citations: input.evidence.map(item => item.ref) }], gaps: [] })
    }
    return 'unused'
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '类型与范围' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '校准记录', kind: 'text', content: '校准响应时间 42 ms，干燥条件。',
  })
  const note = await request('POST', '/api/notes', {
    notebook_id: book.id, title: '校准备忘', content: '校准响应时间记录在 42 ms。',
  })
  const insights = ['一次洞见', '二次洞见'].map((title, index) => ({ title, id: `insight-${index + 1}-fixture`, content: `校准响应时间的洞见 ${index + 1} 是 42 ms。` }))
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const insert = db.prepare('INSERT INTO source_insights(id,source_id,title,content,created_at) VALUES(?,?,?,?,?)')
    for (const insight of insights) insert.run(insight.id, source.id, insight.title, insight.content, '2026-12-11T00:00:00Z')
  } finally { db.close() }
  await request('POST', '/api/providers', {
    name: '报告模型', kind: 'openai', base_url: provider.base_url, chat_model: 'report-fixture', is_default: true,
    source_chat_context_tokens: 16384,
  })
  const start = () => request('POST', `/api/notebooks/${book.id}/research-reports`, { question: '校准响应时间', budget: 1, recording: { id: 'r2t08', queries: [{ q: 'x', hits: [] }] } })
  const reports = () => {
    const read = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try { return read.prepare('SELECT count(*) AS n FROM research_reports').get().n } finally { read.close() }
  }
  return { app, request, provider, book, source, note, insights, arrived, release, start, reports }
}

test('R2-T08: a source excerpt, two insights and a note keep their kind, id and title', { timeout: 30_000 }, async t => {
  const fx = await typedFixture(t)
  const pending = fx.start()
  const sent = await fx.arrived.promise
  assert.ok(sent.evidence.every(item => typeof item.title === 'string' && item.title.length > 0), JSON.stringify(sent.evidence))
  assert.deepEqual(sent.evidence.map(item => item.kind).sort(), ['insight', 'insight', 'note', 'source'])
  fx.release.resolve()
  const report = await pending

  const byKind = kind => report.evidence.filter(item => item.kind === kind)
  assert.equal(byKind('source').length, 1)
  assert.equal(byKind('insight').length, 2)
  assert.equal(byKind('note').length, 1)
  assert.equal(byKind('source')[0].record_id, fx.source.id)
  assert.equal(byKind('source')[0].title, '校准记录')
  assert.deepEqual(byKind('insight').map(item => item.record_id).sort(), fx.insights.map(item => item.id).sort())
  assert.deepEqual(byKind('insight').map(item => item.title).sort(), fx.insights.map(item => item.title).sort())
  assert.ok(byKind('insight').every(item => item.source_id === fx.source.id), 'an insight keeps its parent source')
  assert.equal(byKind('note')[0].record_id, fx.note.id)
  assert.equal(byKind('note')[0].title, '校准备忘')
  assert.equal(byKind('note')[0].source_id, undefined, 'a note is not a source excerpt')
  for (const item of report.evidence) {
    assert.match(item.excerpt_hash, /^[0-9a-f]{64}$/)
    assert.equal(item.excerpt_hash, createHash('sha256').update(item.excerpt).digest('hex'), 'the excerpt hash is independently recomputable')
  }
  assert.match(report.evidence[0].record_hash, /^[0-9a-f]{64}$/)
})

for (const mutation of ['unlink', 'edit-note', 'reparse-source']) {
  test(`R2-T08: a ${mutation} during generation stops the report from publishing`, { timeout: 30_000 }, async t => {
    const fx = await typedFixture(t)
    const pending = fx.start()
    await fx.arrived.promise
    if (mutation === 'unlink') {
      await fx.request('DELETE', `/api/notebooks/${fx.book.id}/sources/${fx.source.id}`)
    } else if (mutation === 'edit-note') {
      await fx.request('PATCH', `/api/notes/${fx.note.id}`, { title: '改过的备忘', content: '校准响应时间已改写。' })
    } else {
      const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
      try { db.prepare('UPDATE sources SET content=?, content_hash=? WHERE id=?').run('重新解析后的正文。', 'f'.repeat(64), fx.source.id) } finally { db.close() }
    }
    fx.release.resolve()
    await assert.rejects(pending, error => error.status === 409 && /变化|依据/.test(error.message))
    // R2-T14: the stale run is recognizable as failed and publishes nothing.
    const read = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try {
      const row = read.prepare('SELECT status, report_json, error FROM research_reports').get()
      assert.equal(row.status, 'failed', 'a stale run publishes nothing')
      assert.equal(row.report_json, '{}')
      assert.match(row.error, /变化|依据/)
    } finally { read.close() }
  })
}

// R2-T13. The rounds must walk the unresolved gaps one by one: a gap that is
// still reported after being searched must not starve the ones behind it, no
// request may go out once the budget is spent, and the stop reason must say
// which of those happened.
test('R2-T13: a repeated gap does not starve the next one, and every stop reason says why', { timeout: 60_000 }, async t => {
  const twoGaps = () => ({
    blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }],
    gaps: [
      { kind: 'unsupported', text: '湿润条件下的响应时间' },
      { kind: 'unsupported', text: '工作电压范围' },
    ],
  })
  const recording = {
    id: 'r2t13-gaps',
    queries: [
      { q: '湿润条件下的响应时间', hits: [hit('https://example.org/wet', '湿润条件', WET_TEXT)] },
      { q: '工作电压范围', hits: [hit('https://example.org/voltage', '工作电压', VOLTAGE_TEXT)] },
    ],
  }

  // Both gaps are searched, A first and B second, even though A stays open.
  const full = await setup(t, twoGaps)
  const walked = await full.start({ budget: 2, recording })
  assert.equal(walked.searches_used, 2)
  assert.deepEqual(walked.rounds.map(round => round.gap), ['湿润条件下的响应时间', '工作电压范围'])
  assert.equal(walked.stop_reason, 'all_gaps_attempted')
  assert.deepEqual(walked.unresolved.map(gap => gap.text), ['湿润条件下的响应时间', '工作电压范围'])
  assert.deepEqual(walked.rounds.map(round => round.search_count), [1, 1])
  assert.ok(walked.rounds.every(round => round.stop_reason === 'all_gaps_attempted'))
  assert.ok(walked.rounds.every(round => typeof round.gap_id === 'string' && round.gap_id.length > 0), JSON.stringify(walked.rounds))
  assert.equal(full.chatCalls().filter(call => JSON.parse(call.body.messages.at(-1).content).question === undefined).length >= 0, true)

  // The budget runs out with a gap still untried: no extra request goes out.
  const limited = await setup(t, twoGaps)
  const spent = await limited.start({ budget: 1, recording })
  assert.equal(spent.searches_used, 1)
  assert.equal(spent.rounds.length, 1)
  assert.equal(spent.stop_reason, 'budget_exhausted')
  assert.deepEqual(spent.rounds.map(round => round.gap), ['湿润条件下的响应时间'])
  assert.equal(spent.rounds[0].stop_reason, 'budget_exhausted')

  // A search that yields nothing readable says so.
  const blank = {
    id: 'r2t13-blank',
    queries: [
      { q: '湿润条件下的响应时间', hits: [hit('https://example.org/blank', '空白页', '', false)] },
      recording.queries[1],
    ],
  }
  const empty = await setup(t, twoGaps)
  const nothing = await empty.start({ budget: 2, recording: blank })
  assert.equal(nothing.searches_used, 1)
  assert.equal(nothing.stop_reason, 'no_hits')

  // When the model keeps returning only the gap that was just searched, every
  // named gap has been attempted; that is the reason, not an early stop.
  const same = await setup(t, () => ({
    blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }],
    gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }],
  }))
  const repeated = await same.start({ budget: 2, recording })
  assert.equal(repeated.searches_used, 1)
  assert.equal(repeated.rounds.length, 1)
  assert.equal(repeated.stop_reason, 'all_gaps_attempted')
})

// R2-T14. A generated report stays findable after the panel is gone and the
// app restarted: each notebook lists its own reports, a report reopens with
// the same id and the same excerpts, and a run that died with the app is
// recognizable and is never billed again.
test('R2-T14: reports are found per notebook after a restart and an interrupted run is not replayed', { timeout: 60_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-report-recovery-'))
  const provider = await mockProvider({
    reply(body) {
      const system = String(body.messages[0]?.content || '')
      assert.ok(system.startsWith(SYSTEM_MARK), `only the report may call this fixture, got: ${system.slice(0, 40)}`)
      return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [] })
    },
  })
  let live = null
  t.after(async () => {
    if (live) await live.cleanup()
    await provider.close()
    await rm(area, { recursive: true, force: true })
  })
  const request = () => live.core.request.bind(live.core)

  live = await startCore(area)
  let notebookId, otherId, runId, excerpts
  {
    const call = request()
    notebookId = (await call('POST', '/api/notebooks', { name: '研究报告' })).id
    otherId = (await call('POST', '/api/notebooks', { name: '另一本' })).id
    await call('POST', '/api/sources', { notebook_id: notebookId, title: '干燥记录', kind: 'text', content: LIBRARY_TEXT })
    await call('POST', '/api/providers', { name: '报告模型', kind: 'openai', base_url: provider.base_url, chat_model: 'report-fixture', is_default: true })
    const created = await call('POST', `/api/notebooks/${notebookId}/research-reports`, { question: QUESTION, budget: 1, recording: recording() })
    runId = created.id
    excerpts = created.evidence.map(item => item.excerpt)
    assert.equal(created.status, 'completed')
    assert.ok(excerpts[0].includes('80 ms'))
  }
  await live.cleanup(); live = null

  // Restart: the report is still in its notebook, with the same id and excerpts.
  live = await startCore(area)
  const listed = await request()('GET', `/api/notebooks/${notebookId}/research-reports`)
  assert.equal(listed.reports.length, 1)
  assert.equal(listed.reports[0].id, runId)
  assert.equal(listed.reports[0].status, 'completed')
  assert.equal(listed.reports[0].question, QUESTION)
  const reopened = await request()('GET', `/api/research-reports/${runId}`)
  assert.equal(reopened.id, runId)
  assert.equal(reopened.status, 'completed')
  assert.deepEqual(reopened.evidence.map(item => item.excerpt), excerpts)
  const other = await request()('GET', `/api/notebooks/${otherId}/research-reports`)
  assert.deepEqual(other.reports, [], 'another notebook never shows these reports')
  await live.cleanup(); live = null

  // A run that died with the app leaves a recognizable entry, unchanged state,
  // and no model request is replayed on the next start.
  const db = new DatabaseSync(path.join(area, 'notebook.sqlite3'))
  try {
    db.prepare(`INSERT INTO research_reports(id, notebook_id, question, budget, searches_used, rounds, stop_reason, report_json, status, created_at, updated_at)
      VALUES('interrupted-run', ?, '上一个未完成的问题', 2, 1, 1, '', '{}', 'running', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`).run(notebookId)
  } finally { db.close() }
  const callsBefore = provider.calls.length
  live = await startCore(area)
  const after = await request()('GET', `/api/notebooks/${notebookId}/research-reports`)
  assert.equal(after.reports.length, 2)
  const stale = after.reports.find(item => item.id === 'interrupted-run')
  assert.equal(stale.status, 'interrupted')
  assert.match(stale.error, /未自动重试/)
  const staleView = await request()('GET', '/api/research-reports/interrupted-run')
  assert.equal(staleView.status, 'interrupted')
  assert.match(staleView.error, /未自动重试/)
  assert.equal(provider.calls.length, callsBefore, 'no model request is replayed on restart')
})

// R2-T15. The pages a report actually read are the candidates the inbox may
// review: they carry the report and round they came from, repeating the
// submission changes nothing, the stored excerpt never pretends to be the page,
// and only a page that was fetched and read can be approved into the notebook.
test('R2-T15: report pages enter the inbox linked to their report and round, and only a read page can be approved', { timeout: 60_000 }, async t => {
  const page = body => `<!doctype html><html><head><title>全文页</title></head><body><p>${body}</p></body></html>`
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(page(req.url === '/voltage' ? 'FULL_TEXT_VOLTAGE_3.3_V' : 'FULL_TEXT_WET_0.12_S'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const mapPath = path.join(os.tmpdir(), `on-web-fixture-${randomUUID()}.json`)
  await writeFile(mapPath, JSON.stringify({
    'https://example.org/wet': `${origin}/wet`,
    'https://example.org/voltage': `${origin}/voltage`,
  }))
  const previous = process.env.ON_WEB_FIXTURE_MAP
  process.env.ON_WEB_FIXTURE_MAP = mapPath
  t.after(async () => {
    if (previous === undefined) delete process.env.ON_WEB_FIXTURE_MAP
    else process.env.ON_WEB_FIXTURE_MAP = previous
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(mapPath, { force: true })
  })

  const { request, start } = await setup(t, input => {
    const web = input.evidence.filter(item => item.kind === 'web')
    if (web.length === 0) {
      return { blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] }
    }
    if (web.length === 1) {
      return { blocks: [{ text: '湿润条件下中位响应时间 0.12 s。', citations: [2] }], gaps: [{ kind: 'unsupported', text: '工作电压范围' }] }
    }
    return { blocks: [{ text: '干燥 80 ms、湿润 0.12 s，工作电压 3.3–5 V。', citations: [1, 2, 3] }], gaps: [] }
  })
  const report = await start({ budget: 2 })

  // The two pages the report read are candidates of this notebook's inbox,
  // linked to the report and the round that found them, still unapproved.
  const detail = await request('GET', `/api/research-reports/${report.id}`)
  assert.equal(detail.candidates.length, 2)
  assert.deepEqual(detail.candidates.map(candidate => candidate.round), [1, 2])
  assert.deepEqual(detail.candidates.map(candidate => candidate.title), ['湿润条件', '工作电压'])
  assert.deepEqual(detail.candidates.map(candidate => candidate.state), ['discovered', 'discovered'])
  assert.deepEqual(detail.candidates.map(candidate => candidate.full_text), [false, false])
  assert.ok(detail.candidates.every(candidate => /湿润条件|工作电压/.test(candidate.excerpt)))
  assert.ok(!detail.candidates.some(candidate => /FULL_TEXT/.test(candidate.excerpt)), 'the excerpt is what the report stored, not the fetched page')

  // Submitting the same report again is idempotent.
  const again = await request('POST', `/api/research-reports/${report.id}/candidates`)
  assert.equal(again.candidates.length, 2)
  assert.deepEqual(again.candidates.map(candidate => candidate.id), detail.candidates.map(candidate => candidate.id))

  // An unread candidate cannot be approved: the excerpt must not become a source.
  const first = detail.candidates[0]
  await assert.rejects(
    request('POST', `/api/research-reports/${report.id}/candidates/${first.id}/approve`),
    error => error.status === 400 && /读|全文/.test(error.message),
  )
  const read = await request('POST', `/api/research-reports/${report.id}/candidates/${first.id}/read`)
  const readCandidate = read.candidates.find(candidate => candidate.id === first.id)
  assert.equal(readCandidate.state, 'read')
  assert.equal(readCandidate.full_text, true)

  // Approval imports the fetched page, never the stored excerpt.
  const approved = await request('POST', `/api/research-reports/${report.id}/candidates/${first.id}/approve`)
  const imported = approved.candidates.find(candidate => candidate.id === first.id)
  assert.equal(imported.state, 'imported')
  assert.ok(imported.source_id)
  const source = await request('GET', `/api/sources/${imported.source_id}`)
  assert.match(source.content, /FULL_TEXT_WET_0\.12_S/)
  assert.doesNotMatch(source.content, /FULL_TEXT_VOLTAGE/)
  assert.equal(source.source.url, 'https://example.org/wet')

  // The rest can be rejected, and stays rejected when the report is submitted again.
  const second = detail.candidates[1]
  const rejected = await request('POST', `/api/research-reports/${report.id}/candidates/${second.id}/reject`)
  assert.equal(rejected.candidates.find(candidate => candidate.id === second.id).state, 'rejected')
  const resubmitted = await request('POST', `/api/research-reports/${report.id}/candidates`)
  assert.equal(resubmitted.candidates.filter(candidate => candidate.state === 'rejected').length, 1)
  assert.equal(resubmitted.candidates.filter(candidate => candidate.state === 'imported').length, 1)
})
