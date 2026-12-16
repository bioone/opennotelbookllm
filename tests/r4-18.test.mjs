// R4-T18: per-genre style rules, an explainable rule surface and a blind A/B
// review of a style-adjusted draft.
//
// The counterexamples this file is built around:
//   * today there is no per-genre explanation of which style rules apply or
//     why, so a rule cannot be reviewed or rejected;
//   * a style-adjusted draft cannot be compared with the unadjusted one under
//     blind conditions, so the author's own blind choice is never recorded;
//   * nothing separates "the phrasing changed" from "a fact changed", so a
//     model rewrite that turns 42 ms into 24 ms or drops 不能外推 could pass as
//     a style adjustment.
//
// Every scenario goes through the real HTTP surface, the same mock provider the
// rest of the suite uses, and reads the stored state back from the workspace's
// own `app_settings` document. A green run therefore says the request path, not
// a helper, obeyed the rule.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const DRAFT = '## 判断\n本实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。\n'
const CONTROL_BODY = '本实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。'
const ADJUSTED_BODY = '先给判断：这批记录只能代表本次条件。实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。'

const RULES = { opening: 'lead_with_conclusion', closing: 'lead_with_example' }

async function setup(t, { reply = () => DRAFT } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-T18 fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'r4-18-model', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-T18 book' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '设备日志', kind: 'text',
    content: '本实验测得延迟 42 ms。只测了一台设备，不能外推。',
  })
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  const rules = (genre) => request('GET', `/api/notebooks/${book.id}/style-rules${genre ? `?genre=${encodeURIComponent(genre)}` : ''}`)
  const assign = (work_id, genre) => request('POST', `/api/notebooks/${book.id}/style-genre`, { work_id, genre })
  const decideRule = (rule_id, decision) => request('POST', `/api/notebooks/${book.id}/style-rules/${rule_id}/decision`, { decision })
  const makeNote = async (title, content) => {
    const note = await request('POST', '/api/notes', { notebook_id: book.id, title, content })
    const history = await request('GET', `/api/notes/${note.id}/revisions`)
    return { note, revision: history.revisions.find(item => item.is_current) ?? history.revisions[0] }
  }
  const signal = body => request('POST', `/api/notebooks/${book.id}/edit-signals`, body)
  const samples = () => request('GET', `/api/notebooks/${book.id}/writing-samples`)
  const admit = body => request('POST', `/api/notebooks/${book.id}/writing-samples`, body)
  const generate = body => request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', source_ids: [source.id], ...body })
  const review = body => request('POST', `/api/notebooks/${book.id}/style-reviews`, body)
  const reviewDetail = review_id => request('GET', `/api/notebooks/${book.id}/style-reviews/${review_id}`)
  const decideReview = (review_id, choice) => request('POST', `/api/notebooks/${book.id}/style-reviews/${review_id}/decision`, { choice })
  return { app, provider, request, book, source, chatCalls, rules, assign, decideRule, makeNote, signal, samples, admit, generate, review, reviewDetail, decideReview }
}

function section(detail, heading = '判断') {
  const found = detail.sections.find(item => item.heading === heading)
  assert.ok(found, `section ${heading} must exist: ${JSON.stringify(detail.sections.map(item => item.heading))}`)
  return found
}

function findRule(view, slot, action) {
  return view.rules.find(rule => rule.slot === slot && (!action || rule.action === action))
}

function reviewRule(review, ruleId) {
  return review.rules.find(rule => rule.id === ruleId)
}

/** Three works declaring the same explicit edit preference in one genre. */
async function prefer(fx, { genre, slot, action, count = 3, prefix = '作品' }) {
  const signals = []
  for (let index = 1; index <= count; index += 1) {
    const { note } = await fx.makeNote(`${prefix} ${index}`, `第 ${index} 篇自写材料，用来声明这一条编辑偏好。`)
    signals.push(await fx.signal({ work_id: note.id, intent: 'preference', slot, action }))
    await fx.assign(note.id, genre)
  }
  return signals.map(value => value.signal.id)
}

/** Accept the first matching rule and return it. */
async function acceptRule(fx, genre, slot, action) {
  const view = await fx.rules(genre)
  const rule = findRule(view, slot, action)
  assert.ok(rule, `rule ${slot}/${action} must exist for ${genre}: ${JSON.stringify(view.rules)}`)
  const accepted = await fx.decideRule(rule.id, 'accept')
  assert.equal(accepted.rule.id, rule.id)
  assert.equal(accepted.rule.state, 'active')
  return accepted.rule
}

test('R4-T18: per-genre rules list what applies and why, and opposite genres stay independent', { timeout: 60_000 }, async t => {
  const fx = await setup(t)

  // No rule exists before an explicit edit intent and a genre assignment: the
  // surface explains the genre, not a global guess.
  const empty = await fx.rules('brief')
  assert.equal(empty.genre, 'brief')
  assert.deepEqual(empty.rules, [])
  assert.equal(empty.plan.applied, false)

  const briefSignals = await prefer(fx, { genre: 'brief', slot: 'opening', action: RULES.opening })
  const reviewSignals = await prefer(fx, { genre: 'review', slot: 'opening', action: RULES.closing, prefix: '综述' })

  const brief = await fx.rules('brief')
  const briefRule = findRule(brief, 'opening', RULES.opening)
  assert.ok(briefRule, JSON.stringify(brief.rules))
  assert.equal(briefRule.state, 'needs_confirmation')
  assert.equal(briefRule.support_works, 3)
  assert.equal(briefRule.support_families.length, 3)
  assert.deepEqual([...briefRule.basis_signal_ids].sort(), [...briefSignals].sort(), 'the rule names the exact edit signals that justify it')
  assert.equal(briefRule.counterexample_works, 0)
  assert.equal(briefRule.applied, false)
  assert.ok(briefRule.value && briefRule.value !== RULES.opening, 'the human-readable value explains the rule')
  assert.deepEqual(brief.plan.protected, ['数字', '单位', '否定', '比较对象', '证据归属', '限制条件'])
  assert.equal(brief.policy.sample_policy, 'local_only')
  assert.equal(brief.provenance.ai_pool_guard, true)

  // The same slot in the other genre is a different rule: genres never share a
  // rule id or a support count.
  const review = await fx.rules('review')
  const reviewRule = findRule(review, 'opening', RULES.closing)
  assert.ok(reviewRule)
  assert.notEqual(reviewRule.id, briefRule.id)
  assert.deepEqual([...reviewRule.basis_signal_ids].sort(), [...reviewSignals].sort())
  assert.equal(findRule(review, 'opening', RULES.opening), undefined)
  assert.equal(findRule(brief, 'opening', RULES.closing), undefined)

  // A fact correction never becomes style support.
  for (let index = 1; index <= 3; index += 1) {
    const { note } = await fx.makeNote(`纠错 ${index}`, `第 ${index} 篇有需要核对的数字。`)
    await fx.signal({ work_id: note.id, intent: 'fact_correction', slot: 'measurement', action: 'fix_number' })
    await fx.assign(note.id, 'brief')
  }
  const afterFacts = await fx.rules('brief')
  assert.equal(afterFacts.rules.some(rule => rule.slot === 'measurement'), false, 'a fact correction is never learned as style')

  // Accepting is explicit and revocable; the accepted rule is the only one
  // applied, and explain_ids names why.
  const accepted = await fx.decideRule(briefRule.id, 'accept')
  assert.equal(accepted.rule.state, 'active')
  const applied = await fx.rules('brief')
  const appliedRule = findRule(applied, 'opening', RULES.opening)
  assert.equal(appliedRule.state, 'active')
  assert.equal(appliedRule.applied, true)
  assert.equal(applied.plan.applied, true)
  assert.deepEqual(applied.plan.rules.map(rule => rule.id), [briefRule.id])
  for (const signalId of briefSignals) assert.ok(applied.plan.explain_ids.includes(signalId), 'explain_ids carries the rule basis')

  const revoked = await fx.decideRule(briefRule.id, 'reject')
  assert.equal(revoked.rule.state, 'rejected')
  const afterReject = await fx.rules('brief')
  assert.equal(findRule(afterReject, 'opening', RULES.opening).state, 'rejected')
  assert.equal(afterReject.plan.applied, false, 'a rejected rule is removed from the plan immediately')
  const restored = await fx.decideRule(briefRule.id, 'accept')
  assert.equal(restored.rule.state, 'active', 'rejection is revoked by a later explicit accept')
})

test('R4-T18: AI text can never become a style source; only a verified user span becomes an example', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  const created = await fx.generate({ title: '模型草稿' })
  const target = section(created)
  await fx.assign(created.artifact.id, 'brief')

  // The model draft's own segment is never the author's style material.
  const aiSpan = created.authorship.segments.find(segment => segment.origin === 'ai_draft')
  assert.ok(aiSpan)
  const refused = await fx.admit({
    work_id: created.artifact.id, revision_id: created.revision.id, block_id: target.id,
    span: { start: aiSpan.start, end: aiSpan.end }, declared: true,
  })
  assert.equal(refused.trusted, false)
  assert.equal(refused.reason, 'not_user_original')
  assert.equal(refused.sample, null)

  const view = await fx.rules('brief')
  assert.deepEqual(view.rules, [], 'AI text supports no rule')
  assert.deepEqual(view.plan.examples, [], 'AI text is not an example')
  assert.equal(JSON.stringify(view).includes('42 ms'), false, 'the style surface never copies the model draft text')

  // Only a declared user_original span, admitted through the R4-T17 gate,
  // becomes a bounded example pointer with statistics and no raw text.
  const owned = await fx.request('PATCH', `/api/artifacts/${created.artifact.id}/sections/${target.id}`, {
    base_revision_id: created.revision.id, body: `${target.body}这是我自己补的一句判断，与模型草稿不同。`, intent: 'user_original',
  })
  const ownSpan = owned.authorship.segments.find(segment => segment.origin === 'user_original')
  assert.ok(ownSpan)
  const admitted = await fx.admit({
    work_id: created.artifact.id, revision_id: owned.revision.id, block_id: target.id,
    span: { start: ownSpan.start, end: ownSpan.end }, declared: true,
  })
  assert.equal(admitted.trusted, true, JSON.stringify(admitted))

  const withSample = await fx.rules('brief')
  assert.equal(withSample.plan.examples.length, 1)
  assert.equal(withSample.plan.examples[0].sample_id, admitted.sample.id)
  assert.equal(withSample.plan.examples[0].content_hash, admitted.sample.content_hash)
  assert.ok(withSample.plan.examples[0].stats.chars > 0)
  assert.equal(JSON.stringify(withSample).includes('这是我自己补的一句判断'), false, 'the pointer view never carries the sample text')
})

test('R4-T18: a blind A/B review hides which draft was adjusted and records the choice as an edit signal', { timeout: 90_000 }, async t => {
  const reply = body => JSON.stringify(body).includes(RULES.opening) ? ADJUSTED_BODY : DRAFT
  const fx = await setup(t, { reply })
  const created = await fx.generate({ title: '组会简报' })
  const target = section(created)
  await fx.assign(created.artifact.id, 'brief')
  await prefer(fx, { genre: 'brief', slot: 'opening', action: RULES.opening })
  const rule = await acceptRule(fx, 'brief', 'opening', RULES.opening)
  const sampleCount = (await fx.samples()).counts
  const callsBefore = fx.chatCalls().length

  const review = await fx.review({
    artifact_id: created.artifact.id, revision_id: created.revision.id,
    section_id: target.id, genre: 'brief',
  })

  // Two drafts are shown, the mapping is sealed, and no field names the arm.
  assert.equal(review.blind, true)
  assert.equal(review.decided, false)
  assert.equal(review.revealed, undefined)
  assert.equal(review.adjusted_label, undefined)
  assert.equal(review.labels, undefined)
  assert.deepEqual(review.drafts.map(draft => draft.label).sort(), ['a', 'b'])
  assert.ok(review.drafts.every(draft => draft.body.length > 0))
  assert.ok(reviewRule(review, rule.id), JSON.stringify(review.rules))
  assert.ok(review.explain_ids.length >= 1)

  // Exactly one arm was rewritten under the rule, and the other is the control:
  // the receiver proves the difference is the style block, not the facts.
  const calls = fx.chatCalls().slice(callsBefore)
  assert.equal(calls.length, 2, 'one blind review spends exactly two calls')
  const styled = calls.filter(call => JSON.stringify(call.body).includes(RULES.opening))
  assert.equal(styled.length, 1, 'only the adjusted arm carries the style rule')
  assert.match(String(styled[0].body.messages[0].content), /先给可支持的结论/, 'the human-readable rule reaches the model')
  assert.equal(JSON.stringify(calls.find(call => !JSON.stringify(call.body).includes(RULES.opening))).includes('42 ms'), true, 'both arms carry the same protected fact')

  // Rigor is reported for both arms and is identical: same claims, labels and
  // caveats between the drafts.
  assert.equal(review.rigor.equivalent, true)
  assert.equal(review.rigor.claims.control.total, review.rigor.claims.adjusted.total)
  assert.equal(review.rigor.claims.control.trusted, review.rigor.claims.adjusted.trusted)
  assert.deepEqual(review.rigor.evidence.control.labels, review.rigor.evidence.adjusted.labels)
  assert.equal(review.rigor.caveats.control.missing_limits, review.rigor.caveats.adjusted.missing_limits)
  assert.equal(review.rigor.protected.matched, true)

  // A reload before the decision stays blind.
  const reloaded = await fx.reviewDetail(review.review_id)
  assert.equal(reloaded.blind, true)
  assert.equal(reloaded.revealed, undefined)
  assert.deepEqual(reloaded.drafts, review.drafts)

  // The blind choice is the author's local act: it is recorded as an edit
  // signal, never as a new writing sample.
  const decision = await fx.decideReview(review.review_id, 'a')
  assert.equal(decision.decision.choice, 'a')
  assert.ok(decision.revealed.a === 'adjusted' || decision.revealed.a === 'control')
  assert.equal(decision.decision.adjusted, decision.revealed.a === 'adjusted')
  const after = await fx.reviewDetail(review.review_id)
  assert.equal(after.blind, false)
  assert.equal(after.decided, true)
  assert.deepEqual(after.revealed, decision.revealed)
  const counts = (await fx.samples()).counts
  assert.equal(counts.samples, sampleCount.samples, 'blind acceptance is not a sample submission')
  assert.equal(counts.signals, sampleCount.signals + 1, 'the choice is one local edit signal')

  // Choosing the adjusted draft keeps the rule; choosing the control draft is
  // explicit negative feedback that stops it. Both outcomes are valid — the
  // test asserts the recorded choice and the rule state agree.
  const view = await fx.rules('brief')
  const state = findRule(view, 'opening', RULES.opening).state
  assert.equal(state, after.revealed.a === 'adjusted' ? 'active' : 'blocked')
  if (after.revealed.a === 'adjusted') assert.equal(view.plan.applied, true)
  else assert.equal(findRule(view, 'opening', RULES.opening).counterexample_works >= 1, true)
  console.log(`# R4-T18 blind branch: chose label a -> ${after.revealed.a}; rule state ${state}; equivalent=${review.rigor.equivalent}`)
})

test('R4-T18: a style rewrite that changes a number or drops a caveat is refused before a review is offered', { timeout: 90_000 }, async t => {
  // (a) the adjusted arm turns 42 ms into 24 ms. The review system prompt
  // ("只重写") separates a blind arm from the plain generation call.
  const changedNumber = body => {
    const text = JSON.stringify(body)
    if (!text.includes('只重写')) return DRAFT
    return text.includes(RULES.opening)
      ? '本实验测得延迟 24 ms。[1] 只测了一台设备，不能外推。'
      : CONTROL_BODY
  }
  const fx = await setup(t, { reply: changedNumber })
  const created = await fx.generate({ title: '数字反例' })
  const target = section(created)
  await fx.assign(created.artifact.id, 'brief')
  await prefer(fx, { genre: 'brief', slot: 'opening', action: RULES.opening })
  await acceptRule(fx, 'brief', 'opening', RULES.opening)

  const refusedNumber = await fx.review({
    artifact_id: created.artifact.id, revision_id: created.revision.id,
    section_id: target.id, genre: 'brief',
  }).then(() => null, error => error)
  assert.ok(refusedNumber, 'a changed number must not be offered as a style-adjusted draft')
  assert.equal(refusedNumber.status, 409)
  assert.equal(refusedNumber.code, 'conflict')
  assert.match(refusedNumber.message, /42|数字/)
  assert.match(refusedNumber.message, /24/)

  // (b) the adjusted arm drops the limitation "不能外推".
  const droppedCaveat = body => {
    const text = JSON.stringify(body)
    if (!text.includes('只重写')) return DRAFT
    return text.includes(RULES.opening)
      ? '先给判断：这批记录只能代表本次条件。实验测得延迟 42 ms。[1] 只测了一台设备。'
      : CONTROL_BODY
  }
  const fx2 = await setup(t, { reply: droppedCaveat })
  const created2 = await fx2.generate({ title: '限定反例' })
  const target2 = section(created2)
  await fx2.assign(created2.artifact.id, 'brief')
  await prefer(fx2, { genre: 'brief', slot: 'opening', action: RULES.opening })
  await acceptRule(fx2, 'brief', 'opening', RULES.opening)
  const refusedCaveat = await fx2.review({
    artifact_id: created2.artifact.id, revision_id: created2.revision.id,
    section_id: target2.id, genre: 'brief',
  }).then(() => null, error => error)
  assert.ok(refusedCaveat, 'a dropped caveat must not be offered as a style adjustment')
  assert.equal(refusedCaveat.status, 409)
  assert.match(refusedCaveat.message, /不能外推|限定/)

  // (c) both arms must preserve the same caveat set, so a control arm that
  // dropped it cannot produce a review offered as a fair comparison either.
  const controlDrops = body => {
    const text = JSON.stringify(body)
    if (!text.includes('只重写')) return DRAFT
    return text.includes(RULES.opening)
      ? ADJUSTED_BODY
      : '本实验测得延迟 42 ms。[1] 只测了一台设备。'
  }
  const fx3 = await setup(t, { reply: controlDrops })
  const created3 = await fx3.generate({ title: '对照反例' })
  const target3 = section(created3)
  await fx3.assign(created3.artifact.id, 'brief')
  await prefer(fx3, { genre: 'brief', slot: 'opening', action: RULES.opening })
  await acceptRule(fx3, 'brief', 'opening', RULES.opening)
  const stillRefused = await fx3.review({
    artifact_id: created3.artifact.id, revision_id: created3.revision.id,
    section_id: target3.id, genre: 'brief',
  }).then(() => null, error => error)
  assert.ok(stillRefused, 'the caveat must be preserved by both arms to offer a fair comparison')
  assert.equal(stillRefused.status, 409)
})

test('R4-T18: generation applies only the active same-genre rules through the template path and records explain_ids', { timeout: 60_000 }, async t => {
  const reply = body => JSON.stringify(body).includes(RULES.opening) ? ADJUSTED_BODY : DRAFT
  const fx = await setup(t, { reply })

  // Signals and a sample in the brief genre: the sample feeds the descriptive
  // basis; the explicit preference is what becomes a rule.
  const briefSignals = await prefer(fx, { genre: 'brief', slot: 'opening', action: RULES.opening })
  const { note, revision } = await fx.makeNote('我的短报习惯', '结论先行是我写短报时的习惯，这是我自己写的判断句。')
  await fx.assign(note.id, 'brief')
  const admitted = await fx.admit({ work_id: note.id, revision_id: revision.id, declared: true })
  assert.equal(admitted.trusted, true, JSON.stringify(admitted))
  await acceptRule(fx, 'brief', 'opening', RULES.opening)

  // The report request carries the genre; the model sees the rule and the
  // detail explains which rule and which signals were used.
  const styled = await fx.generate({ title: '组会简报', purpose: 'brief', style_genre: 'brief' })
  assert.ok(styled.style_plan, 'the generation stores the style plan it applied')
  assert.equal(styled.style_plan.applied, true)
  assert.equal(styled.style_plan.genre, 'brief')
  assert.deepEqual(styled.style_plan.rules.map(rule => rule.slot), ['opening'])
  for (const signalId of briefSignals) assert.ok(styled.style_plan.explain_ids.includes(signalId))
  const styledCall = fx.chatCalls().at(-1)
  assert.match(JSON.stringify(styledCall.body), /lead_with_conclusion/)

  // Another genre never receives the brief rule (the default purpose maps to
  // the review genre).
  const other = await fx.generate({ title: '科研综述', purpose: 'learning' })
  assert.equal(other.style_plan, null)
  assert.equal(JSON.stringify(fx.chatCalls().at(-1).body).includes(RULES.opening), false)

  // The same plan is reachable through the existing transformation/template
  // preview path when a notebook and genre are supplied.
  const template = await fx.request('GET', '/api/transformations')
  const builtin = template.find(item => item.id === 'builtin-dense-summary')
  assert.ok(builtin)
  const preview = await fx.request('POST', `/api/transformations/${builtin.id}/preview`, {
    input_text: '本实验测得延迟 42 ms。只测了一台设备，不能外推。',
    notebook_id: fx.book.id, style_genre: 'brief',
  })
  assert.ok(preview.style_plan)
  assert.equal(preview.style_plan.applied, true)
  assert.deepEqual(preview.explain_ids, preview.style_plan.explain_ids)
  assert.match(String(fx.chatCalls().at(-1).body.messages[0].content), /lead_with_conclusion/)

  // The style plan and rule basis live in the already-installed settings store:
  // no new table, no migration, no raw sample text.
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(`personalization.style.v1:${fx.book.id}`)
    assert.ok(row, 'the style document lives in app_settings (no migration)')
    assert.equal(row.value.includes('结论先行是我写短报时的习惯'), false, 'the style document never copies the sample text')
    assert.equal(row.value.includes('prompt'), false, 'the style document stores no prompt')
  } finally {
    db.close()
  }
})
