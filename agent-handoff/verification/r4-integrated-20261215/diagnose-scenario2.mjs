// Diagnostic for the two new scenario assertions.
import { startCore, mockProvider } from '../../../tests/fixtures.mjs'
import { seedScenario, seedScaleScenario, QUESTION } from '../../../tests/scenario-fixtures.mjs'

const REPLY = '## 判断\n条件不同，结论不同 [1][2]。\n\n## 局限\n不能外推 [1]。'
const provider = await mockProvider({ reply: async () => REPLY })
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'diag', kind: 'openai', base_url: provider.base_url, chat_model: 'diag', is_default: true })
  const { base, paperA, paperB } = await seedScenario(request)
  const planBody = { kind: 'report', title: 't', question: QUESTION, source_ids: [paperA.id, paperB.id], purpose: 'learning', depth: 'guided' }
  const plan = await request('POST', `${base}/report-plans`, planBody)
  const created = await request('POST', `${base}/artifacts`, { ...planBody, plan_digest: plan.digest })
  const article = (await request('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.id}/article`)).article
  console.log('ARTICLE evidence:', JSON.stringify(article.evidence.map(e => ({ id: e.id, title: e.title, note: e.note_id ?? null, version: e.sourceVersionId })), null, 1).slice(0, 600))
  console.log('ARTICLE claim sample:', JSON.stringify(article.claims.slice(0, 2), null, 1).slice(0, 500))

  const scaled = await seedScaleScenario(request, { dataDir: app.dataDir, normal: 3, unreadable: 1 })
  const scaleBody = { kind: 'report', title: 'scale', question: QUESTION, source_ids: scaled.sources.map(s => s.id), purpose: 'decision', depth: 'quick' }
  const scalePlan = await request('POST', `${scaled.base}/report-plans`, scaleBody)
  const scaleCreated = await request('POST', `${scaled.base}/artifacts`, { ...scaleBody, plan_digest: scalePlan.digest })
  console.log('SCALE sources returned:', scaled.sources.length, 'unreadable:', scaled.unreadable.length)
  console.log('SCALE coverage:', JSON.stringify(scaleCreated.coverage ?? scaleCreated.plan.coverage, null, 1).slice(0, 700))
  console.log('SCALE plan keys:', Object.keys(scaleCreated.plan))
  console.log('SCALE unreadable named:', JSON.stringify(scaleCreated.plan).includes(scaled.unreadable[0]))
} finally {
  await provider.close()
  await app.cleanup()
}
