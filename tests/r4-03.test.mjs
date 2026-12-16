// R4-T03. An ordinary report gets a verification of every claim it makes, so a
// wrong number next to a resolvable [1] can never carry a trusted badge, and a
// limitations section that follows the bibliography is never silently dropped.
//
// The three checks are separate facts and must stay separate in the detail:
//   citation_resolved - the [n] label maps to an evidence row of this section;
//   span_present      - the exact measurement span occurs in the cited excerpt;
//   fact_supported    - the measurement (unit/dimension/comparison) is supported
//                       by that excerpt, and no unconditional extrapolation
//                       contradicts an explicit non-extrapolation limit.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const SOURCE = '本实验测得延迟 42 ms。只测了一台设备，不能外推。'
// The R4 intake counterexample: source says 42 ms / one device only, the model
// writes 98765 ms / all devices, and a resolvable [1] used to make it "supported".
// The "## 局限" section comes after the "来源：" bibliography.
const CONTRADICTED = '## 结论\n本实验测得延迟 98765 ms。[1] 所有设备均满足此标准。\n\n来源：\n测试台 A\n\n## 局限\n只测了一台设备，不能外推。[1]'
// Positive control: the same shape with the number that the source supports.
const SUPPORTED = '## 结论\n本实验测得延迟 42 ms。[1]\n\n## 局限\n只测了一台设备，不能外推。[1]\n'

async function generate(t, reply) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-T03 fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'r4-03-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '主张核证' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '设备 A', kind: 'text', content: SOURCE,
  })
  return { request, book, source }
}

test('R4-T03: a contradicted measurement is not supported, the limitation survives, and the checks stay separate', { timeout: 30_000 }, async t => {
  const { request, book, source } = await generate(t, CONTRADICTED)
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '延迟核证', source_ids: [source.id],
  })

  // (b) The "## 局限" section after "来源：" survives parsing and is visible.
  assert.deepEqual(created.sections.map(section => section.heading), ['结论', '局限'])
  const limits = created.sections.find(section => section.heading === '局限')
  assert.match(limits.body, /不能外推/)
  // The bibliography itself is not smuggled into a section body.
  assert.ok(!created.sections.some(section => section.body.includes('测试台 A')))

  // (a) The wrong number keeps its original text but loses the trusted badge.
  const conclusion = created.sections.find(section => section.heading === '结论')
  assert.notEqual(conclusion.status, 'supported')
  assert.equal(conclusion.status, 'needs_review')
  assert.match(conclusion.body, /98765 ms/)
  assert.match(conclusion.body, /所有设备均满足/, 'the original sentence is never rewritten')

  // (d) Resolvability, span existence and factual support are reported apart.
  const checks = conclusion.claim_checks
  assert.ok(Array.isArray(checks) && checks.length >= 1, 'the section carries per-claim checks')
  const wrong = checks.find(check => check.text.includes('98765'))
  assert.ok(wrong, 'the contradicted measurement has its own check')
  assert.equal(wrong.citation_resolved, true, 'the [1] label does resolve')
  assert.equal(wrong.span_present, false, 'the exact span 98765 ms does not occur in the cited excerpt')
  assert.equal(wrong.fact_supported, false, 'the cited excerpt supports 42 ms, not 98765 ms')
  assert.equal(wrong.state, 'needs_review')
  assert.deepEqual(wrong.anchors, [1])
  assert.ok(Number.isInteger(wrong.span.start) && wrong.span.end > wrong.span.start && wrong.span.end <= conclusion.body.length)
  assert.ok(wrong.reason.length > 0, 'the check says why it is not trusted')

  // The unconditional claim against an explicit "不能外推" source is downgraded too.
  const extrapolation = checks.find(check => check.text.includes('所有设备'))
  assert.ok(extrapolation, 'the unconditional sentence has its own check')
  assert.equal(extrapolation.fact_supported, false)
  assert.equal(extrapolation.state, 'needs_review')

  // The citation is still locatable: the badge was downgraded, the evidence is not hidden.
  const evidence = conclusion.evidence[0]
  const resolved = await request('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.revision_number}/evidence/${evidence.evidence_id}/resolve`)
  assert.equal(resolved.status, 'current_text_match')
  assert.match(resolved.content, /42 ms/)

  // Nothing was dropped from the report's sources.
  assert.deepEqual(created.missing_limits, [])
})

test('R4-T03: the positive control 42 ms stays supported, locatable and span-verified', { timeout: 30_000 }, async t => {
  const { request, book, source } = await generate(t, SUPPORTED)
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '延迟正例', source_ids: [source.id],
  })
  assert.deepEqual(created.sections.map(section => section.heading), ['结论', '局限'])
  const conclusion = created.sections.find(section => section.heading === '结论')
  assert.equal(conclusion.status, 'supported')
  const check = conclusion.claim_checks.find(item => item.text.includes('42 ms'))
  assert.ok(check)
  assert.equal(check.citation_resolved, true)
  assert.equal(check.span_present, true)
  assert.equal(check.fact_supported, true)
  assert.equal(check.state, 'supported')
  const resolved = await request('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.revision_number}/evidence/${conclusion.evidence[0].evidence_id}/resolve`)
  assert.equal(resolved.status, 'current_text_match')
  assert.match(resolved.content, /42 ms/)
})

test('R4-T03: a limitation the report dropped is reported instead of silently disappearing', { timeout: 30_000 }, async t => {
  const { request, book, source } = await generate(t, '## 结论\n本实验测得延迟 42 ms。[1]\n')
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '缺局限', source_ids: [source.id],
  })
  assert.ok(Array.isArray(created.missing_limits) && created.missing_limits.length >= 1)
  const missing = created.missing_limits.find(item => String(item.text ?? '').includes('不能外推') || String(item.phrase ?? '').includes('不能外推'))
  assert.ok(missing, `the limitation must be listed: ${JSON.stringify(created.missing_limits)}`)
  assert.equal(missing.label, 1)
})

test('R4-T03: an imported legacy report keeps its trailing limitation and reads back', { timeout: 30_000 }, async t => {
  const { request, book } = await generate(t, SUPPORTED)
  const imported = await request('POST', `/api/notebooks/${book.id}/artifacts/import-markdown`, {
    kind: 'report', markdown: `# 旧报告\n\n${CONTRADICTED}\n`,
  })
  assert.equal(imported.revision.origin, 'imported_markdown')
  assert.deepEqual(imported.sections.map(section => section.heading), ['结论', '局限'])
  const limits = imported.sections.find(section => section.heading === '局限')
  assert.match(limits.body, /不能外推/)
  const reloaded = await request('GET', `/api/artifacts/${imported.artifact.id}`)
  assert.deepEqual(reloaded.sections.map(section => section.heading), ['结论', '局限'])
  assert.notEqual(reloaded.sections.find(section => section.heading === '结论').status, 'supported')
})
