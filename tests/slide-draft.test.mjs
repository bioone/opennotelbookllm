// R3-T16: the desktop plan draft is a core service, not a React guess. The
// goal ranks the material, the purpose shapes the page roles, and pages the
// source cannot fill stay marked placeholders that cannot pass the review,
// generate or export until a person edits and confirms them.
import assert from 'node:assert/strict'
import test from 'node:test'
import { startCore } from './fixtures.mjs'

const common = [
  '现场记录',
  '位置为甲站。',
  '设备采用方案一。',
  '记录员为甲。',
  '湿度稳定。',
  '周期为三天。',
  '校准原因是温差，校准码 C711。',
  '复测方法为三次取中值，复测码 M522。',
].join('\n')

async function textSource(request, book, title, content) {
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title, content })
  return source.id
}

test('R3-T16: the goal and purpose drive the draft, and unfilled templates cannot be approved', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '起草' })
    const sourceId = await textSource(request, book, '记录', common)

    // The goal decides which original lines are selected: the calibrating line
    // for the FAQ goal, the retest line for the report goal.
    const faq = await request('POST', `/api/notebooks/${book.id}/slide-plans/draft`, {
      source_ids: [sourceId], goal: '解释校准原因及校准码 C711', purpose: 'faq',
    })
    assert.equal(faq.pages.length, 5)
    assert.equal(faq.placeholder_pages, 0)
    assert.ok(faq.pages.some(page => page.facts.some(fact => String(fact.quote).includes('C711'))), 'the FAQ draft carries the calibrating line')
    const report = await request('POST', `/api/notebooks/${book.id}/slide-plans/draft`, {
      source_ids: [sourceId], goal: '分析复测方法及复测码 M522', purpose: 'report',
    })
    assert.ok(report.pages.some(page => page.facts.some(fact => String(fact.quote).includes('M522'))), 'the report draft carries the retest line')
    assert.notDeepEqual(faq.pages.map(page => page.title), report.pages.map(page => page.title), 'purpose shapes the page roles')
    assert.notDeepEqual(faq.pages, report.pages, 'the two purposes draft different content')

    // The drafted pages go through the production create, review and generate
    // routes exactly as the desktop sends them.
    const created = await request('POST', `/api/notebooks/${book.id}/slide-plans`, {
      title: 'FAQ', goal: '解释校准原因及校准码 C711', purpose: 'faq', source_ids: [sourceId], pages: faq.pages,
    })
    await request('POST', `/api/slides/${created.id}/plan/review`, { base_revision: 1 })
    const generated = await request('POST', `/api/slides/${created.id}/generate`, {})
    assert.equal(generated.pages.length, 5)

    // A one-line source cannot fill five pages: the draft marks the unfilled
    // pages as placeholders, states what is missing, and the review stays closed.
    const thin = await request('POST', '/api/notebooks', { name: '薄资料' })
    const thinSource = await textSource(request, thin, '唯一记录', '唯一测量结果为 42 ms。')
    const thinDraft = await request('POST', `/api/notebooks/${thin.id}/slide-plans/draft`, {
      source_ids: [thinSource], goal: '根据唯一一条数据生成内容', purpose: 'slides',
    })
    assert.equal(thinDraft.pages.length, 5)
    assert.equal(thinDraft.placeholder_pages, 4)
    assert.match(String(thinDraft.missing), /资料|补充|证据/)

    const thinPlan = await request('POST', `/api/notebooks/${thin.id}/slide-plans`, {
      title: '薄', goal: '根据唯一一条数据生成内容', purpose: 'slides', source_ids: [thinSource], pages: thinDraft.pages,
    })
    assert.equal(thinPlan.plan.pages.filter(page => page.placeholder).length, 4)
    const blocked = await request('POST', `/api/slides/${thinPlan.id}/plan/review`, { base_revision: 1 }).then(() => null, error => error)
    assert.equal(blocked?.status, 409)
    assert.match(String(blocked?.message), /模板|补充/)
    await assert.rejects(request('GET', `/api/slides/${thinPlan.id}/pptx`), /尚未审核|模板/)

    // Editing and saving each placeholder is the explicit confirmation; after
    // that the plan can be reviewed, generated and exported.
    const detail = await request('GET', `/api/slides/${thinPlan.id}`)
    const pages = detail.plan.pages.map(page => page.placeholder
      ? { ...page, title: `${page.title}（已确认）`, bullets: ['用户确认的创作说明'], placeholder: false }
      : page)
    await request('PATCH', `/api/slides/${thinPlan.id}/plan`, {
      base_revision: 1, goal: detail.plan.goal, purpose: detail.plan.purpose, source_ids: detail.plan.source_ids, pages,
    })
    await request('POST', `/api/slides/${thinPlan.id}/plan/review`, { base_revision: 2 })
    await request('POST', `/api/slides/${thinPlan.id}/generate`, {})
    assert.ok((await request('GET', `/api/slides/${thinPlan.id}/pptx`)).base64.length > 0)
  } finally { await app.cleanup() }
})
