// T20-B. A source guide: the scope of a source, an overview, and three
// questions whose excerpts must appear verbatim in the material the model was
// given. A refused answer must leave the stored guide exactly as it was, and a
// bundle must carry the guide at v20 with no workspace-local parse reference.
import assert from 'node:assert/strict'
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

  // A bundle whose guide has the wrong question count is refused whole, in a
  // workspace that has never seen this source (a dedup hit keeps its own guide).
  const again = await startCore()
  try {
    const tampered = structuredClone(bundle)
    tampered.sources.find(item => item.source.title === TITLE).guide.questions = questions.slice(0, 2)
    await assert.rejects(again.core.request('POST', '/api/import', { bundle: tampered }), /3 个问题/)
  } finally { await again.cleanup() }
})
