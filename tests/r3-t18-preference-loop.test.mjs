// R3-T18 follow-up (joint R4-T18): the desktop's own edit path must be enough
// to teach a genre rule, and an accepted rule must be revocable so the next
// generation stops applying it. This closes the loop the 2026-12-16 review
// found broken ("从桌面教会它一种写法仍然走不通"):
//
//   a) three reports of purpose `brief`, each edited through the real section
//      PATCH with intent=preference, file themselves under genre `brief` and
//      produce one explainable rule with three supporting works — no hidden
//      API genre assignment;
//   b) accepting the rule applies it to the next same-purpose generation with
//      the rule ids recorded;
//   c) rejecting the accepted rule revokes it: the rule state flips and the
//      next generation applies nothing;
//   d) another genre is untouched by the same signal set.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const statement = '站记录了延迟 42 ms。[1] 只测了一台设备，不能外推。'

async function setup(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => `## 结论\n${statement}\n` })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'R3-T18 偏好闭环', kind: 'openai', base_url: provider.base_url, chat_model: 'r3-t18-loop', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: '偏好闭环本' })
  const base = `/api/notebooks/${book.id}`
  const rules = genre => request('GET', `${base}/style-rules${genre ? `?genre=${encodeURIComponent(genre)}` : ''}`)
  const decideRule = (ruleId, decision) => request('POST', `${base}/style-rules/${ruleId}/decision`, { decision })
  const reports = []
  for (const label of ['甲', '乙', '丙']) {
    const source = await request('POST', '/api/sources', { notebook_id: book.id, title: `${label}站记录`, kind: 'text', content: `${label}${statement}` })
    const created = await request('POST', `${base}/artifacts`, { kind: 'report', purpose: 'brief', title: `${label}站简报`, source_ids: [source.id] })
    reports.push(created)
  }
  return { app, request, book, base, reports, rules, decideRule, generate: body => request('POST', `${base}/artifacts`, { kind: 'report', purpose: 'brief', source_ids: [reports[0].sections[0].evidence[0].source_id], ...body }) }
}

test('R3-T18(i): three desktop preference saves form one confirmable, revocable genre rule', { timeout: 90_000 }, async t => {
  const fx = await setup(t)
  // a) The exact desktop edit route, three times.
  for (const [index, report] of fx.reports.entries()) {
    const current = await fx.request('GET', `/api/artifacts/${report.artifact.id}`)
    const section = current.sections[0]
    await fx.request('PATCH', `/api/artifacts/${report.artifact.id}/sections/${section.id}`, {
      base_revision_id: current.revision.id,
      body: `适用范围有限。${section.body}`,
      intent: 'preference',
    })
    assert.ok(index >= 0)
  }

  // The rule appears from the editor path alone, with its support visible.
  const view = await fx.rules('brief')
  const rule = view.rules.find(item => item.action === 'prefer')
  assert.ok(rule, `the desktop edits form a rule: ${JSON.stringify(view.rules)}`)
  assert.equal(rule.state, 'needs_confirmation')
  assert.equal(rule.support_works, 3, 'three independent works support it')
  assert.ok(rule.basis_signal_ids.length >= 3, 'the explaining signals are named')
  assert.deepEqual(view.genres.find(item => item.genre === 'brief')?.works, 3, 'all three works filed under brief')

  // b) Accept, then the next same-purpose generation applies exactly this rule.
  await fx.decideRule(rule.id, 'accept')
  assert.equal((await fx.rules('brief')).rules.find(item => item.id === rule.id).state, 'active')
  const generated = await fx.generate({ title: '应用规则' })
  const detail = await fx.request('GET', `/api/artifacts/${generated.artifact.id}/revisions/${generated.revision.id}`)
  assert.ok(detail.style_plan, 'the applied plan is recorded on the revision')
  assert.ok(detail.style_plan.rules.some(item => item.id === rule.id), `the applied rule is named: ${JSON.stringify(detail.style_plan)}`)
  assert.ok(detail.style_plan.explain_ids.length > 0, 'the applied plan keeps its explaining sign ids')

  // c) Revoke through the same decision surface: the rule stops applying.
  await fx.decideRule(rule.id, 'reject')
  const revoked = (await fx.rules('brief')).rules.find(item => item.id === rule.id)
  assert.equal(revoked.state, 'rejected', 'an accepted rule can be revoked by the author')
  const after = await fx.generate({ title: '撤销后不再应用' })
  const afterDetail = await fx.request('GET', `/api/artifacts/${after.artifact.id}/revisions/${after.revision.id}`)
  assert.equal(afterDetail.style_plan ?? null, null, 'the revoked rule is not applied')

  // d) Another genre never inherits the brief rule set.
  const decision = await fx.rules('decision')
  assert.deepEqual(decision.rules, [], 'the other genre has no rule of its own')
  assert.equal(decision.genres.find(item => item.genre === 'decision')?.rules_pending ?? 0, 0)
  assert.equal(decision.genres.find(item => item.genre === 'brief')?.rules_active ?? 0, 0, 'the brief rule set is separate and revoked')
})

test('R3-T18(n): rules show real before/after evidence, exclude one basis, and revoke a preference', { timeout: 120_000 }, async t => {
  const fx = await setup(t)
  const edited = new Map()
  for (const [index, report] of fx.reports.entries()) {
    const current = await fx.request('GET', `/api/artifacts/${report.artifact.id}`)
    const section = current.sections[0]
    const before = (section.body.trim().match(/^.*?[。！？]/)?.[0] ?? section.body.trim()).trim()
    const after = `这是第${index + 1}次真实改动的结论句。`
    const next = await fx.request('PATCH', `/api/artifacts/${report.artifact.id}/sections/${section.id}`, {
      base_revision_id: current.revision.id,
      body: `${after}${section.body}`,
      intent: 'preference',
    })
    edited.set(report.artifact.id, {
      before, after, baseRevisionId: current.revision.id, revisionId: next.revision.id,
      sectionId: section.id, heading: section.heading, title: report.artifact.title,
    })
  }

  // Authorship signals stay text-free: provenance is ids only, sentences are read from revisions.
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(`personalization.author.v1:${fx.book.id}`)
    assert.ok(row, 'the authorship doc exists')
    assert.equal(row.value.includes('真实改动的结论句'), false, 'no edited sentence text is stored in edit signals')
    assert.equal(row.value.includes('只测了一台设备'), false, 'no original sentence text is stored in edit signals')
  } finally { db.close() }

  const view = await fx.rules('brief')
  const rule = view.rules.find(item => item.action === 'prefer')
  assert.ok(rule, `desktop edits form the rule: ${JSON.stringify(view.rules)}`)
  assert.equal(rule.state, 'needs_confirmation')
  assert.equal(rule.support_works, 3)
  assert.ok(Array.isArray(rule.evidence), 'a rule carries its per-evidence list')
  for (const [workId, expected] of edited) {
    const entry = rule.evidence.find(item => item.work_id === workId)
    assert.ok(entry, `evidence for ${workId} is listed: ${JSON.stringify(rule.evidence)}`)
    assert.ok(rule.basis_signal_ids.includes(entry.signal_id))
    assert.equal(entry.intent, 'preference')
    assert.equal(entry.work_title, expected.title)
    assert.equal(entry.section_heading, expected.heading)
    assert.equal(entry.before, expected.before, 'before is the real old sentence')
    assert.equal(entry.after, expected.after, 'after is the real new sentence')
    assert.equal(entry.base_revision_id, expected.baseRevisionId)
    assert.equal(entry.revision_id, expected.revisionId)
    assert.equal(entry.block_id, expected.sectionId)
    assert.ok(entry.at_ms > 0)
    assert.equal(entry.source, 'artifact_revision')
  }

  // Accepting applies the rule; the plan names the rule.
  await fx.decideRule(rule.id, 'accept')
  const active = (await fx.rules('brief')).rules.find(item => item.id === rule.id)
  assert.equal(active.state, 'active')
  assert.equal(active.applied, true)
  const generated = await fx.generate({ title: '应用真实依据规则' })
  const generatedDetail = await fx.request('GET', `/api/artifacts/${generated.artifact.id}/revisions/${generated.revision.id}`)
  assert.ok(generatedDetail.style_plan?.rules?.some(item => item.id === rule.id), 'the accepted rule enters the plan')

  // Excluding one work's basis drops support 3 -> 2 and withdraws it from the plan.
  const excludedWork = fx.reports[1].artifact.id
  const excludedEntry = active.evidence.find(item => item.work_id === excludedWork)
  assert.ok(excludedEntry, 'second work has its own basis entry')
  const excluded = await fx.request('POST', `${fx.base}/edit-signals/${excludedEntry.signal_id}/exclude`, {})
  assert.deepEqual({ excluded: excluded.excluded, signal_id: excluded.signal_id }, { excluded: true, signal_id: excludedEntry.signal_id })
  const reducedView = await fx.rules('brief')
  const reduced = reducedView.rules.find(item => item.id === rule.id)
  assert.ok(reduced, 'the rule still exists while collecting')
  assert.equal(reduced.support_works, 2, 'one basis excluded drops support to two works')
  assert.ok(['collecting', 'needs_confirmation'].includes(reduced.state), `accepted decision falls back when support drops: ${reduced.state}`)
  assert.notEqual(reduced.state, 'active')
  assert.equal(reduced.applied, false)
  assert.equal(reducedView.plan.applied, false, 'a rule below the support bar is removed from the plan')
  assert.deepEqual(reducedView.plan.rules, [])
  assert.equal(reduced.basis_signal_ids.includes(excludedEntry.signal_id), false)
  assert.equal(reduced.evidence.some(item => item.signal_id === excludedEntry.signal_id), false)

  // Excluding is idempotent and the rule stays withdrawn.
  const again = await fx.request('POST', `${fx.base}/edit-signals/${excludedEntry.signal_id}/exclude`, {})
  assert.equal(again.excluded, true)
  assert.equal((await fx.rules('brief')).rules.find(item => item.id === rule.id).support_works, 2)

  // Unknown signals are 404; another notebook cannot exclude this notebook's signal.
  await assert.rejects(
    fx.request('POST', `${fx.base}/edit-signals/signal-does-not-exist/exclude`, {}),
    error => error.status === 404,
  )
  const otherBook = await fx.request('POST', '/api/notebooks', { name: '别的笔记本' })
  await assert.rejects(
    fx.request('POST', `/api/notebooks/${otherBook.id}/edit-signals/${excludedEntry.signal_id}/exclude`, {}),
    error => error.status === 404,
  )

  // A declared signal without revisions keeps before/after null and says so.
  const note = await fx.request('POST', '/api/notes', { notebook_id: fx.book.id, title: '声明偏好笔记', content: '这是我自己的笔记正文。' })
  await fx.request('POST', `${fx.base}/style-genre`, { work_id: note.id, genre: 'brief' })
  await fx.request('POST', `${fx.base}/edit-signals`, { work_id: note.id, intent: 'preference', slot: 'closing', action: 'lead_with_example' })
  const declaredView = await fx.rules('brief')
  const declaredRule = declaredView.rules.find(item => item.slot === 'closing' && item.action === 'lead_with_example')
  assert.ok(declaredRule, 'declared signal forms its own rule')
  assert.equal(declaredRule.evidence.length, 1)
  assert.equal(declaredRule.evidence[0].before, null)
  assert.equal(declaredRule.evidence[0].after, null)
  assert.equal(declaredRule.evidence[0].source, 'declared')
  assert.equal(declaredRule.evidence[0].work_title, '声明偏好笔记')
  assert.equal(declaredRule.evidence[0].section_heading, null)

  // Revoking the preference ("撤销偏好") sets the rule to rejected and out of the plan.
  await fx.decideRule(rule.id, 'reject')
  const revokedView = await fx.rules('brief')
  const revoked = revokedView.rules.find(item => item.id === rule.id)
  assert.equal(revoked.state, 'rejected')
  assert.equal(revoked.applied, false)
  assert.equal(revokedView.plan.applied, false)
  assert.deepEqual(revokedView.plan.rules, [])
})
