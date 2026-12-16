// R4-T16: per-concept reading depth, previewed before it is applied and
// reversible at any time.
//
// Everything below runs on the real HTTP surface against a temporary SQLite
// workspace and the local mock provider. The article facts are the R4-T13
// ArticleSpec (fetched through the production article route), the knowledge
// state comes from the R4-T14 learning evidence rows, and the memory entries
// are the R4-T11 contract. The acceptance conditions from the card:
//   (a) a preview says what a depth choice will emphasize/simplify, which
//       memory entries it uses and the request-cost delta — and it writes
//       nothing (a following read still reports the old direction);
//   (b) every concept carries its own depth: brief for one concept and deep
//       for another coexist and changing one leaves the other alone;
//   (c) deep and brief are reversible over the same revision: claim
//       statements, qualifications and evidence are byte-identical before and
//       after every switch, and reset leaves no personalization residue while
//       keeping a replayable reset event;
//   (d) behavioral signals (dwell time, opened details) are reported as
//       ignored and never change the knowledge state; a self-reported memory
//       entry is shown as self-report only; with memory off no derived
//       suggestion is used;
//   (e) no reader action automatically calls a model: the mock provider count
//       never moves; and 200 switches each report their token delta.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const ANSWER = [
  '## 结论',
  '高频采样把响应时间降到 42 ms [1]，但该结果只来自一台设备，不能外推。',
  '',
  '## 对照',
  '干燥站点在多设备日均值下保持稳定 [2]，两篇资料的差异来自站点与口径，不是谁的数据错。',
  '',
  '## 局限',
  '样本条件限制了结论的适用范围 [1]。',
  '',
].join('\n')

const SOURCE_A = '雨季站点只有一台设备，测得响应时间为 42 ms。该结果只来自一台设备，不能外推。'
const SOURCE_B = '干燥站点使用多台设备，日均值显示低频采样足够。结论仅适用于干燥季节。'

const QUESTION_COUNT = 3
const kinds = ['single_choice', 'multiple_choice', 'fill_blank']

// The quiz model answers from whichever excerpt set the request carries, so
// the attempt is scored against the same sources the article cites.
function quizReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const evidence = input.evidence ?? []
  const point = quote => {
    const row = evidence.find(item => item.excerpt.includes(quote))
    assert.ok(row, `quiz evidence carries ${quote}`)
    return { ref: row.ref, quote }
  }
  const dry = point('雨季站点只有一台设备')
  const wet = point('干燥站点使用多台设备')
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt: '雨季站点的响应时间是多少？', hint: '先找站点。', options: ['42 ms', '7 ms', '90 ms'], correct_option_indexes: [0], explanation: '雨季站点记录为 42 ms。', citations: [dry] },
    { kind: 'multiple_choice', prompt: '哪些描述来自原文？', hint: '分别查看两段。', options: ['结果只来自一台设备', '干燥站点使用多台设备', '结果来自五台设备'], correct_option_indexes: [0, 1], explanation: '两条都能在原文中找到。', citations: [dry, wet] },
    { kind: 'fill_blank', prompt: '请填写干燥站点的采样结论依据，含关键词。', hint: '查看第二段。', options: [], accepted_answers: ['多台设备', '多台设备日均值'], explanation: '干燥站点使用多台设备。', citations: [wet] },
  ] })
}

function correctAnswers(attempt) {
  return attempt.questions.map((question, index) => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: index === 2 ? '多台设备' : '42 ms' }
  })
}

async function newWorkspace() {
  const dir = await mkdtemp(path.join(tmpdir(), 'on-r4-16-'))
  let app = await startCore(dir)
  const provider = await mockProvider({ reply: body => body.model === 'r4-16-quiz' ? quizReply(body) : ANSWER })
  const request = app.core.request.bind(app.core)
  const report = await request('POST', '/api/providers', {
    name: 'r4-16-report', kind: 'openai', base_url: provider.base_url,
    chat_model: 'r4-16-report', is_default: true,
  })
  const quizProvider = await request('POST', '/api/providers', {
    name: 'r4-16-quiz', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-16-quiz',
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-T16 阅读深度本' })
  const sourceA = await request('POST', '/api/sources', { notebook_id: book.id, title: '雨季观测', kind: 'text', content: SOURCE_A })
  const sourceB = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥站点', kind: 'text', content: SOURCE_B })
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '两种采样策略', question: '干燥条件下哪种采样更可靠？',
    source_ids: [sourceA.id, sourceB.id], purpose: 'learning', depth: 'guided',
  })
  const articlePath = `/api/artifacts/${created.artifact.id}/revisions/${created.revision.id}/article`
  const view = await request('GET', articlePath)
  return {
    dir, provider, request, report, quizProvider, book, sourceA, sourceB,
    artifact: created.artifact, revision: created.revision, articlePath, view,
    stop: () => app.cleanup(),
  }
}

// The reader contract under test: a prose block is folded (collapsed but still
// on the page) at brief; a component follows the ArticleSpec levels exactly.
// The expectation is computed from the fetched spec, not from the planner.
function expectedVisibility(view, conceptId, depth) {
  const items = [
    ...view.article.blocks.filter(block => (block.claimIds ?? []).includes(conceptId)),
    ...view.components.filter(component => (component.claimIds ?? []).includes(conceptId)),
  ]
  const expanded = []
  const collapsed = []
  for (const item of items) {
    const shown = item.kind === 'prose' ? depth !== 'brief' : (item.levels ?? []).includes(depth)
    ;(shown ? expanded : collapsed).push(item.id)
  }
  return { expanded, collapsed }
}

// The same byte estimate the planner documents: UTF-8 bytes plus the framing
// allowance per visible item, in the module's one-byte-per-token unit.
function visibleBytes(view, depthByConcept, defaultDepth) {
  let total = 0
  for (const item of [...view.article.blocks, ...view.components]) {
    const override = (item.claimIds ?? []).map(claim => depthByConcept[claim]).find(Boolean)
    const depth = override ?? defaultDepth
    const shown = item.kind === 'prose' ? depth !== 'brief' : (item.levels ?? []).includes(depth)
    if (shown) total += Buffer.byteLength(item.fallback ?? '', 'utf8') + 8
  }
  return total
}

const planRow = (payload, conceptId) => payload.concepts.find(concept => concept.id === conceptId)

test('R4-T16: preview before apply, per-concept depth and a reversible direction', { timeout: 120_000 }, async t => {
  const workspace = await newWorkspace()
  const { dir, provider, request, quizProvider, book, sourceA, sourceB, artifact, revision, articlePath, view } = workspace
  let app = { cleanup: workspace.stop }
  t.after(async () => {
    await app.cleanup().catch(() => {})
    await provider.close().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  })

  const depthUrl = `/api/notebooks/${book.id}/reading-depth`
  const previewUrl = `/api/notebooks/${book.id}/context-preview`
  const memoryUrl = `/api/notebooks/${book.id}/memory`
  const context = { artifact_id: artifact.id, revision_id: revision.id }
  const calls = () => provider.calls.length

  // The article has real claim-bearing concepts; the objective below anchors
  // the knowledge model to one of them.
  assert.ok(view.article.claims.length >= 3, `expected claims, got ${view.article.claims.length}`)
  const knownClaim = view.article.claims.find(claim => claim.statement.includes('干燥站点'))
  assert.ok(knownClaim, 'the article exposes the concept the objective is about')
  const otherClaim = view.article.claims.find(claim => claim.id !== knownClaim.id)
  const specDigest = view.validation.spec_digest

  // Knowledge comes from the R4-T14 learning evidence: one correct, unassisted
  // attempt bound to the objective makes the concept independently explained.
  const objective = await request('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: '干燥站点' })
  const quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
    title: '复述检验', source_ids: [sourceA.id, sourceB.id], kinds, question_count: QUESTION_COUNT, provider_id: quizProvider.id,
  }, 'quiz', 1)
  const attempt = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
  const graded = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}/submit`, {
    base_version: attempt.version, answers: correctAnswers(attempt),
  })
  assert.equal(graded.status, 'submitted')
  const bound = await request('POST', `/api/notebooks/${book.id}/learning-objectives/${objective.id}/evidence`, { attempt_id: attempt.id })
  assert.ok(bound.evidence.some(row => row.kind === 'independent'), 'the correct attempt is independent evidence')
  // From here on every assertion is a reader action: the provider count must
  // never move.
  const baselineCalls = calls()

  // (1) Preview before apply: a choice is computed but nothing is stored.
  const preview = await request('POST', previewUrl, { ...context, choices: [{ concept_id: knownClaim.id, depth: 'brief' }] })
  assert.equal(preview.plan.applied, false)
  const previewRow = planRow(preview, knownClaim.id)
  assert.equal(previewRow.proposedDepth, 'brief')
  assert.equal(previewRow.currentDepth, 'core')
  assert.equal(previewRow.origin, 'explicit')
  assert.equal(previewRow.caveatFixed, true)
  assert.ok(previewRow.qualification.length > 0, 'the qualification is part of the preview')
  const expected = expectedVisibility(view, knownClaim.id, 'brief')
  assert.deepEqual([...previewRow.emphasis].sort(), expected.expanded.sort())
  assert.deepEqual([...previewRow.simplified].sort(), expected.collapsed.sort())
  assert.equal(preview.plan.estimate.delta, preview.plan.estimate.proposed - preview.plan.estimate.current)
  assert.equal(preview.plan.estimate.unit, 'utf8_bytes')
  assert.equal(
    preview.plan.estimate.proposed,
    visibleBytes(view, { [knownClaim.id]: 'brief' }, 'core'),
    'the preview estimate is the same byte estimate the reader can recompute from the spec',
  )
  const afterPreview = await request('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.equal(planRow(afterPreview, knownClaim.id).currentDepth, 'core', 'preview must not apply')

  // A request that tries to remove claims or limits is refused, not silently
  // degraded into a summary.
  await assert.rejects(request('POST', previewUrl, { ...context, hide_claims: true }), { status: 400 })
  await assert.rejects(
    request('POST', previewUrl, { ...context, choices: [{ concept_id: knownClaim.id, depth: 'hidden' }] }),
    { status: 400 },
  )
  await assert.rejects(
    request('POST', previewUrl, { ...context, choices: [{ concept_id: 'not-a-concept', depth: 'brief' }] }),
    { status: 400 },
  )

  // (2) With memory on, the plan derives "fold the known definition" but does
  // not apply it: the derived origin is visible and the claim keeps its limits.
  await request('PUT', memoryUrl, { enabled: true })
  const derived = await request('POST', previewUrl, context)
  const derivedRow = planRow(derived, knownClaim.id)
  assert.equal(derivedRow.knowledge.state, 'independent')
  assert.equal(derivedRow.knowledge.objectiveId, objective.id)
  assert.equal(derivedRow.proposedDepth, 'brief')
  assert.equal(derivedRow.origin, 'derived')
  assert.deepEqual(derivedRow.basis, [objective.id])
  assert.equal(derivedRow.caveatFixed, true)
  assert.ok(derivedRow.qualification.includes('不能外推') || derivedRow.qualification.length > 0)
  assert.equal(planRow(derived, otherClaim.id).proposedDepth, 'core')

  // (3) Per-concept independence and reversal over the same facts.
  const applied = await request('POST', depthUrl, {
    ...context,
    choices: [{ concept_id: knownClaim.id, depth: 'deep' }, { concept_id: otherClaim.id, depth: 'brief' }],
  })
  assert.equal(applied.plan.applied, true)
  const stored = await request('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.equal(planRow(stored, knownClaim.id).currentDepth, 'deep')
  assert.equal(planRow(stored, otherClaim.id).currentDepth, 'brief')
  assert.equal(planRow(stored, knownClaim.id).origin, 'user')
  assert.ok(stored.plan.stored.some(item => item.conceptId === knownClaim.id && item.depth === 'deep' && item.origin === 'user'))

  // Deep -> brief leaves the other concept's direction alone.
  const reversed = await request('POST', depthUrl, { ...context, choices: [{ concept_id: knownClaim.id, depth: 'brief' }] })
  assert.ok(reversed.plan.events.some(event => event.conceptId === knownClaim.id && event.from === 'deep' && event.to === 'brief'))
  const afterReverse = await request('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.equal(planRow(afterReverse, knownClaim.id).currentDepth, 'brief')
  assert.equal(planRow(afterReverse, otherClaim.id).currentDepth, 'brief', 'one concept never drags another')

  // The revision itself did not change: claims, qualifications, evidence and
  // the spec digest are identical to the original view.
  const deepView = await request('GET', `${articlePath}?level=deep`)
  const briefView = await request('GET', `${articlePath}?level=brief`)
  for (const candidate of [deepView, briefView]) {
    assert.equal(candidate.validation.spec_digest, specDigest)
    assert.deepEqual(candidate.article.claims, view.article.claims)
    assert.deepEqual(candidate.article.evidence, view.article.evidence)
    assert.ok(candidate.article.claims.some(claim => claim.qualification.includes('不能外推')), 'the limitation survives every depth')
  }

  // (4) Dwell and opened details are ignored with a reason and never touch the
  // knowledge or the stored direction.
  const dwell = await request('POST', previewUrl, { ...context, signals: { dwell_ms: 900_000, opened_detail: 4 } })
  assert.equal(dwell.plan.ignored.length, 2)
  for (const entry of dwell.plan.ignored) assert.ok(entry.reason.includes('不'), entry.reason)
  assert.deepEqual(
    dwell.concepts.map(concept => [concept.id, concept.knowledge]),
    preview.concepts.map(concept => [concept.id, concept.knowledge]),
    'behavioral signals must not change a knowledge level',
  )
  const afterDwell = await request('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.equal(planRow(afterDwell, knownClaim.id).currentDepth, 'brief')

  // (5) A self-reported memory entry is shown separately, used only while the
  // gate lets it through, and deleting it leaves no residue.
  const entry = await request('POST', `${memoryUrl}/entries`, {
    text: '我已经比较熟悉干燥站点的采样口径', kind: 'fact', provenance: 'user_entered',
    facet: 'reading', slot: knownClaim.id,
  })
  const withSelfReport = await request('POST', previewUrl, context)
  const selfRow = planRow(withSelfReport, knownClaim.id)
  assert.equal(selfRow.selfReport.state, 'self_reported_known')
  assert.deepEqual(selfRow.selfReport.basis, [entry.entry.id])
  assert.equal(selfRow.knowledge.state, 'independent', 'self-report never replaces objective evidence')
  assert.ok(withSelfReport.plan.memory.used.some(item => item.id === entry.entry.id))
  await request('DELETE', `${memoryUrl}/entries/${entry.entry.id}`)
  const afterDelete = await request('POST', previewUrl, context)
  assert.equal(planRow(afterDelete, knownClaim.id).selfReport.state, 'none')
  assert.ok(!afterDelete.plan.memory.used.some(item => item.id === entry.entry.id), 'a deleted entry cannot stay in the plan')

  // (6) Reset removes every stored direction and records replayable events.
  await request('DELETE', depthUrl)
  const cleared = await request('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.ok(cleared.concepts.every(concept => concept.currentDepth === 'core'), 'reset clears every applied direction')
  assert.deepEqual(cleared.plan.stored, [], 'reset leaves no stored direction')
  assert.ok(cleared.plan.events.some(event => event.action === 'reset'))
  const db = new DatabaseSync(path.join(dir, 'notebook.sqlite3'))
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(`reader.v1:${book.id}`)
    assert.ok(row, 'the depth document explains the reset instead of disappearing silently')
    const document = JSON.parse(row.value)
    assert.deepEqual(document.concepts, {}, 'no personalization residue after undo')
    assert.ok(document.events.some(event => event.action === 'reset'))
  } finally {
    db.close()
  }
  const clearedView = await request('GET', articlePath)
  assert.equal(clearedView.validation.spec_digest, specDigest)

  // (7) Memory off (persisted, reopened) stops the derived suggestion while a
  // manual choice still works; the knowledge rows stay readable.
  await request('PUT', memoryUrl, { enabled: false })
  await app.cleanup()
  app = await startCore(dir)
  const reopenedRequest = app.core.request.bind(app.core)
  const reopened = await reopenedRequest('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.equal(reopened.plan.memory.enabled, false)
  assert.deepEqual(reopened.plan.memory.used, [])
  const reopenedRow = planRow(reopened, knownClaim.id)
  assert.equal(reopenedRow.knowledge.state, 'independent', 'memory off does not rewrite the learning record')
  assert.equal(reopenedRow.proposedDepth, 'core')
  assert.equal(reopenedRow.origin, 'default')
  const manual = await reopenedRequest('POST', depthUrl, { ...context, choices: [{ concept_id: knownClaim.id, depth: 'deep' }] })
  assert.equal(manual.plan.applied, true)
  const manualStored = await reopenedRequest('GET', `${depthUrl}?artifact_id=${artifact.id}&revision_id=${revision.id}`)
  assert.equal(planRow(manualStored, knownClaim.id).origin, 'user')
  await reopenedRequest('DELETE', depthUrl)

  // (8) 200 switches report a token delta each; no switch is paid for with a
  // model call.
  const deltas = []
  const started = Date.now()
  for (let index = 0; index < 200; index++) {
    const depth = index % 2 === 0 ? 'deep' : 'brief'
    const switched = await reopenedRequest('POST', depthUrl, { ...context, choices: [{ concept_id: knownClaim.id, depth }] })
    assert.equal(switched.plan.estimate.delta, switched.plan.estimate.proposed - switched.plan.estimate.current)
    deltas.push(switched.plan.estimate.delta)
  }
  const elapsed = Date.now() - started
  assert.ok(deltas.some(delta => delta < 0) && deltas.some(delta => delta > 0), 'both directions report their delta')
  t.diagnostic(`200 concept switches: ${elapsed} ms; first deltas ${deltas.slice(0, 6).join(', ')}`)
  await reopenedRequest('DELETE', depthUrl)

  // (e) The whole reading-depth surface never sends anything to a provider.
  assert.equal(calls(), baselineCalls, 'no reader action may call a model')
})
