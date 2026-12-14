// T20-B. A source guide: the scope of a source, an overview, and three
// questions whose excerpts must appear verbatim in the material the model was
// given. A refused answer must leave the stored guide exactly as it was, and a
// bundle must carry the guide at v20 with no workspace-local parse reference.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const TITLE = '潮位记录'
const MATERIAL = '潮位计在正午报告读数，校准要求是零点核对。第二段记录风浪与船位，供订正参考。'
const OVERVIEW = '这份资料记录潮位读数与校准要求。'
const questions = [
  { question: '校准要求是什么？', evidence_excerpt: '校准要求是零点核对' },
  { question: '记录了什么环境信息？', evidence_excerpt: '第二段记录风浪与船位' },
  { question: '读数在何时报告？', evidence_excerpt: '在正午报告读数' },
]
let answer = JSON.stringify({ overview: OVERVIEW, questions })

async function guideFixture(t, sourceFields, reply, window = 4096) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '导览取证' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, ...sourceFields })
  await request('POST', '/api/providers', {
    name: '导览模型', kind: 'openai', base_url: provider.base_url, chat_model: 'guide-coverage',
    source_chat_context_tokens: window, is_default: true,
  })
  const route = `/api/sources/${source.id}/guide`
  return { app, request, source, provider, read: () => request('GET', route), generate: () => request('POST', route, {}) }
}

test('R3-T33: the actual bounded guide prompt spans the middle and final pages', async t => {
  const facts = ['开篇校准条件', '中段独有催化阈值', '尾页独有失效边界']
  const pages = Array.from({ length: 20 }, (_, index) => {
    const page = index + 1
    const head = page === 1 ? facts[0] : page === 10 ? facts[1] : ''
    const tail = page === 20 ? facts[2] : ''
    return { page, text: `第${page}章 🧭 ${head}《标记${page}》\n${'常规测量记录。'.repeat(110)}${tail}` }
  })
  let excerpts = facts
  const fx = await guideFixture(t, { kind: 'pdf', title: '不可当作原文的标题', pages }, () => JSON.stringify({
    overview: '实验资料', questions: excerpts.map(evidence_excerpt => ({ question: `${evidence_excerpt}是什么？`, evidence_excerpt })),
  }))
  const { scope, guide } = await fx.generate()
  const { body } = fx.provider.calls[0]
  const sent = body.messages.at(-1).content
  const estimate = body.messages.reduce((n, item) => n + Buffer.byteLength(item.content) + 8, 0)
  assert.ok(facts.every(fact => sent.includes(fact)))
  assert.equal(scope.chunks, 20)
  assert.equal(guide.stale, false)
  assert.equal(typeof guide.source_version_id, 'string')
  assert.deepEqual(guide.question_sources.map(item => [item.page, item.ordinal]), [[1, 0], [10, 9], [20, 19]])
  const coverage = guide.coverage
  assert.equal(coverage.plan_version, 1)
  assert.equal(coverage.mode, 'partial')
  assert.equal(coverage.total_chunks, 20)
  assert.equal(coverage.total_sections, 20)
  assert.ok(coverage.sent_chunks < coverage.total_chunks && coverage.clipped_chunks > 0)
  assert.equal(coverage.sent_sections, coverage.sent_chunks)
  assert.ok(coverage.sent_chars > 0 && coverage.sent_chars < scope.chars)
  assert.equal(coverage.window_tokens, 4096)
  assert.equal(coverage.input_estimate, estimate)
  assert.equal(coverage.output_reserve, body.max_tokens)
  assert.ok(estimate + body.max_tokens <= coverage.window_tokens)
  const observed = pages.filter(({ page }) => sent.includes(`《标记${page}》`)).map(({ page }) => page)
  assert.deepEqual(coverage.sent_pages, observed)
  assert.deepEqual((await fx.read()).guide, guide)
  assert.equal(fx.provider.calls.length, 1, 'reopening must not call the provider')

  // Both strings exist in the workspace, but neither is in a sent body excerpt.
  const missing = pages.find(({ page }) => !observed.includes(page)).page
  for (const invented of [`《标记${missing}》`, '不可当作原文的标题']) {
    excerpts = [invented, ...facts.slice(1)]
    await assert.rejects(fx.generate(), /不是本次材料里的原文/)
    assert.deepEqual((await fx.read()).guide, guide)
  }
})

test('R3-T33: a changed source invalidates the guide and a late reply cannot replace it', async t => {
  let rename = false
  const fx = await guideFixture(t, { kind: 'text', title: TITLE, content: MATERIAL }, async () => {
    if (rename) await fx.request('PATCH', `/api/sources/${fx.source.id}`, { title: '新版资料名称' })
    return JSON.stringify({ overview: rename ? '过期的响应' : OVERVIEW, questions })
  })
  const original = await fx.generate()
  rename = true
  await assert.rejects(fx.generate(), error => error.status === 409)
  const after = await fx.read()
  assert.deepEqual(after.guide, { ...original.guide, stale: true })
  assert.equal(fx.provider.calls.length, 2)
})

test('R3-T33: historical guides retain their parse ID with unknown coverage', async t => {
  const fx = await guideFixture(t, { kind: 'text', title: TITLE, content: MATERIAL }, () => answer)
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
  try {
    const version = db.prepare('SELECT version_id FROM sources WHERE id=?').get(fx.source.id).version_id
    db.prepare('INSERT INTO source_guides (source_id, overview, questions_json, source_version_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(fx.source.id, OVERVIEW, JSON.stringify(questions), version, new Date().toISOString())
    const { guide } = await fx.read()
    assert.equal(guide.source_version_id, version)
    assert.equal(guide.coverage, null)
    assert.equal(guide.question_sources, null)
    assert.equal(guide.stale, false)
    db.prepare('UPDATE sources SET version_id=NULL WHERE id=?').run(fx.source.id)
    assert.equal((await fx.read()).guide.stale, true)
    assert.equal(fx.provider.calls.length, 0)
  } finally { db.close() }
})

test('T20-B: a guide carries scope, overview and three grounded questions', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({
    reply(body) {
      const system = String(body.messages[0]?.content || '')
      assert.ok(system.startsWith('你是资料导读助手'), 'only the guide may call this fixture')
      return answer
    },
  })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '来源指南' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: TITLE, kind: 'text', content: MATERIAL })
  await request('POST', '/api/providers', {
    name: '指南模型', kind: 'openai', base_url: provider.base_url, chat_model: 'guide-fixture', is_default: true,
  })

  // Scope is readable before anything is generated.
  const before = await request('GET', `/api/sources/${source.id}/guide`)
  assert.deepEqual(before.scope, { kind: 'text', chars: [...MATERIAL].length, chunks: 1, pages: null, cells: 0 })
  assert.equal(before.guide, null)

  const generated = await request('POST', `/api/sources/${source.id}/guide`, {})
  assert.equal(generated.guide.overview, OVERVIEW)
  assert.deepEqual(generated.guide.questions, questions)
  assert.equal(generated.guide.model, 'guide-fixture')
  assert.equal(generated.guide.stale, false)
  assert.equal(generated.guide.coverage.mode, 'complete')
  assert.equal(generated.guide.coverage.sent_chars, [...MATERIAL].length)
  assert.equal(generated.guide.coverage.clipped_chunks, 0)
  assert.equal(provider.calls.length, 1)
  const sent = String(provider.calls[0].body.messages[1].content)
  assert.ok(sent.includes(TITLE))
  assert.ok(sent.includes('校准要求是零点核对'), 'the material is what the excerpt is checked against')

  const stored = await request('GET', `/api/sources/${source.id}/guide`)
  assert.deepEqual(stored.guide.questions, questions)

  // A refused answer must not replace the stored guide, and must say why.
  const refused = [
    [JSON.stringify({ overview: OVERVIEW, questions: [
      { question: '第一个问题？', evidence_excerpt: '材料里没有这句话' },
      ...questions.slice(1),
    ] }), /不是本次材料里的原文/],
    [JSON.stringify({ overview: OVERVIEW, questions: questions.slice(0, 2) }), /恰好 3 个问题/],
    ['我给你三个问题', /不是约定的 JSON/],
  ]
  for (const [reply, expected] of refused) {
    answer = reply
    await assert.rejects(request('POST', `/api/sources/${source.id}/guide`, {}), expected)
    const kept = await request('GET', `/api/sources/${source.id}/guide`)
    assert.equal(kept.guide.overview, OVERVIEW, 'a refused answer must not touch the stored guide')
  }

  // Only provider_id may be passed in.
  await assert.rejects(request('POST', `/api/sources/${source.id}/guide`, { overview: 'x' }), /只接受/)
  answer = JSON.stringify({ overview: OVERVIEW, questions })
})

test('T20-B: a bundle carries the guide at v20 and a restored copy claims no parse', { timeout: 25_000 }, async t => {
  const app = await startCore()
  const clean = await startCore()
  t.after(app.cleanup)
  t.after(clean.cleanup)
  const provider = await mockProvider({ reply: () => answer })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '来源指南导出' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: TITLE, kind: 'text', content: MATERIAL })
  await request('POST', '/api/providers', {
    name: '指南模型', kind: 'openai', base_url: provider.base_url, chat_model: 'guide-fixture', is_default: true,
  })
  await request('POST', `/api/sources/${source.id}/guide`, {})

  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 20, 'a bundle that carries a guide must say so')
  const carried = bundle.sources.find(item => item.source.title === TITLE)
  assert.deepEqual(carried.guide.questions, questions)
  assert.equal(carried.guide.overview, OVERVIEW)
  assert.equal(carried.guide.source_version_id, undefined, 'a workspace-local parse must not travel')

  const restored = await clean.core.request('POST', '/api/import', { bundle })
  const workspace = await clean.core.request('GET', `/api/notebooks/${restored.id}/workspace`)
  const copy = workspace.sources.find(item => item.title === TITLE)
  const view = await clean.core.request('GET', `/api/sources/${copy.id}/guide`)
  assert.deepEqual(view.guide.questions, questions)
  assert.equal(view.guide.overview, OVERVIEW)
  assert.equal(view.guide.stale, false, 'an imported guide has no parse to be stale against')
  assert.equal(view.guide.source_version_id, null)
  assert.equal(view.guide.coverage, null)

  // A bundle whose guide has the wrong question count is refused whole, in a
  // workspace that has never seen this source (a dedup hit keeps its own guide).
  const again = await startCore()
  try {
    const tampered = structuredClone(bundle)
    tampered.sources.find(item => item.source.title === TITLE).guide.questions = questions.slice(0, 2)
    await assert.rejects(again.core.request('POST', '/api/import', { bundle: tampered }), /3 个问题/)
  } finally { await again.cleanup() }
})
