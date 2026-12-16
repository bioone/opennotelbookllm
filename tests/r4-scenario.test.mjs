// Phase B first scenario (b-scenario): two papers that disagree on the same
// question plus the reader's own annotation. The plan must state the
// difference before generation, the annotation must travel with the evidence,
// the generated report must keep the confirmed plan, and coverage must never
// claim a full read it did not perform. Reading levels, charts, term expansion
// and the transfer question are appended by T13/T14/T15.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startCore, mockProvider } from './fixtures.mjs'
import { seedScenario, seedScaleScenario, QUESTION, MARKERS } from './scenario-fixtures.mjs'

const REPLY = [
  '## 判断',
  '在干燥季节、本人站点的条件下，两篇资料的日均结论并不冲突：雨季站点的瞬时峰值结论不能外推到干燥条件 [1][2]。',
  '',
  '## 口径差异',
  '两篇资料的站点与指标口径不同，差异来自条件与口径，而不是谁的数据错误 [1][2]。',
  '',
  '## 条件结论',
  '若关注本人站点的日均判断，低频采样足够；若要监控瞬时峰值，仍需高频采样 [1][2]。',
  '',
  '## 局限',
  '只有两篇资料、两个站点，不能外推 [1][2]。',
].join('\n')

async function setup(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: async () => REPLY })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'scenario fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'scenario-fixture', is_default: true,
  })
  const seeded = await seedScenario(request)
  const chats = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  return { app, request, chats, ...seeded }
}

test('R4-scenario: the plan states the paper difference and names the personal annotation', { timeout: 60_000 }, async t => {
  const { request, base, paperA, paperB } = await setup(t)
  const plan = await request('POST', `${base}/report-plans`, {
    kind: 'report', title: '采样策略研究', question: QUESTION,
    source_ids: [paperA.id, paperB.id], purpose: 'decision', depth: 'guided',
  })
  assert.equal(plan.version, 1)
  assert.ok(plan.contradictions.length >= 1, `expected a stated difference: ${JSON.stringify(plan.contradictions)}`)
  const sides = plan.contradictions.flatMap(conflict => conflict.sides.map(side => side.source_id))
  assert.ok(sides.includes(paperA.id) && sides.includes(paperB.id), 'both papers take a side')
  const difference = plan.outline.find(item => item.intent === 'difference')
  assert.ok(difference, 'the outline must carry the difference as its own item')
  assert.match(JSON.stringify(difference), /雨季|干燥/)
  // The reader's own annotation is part of the plan, not only of the notebook.
  const serialized = JSON.stringify(plan)
  assert.ok(
    serialized.includes(MARKERS.annotation) || serialized.includes('只有干燥季节算数'),
    'the plan must name the personal annotation',
  )
})

test('R4-scenario: the report keeps the confirmed plan, the annotation, and honest coverage', { timeout: 60_000 }, async t => {
  const { request, base, paperA, paperB, chats } = await setup(t)
  const planBody = {
    kind: 'report', title: '采样策略研究', question: QUESTION,
    source_ids: [paperA.id, paperB.id], purpose: 'decision', depth: 'guided',
  }
  const plan = await request('POST', `${base}/report-plans`, planBody)
  const created = await request('POST', `${base}/artifacts`, { ...planBody, plan_digest: plan.digest })
  assert.equal(created.plan.digest, plan.digest, 'the published plan is the confirmed one')
  assert.ok(created.plan.outline.some(item => item.intent === 'difference'))
  const coverage = created.coverage ?? created.plan.coverage
  assert.ok(coverage, 'the report carries a coverage receipt')
  assert.equal(coverage.claimed_full_text, coverage.read_percent === 100, 'coverage never over-claims')
  const prompt = JSON.stringify(chats().at(-1).body)
  assert.ok(prompt.includes(MARKERS.paperA) && prompt.includes(MARKERS.paperB), 'both papers reach the model')
  assert.ok(prompt.includes(MARKERS.annotation), 'the personal annotation reaches the model')
  const bound = created.plan.outline.filter(item => item.evidence?.length)
  assert.ok(bound.length >= 1, 'outline items carry evidence')
  for (const item of bound) {
    for (const entry of item.evidence) {
      if (entry.kind === 'note') {
        // An annotation is not a source parse: it must carry its own identity
        // (id + content hash) instead of a legal source version.
        assert.ok(entry.note_id && entry.content_hash, 'annotation evidence carries its own identity')
      } else {
        assert.equal(entry.version_legal, true, `${JSON.stringify(entry)} must point at a legal version`)
      }
    }
  }
})

test('R4-scenario: the article keeps the same facts across brief/core/deep and returns to the source', { timeout: 60_000 }, async t => {
  const { request, base, paperA, paperB } = await setup(t)
  const planBody = {
    kind: 'report', title: '采样策略研究', question: QUESTION,
    source_ids: [paperA.id, paperB.id], purpose: 'learning', depth: 'guided',
  }
  const plan = await request('POST', `${base}/report-plans`, planBody)
  const created = await request('POST', `${base}/artifacts`, { ...planBody, plan_digest: plan.digest })
  const article = (await request('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.id}/article`)).article
  assert.equal(article.schemaVersion, 'ArticleSpec/v1')
  assert.ok(article.claims.length >= 2, 'the article keeps claim-bearing sentences')
  assert.ok(article.claims.some(claim => String(claim.qualification ?? '').includes('不能外推')), 'the source limitation reaches the article')
  const claimById = new Map(article.claims.map(claim => [claim.id, claim]))
  for (const block of article.blocks) {
    assert.ok(block.levels.includes('core'), 'core is always available')
    for (const claimId of block.claimIds) assert.ok(claimById.has(claimId), `${claimId} must be a real claim`)
  }
  // The annotation travels in the confirmed plan (tests 1/2); the article's
  // evidence list carries the source versions a reader can jump back to.
  assert.ok(article.evidence.length >= 1)
  assert.ok(article.evidence.every(item => typeof item.sourceVersionId === 'string' && item.sourceVersionId.length > 0))
  const claimIds = new Set(article.claims.map(claim => claim.id))
  for (const claim of article.claims) {
    for (const id of claim.evidenceIds) {
      assert.ok(article.evidence.some(item => item.id === id), `${id} must resolve to evidence`)
    }
    assert.ok(String(claim.qualification ?? '').length > 0, `${claim.id} keeps a qualification`)
  }
  assert.ok(article.claims.some(claim => claim.evidenceIds.length >= 1), 'at least one claim points at evidence')
  for (const id of claimIds) assert.ok(typeof id === 'string')
})

test('R4-scenario scale: 100+ sources with unreadable material report honest, partial coverage', { timeout: 180_000 }, async t => {
  const { app, request } = await setup(t)
  const scaled = await seedScaleScenario(request, { dataDir: app.dataDir, normal: 97, unreadable: 2 })
  const planBody = {
    kind: 'report', title: '采样策略规模研究', question: QUESTION,
    source_ids: [...scaled.sources.map(source => source.id), ...scaled.unreadable], purpose: 'decision', depth: 'quick',
  }
  const plan = await request('POST', `${scaled.base}/report-plans`, planBody)
  const created = await request('POST', `${scaled.base}/artifacts`, { ...planBody, plan_digest: plan.digest })
  const coverage = created.coverage ?? created.plan.coverage
  assert.ok(coverage.total_sources >= scaled.sources.length, 'the scope covers every selected source')
  assert.equal(coverage.claimed_full_text, false, '20+ sources at the quick tier cannot claim a full read')
  assert.ok(coverage.read_percent < 100)
  assert.ok(coverage.unread_sources >= 1, 'unread sources are explicit')
  // The unparseable placeholders are named as not ready, not silently counted.
  assert.ok(
    coverage.unread.some(entry => scaled.unreadable.includes(entry.source_id) && ['no_readable_text', 'not_ready'].includes(entry.reason)),
    `the unparseable reason is explicit: ${JSON.stringify(coverage.unread)}`,
  )
  // The personal annotation still travels with the large scope.
  const serialized = JSON.stringify(created.plan)
  assert.ok(serialized.includes(scaled.annotation.id) || serialized.includes('只有干燥季节算数'), 'the annotation stays in the plan')
})
