// phase-3 task-lessons: prerequisite relations between learning objectives plus
// the deterministic personalized study path and the continue-learning
// projection. Knowledge points are the existing versioned learning objectives.
// Edges are directional (dependent -> prerequisite) and live in the generic
// app_settings store keyed per notebook, never in a second lesson table.
// Self-edges, cycles, missing targets and cross-notebook edges are refused;
// add/remove/list are idempotent; deleting an objective removes its edges while
// rewriting one keeps them and never satisfies the old prerequisite evidence.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const overviewName = '响应时间导读'
// The documented opaque key namespace for the per-notebook relation document.
const relationKey = book => `learning.relations.v1:${book.id}`

const objectiveBase = book => `/api/notebooks/${book.id}/learning-objectives`
const relationsBase = book => `${objectiveBase(book)}/relations`
const pathBase = book => `/api/notebooks/${book.id}/learning-path`
const continueBase = book => `/api/notebooks/${book.id}/learning-continue`
const quizBase = book => `/api/notebooks/${book.id}/quizzes`

function quizReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  assert(dry && wet, 'the teacher receives both selected excerpts')
  const dryEvidence = { ref: dry.ref, quote: dryQuote }
  const wetEvidence = { ref: wet.ref, quote: wetQuote }
  return JSON.stringify({
    questions: [
      { kind: 'single_choice', prompt: '干燥条件下的读数是多少？', hint: '先辨认实验条件。',
        options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0],
        explanation: '干燥条件对应记录 A。', citations: [dryEvidence] },
      { kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两个记录的条件。',
        options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'], correct_option_indexes: [0, 1],
        explanation: '两组记录分别说明了干燥与湿润。', citations: [dryEvidence, wetEvidence] },
      { kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B。',
        options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组。',
        citations: [wetEvidence] },
    ],
  })
}

function overviewReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  return JSON.stringify({
    chapters: [
      { title: '干燥记录', body: '干燥条件下的中位响应时间记录在 A 组。', question: '干燥与湿润的读数差多少？',
        citations: [{ ref: dry.ref, quote: dryQuote }], recommended: [] },
      { title: '湿润记录', body: '湿润条件下的中位响应时间记录在 B 组。', question: '哪一组的响应更慢？',
        citations: [{ ref: wet.ref, quote: wetQuote }], recommended: ['quiz'] },
    ],
  })
}

async function setup(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: body => {
    const instruction = body.messages[0].content
    if (instruction.startsWith('Learning overview generation.')) return overviewReply(body)
    assert(instruction.startsWith('Quiz generation.'), 'unexpected provider request: ' + instruction.slice(0, 40))
    return quizReply(body)
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: '先修关系测试', kind: 'openai', base_url: provider.base_url,
    chat_model: 'relations-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '先修关系本' })
  const other = await request('POST', '/api/notebooks', { name: '外部笔记本' })
  const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
  const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
  const quiz = await publishedStudioJob(request, quizBase(book), {
    title: '响应时间测验', source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: model.id,
  }, 'quiz', 1)
  const create = title => request('POST', objectiveBase(book), { title })
  const edge = (dependent, prerequisite) => request('POST', relationsBase(book), {
    dependent_id: dependent.id, prerequisite_id: prerequisite.id,
  })
  const removeEdge = (dependent, prerequisite) => request('DELETE', `${relationsBase(book)}/${dependent.id}/${prerequisite.id}`)
  const pathOf = () => request('GET', pathBase(book))
  const relationsOf = () => request('GET', relationsBase(book))
  return { app, request, provider, model, book, other, dry, wet, quiz, create, edge, removeEdge, pathOf, relationsOf }
}

function answers(attempt, correct) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') {
      return { question_id: question.id, selected_ids: [correct ? question.options[0].id : question.options.at(-1).id] }
    }
    if (question.kind === 'multiple_choice') {
      return { question_id: question.id, selected_ids: correct ? [question.options[0].id, question.options[1].id] : [question.options.at(-1).id] }
    }
    return { question_id: question.id, text: correct ? '120 ms' : '错误的回答' }
  })
}

async function bindAttempt(request, book, quiz, objectiveId, correct) {
  const attempt = await request('POST', `${quizBase(book)}/${quiz.id}/attempts`, {})
  const graded = await request('POST', `${quizBase(book)}/${quiz.id}/attempts/${attempt.id}/submit`,
    { base_version: attempt.version, answers: answers(attempt, correct) })
  assert.equal(graded.status, 'submitted')
  if (objectiveId) {
    const bound = await request('POST', `${objectiveBase(book)}/${objectiveId}/evidence`, { attempt_id: attempt.id })
    assert.equal(bound.created, 3)
  }
  return attempt
}

test('prerequisite edges reject self, cycles, missing and cross-notebook targets; add and remove are idempotent', async t => {
  const { request, book, other, create, edge, removeEdge, relationsOf } = await setup(t)
  const a = await create('目标 A')
  const b = await create('目标 B')
  const c = await create('目标 C')
  const foreign = await request('POST', objectiveBase(other), { title: '外部目标标题' })

  const empty = await relationsOf()
  assert.equal(empty.policy_version, 1)
  assert.deepEqual(empty.edges, [])
  assert.deepEqual(empty.nodes.map(node => node.id).sort(), [a.id, b.id, c.id].sort(), 'only this notebook is listed')
  assert.ok(!empty.nodes.some(node => node.id === foreign.id), 'a foreign objective is never a node')

  const added = await edge(b, a)
  assert.equal(added.created, 1)
  assert.equal(added.edge.dependent_id, b.id)
  assert.equal(added.edge.prerequisite_id, a.id)
  assert.equal(added.edges.length, 1)

  const repeated = await edge(b, a)
  assert.equal(repeated.created, 0, 'adding the same edge twice stores it once')
  assert.equal(repeated.idempotent, true)
  assert.equal(repeated.edges.length, 1)

  const self = await edge(a, a).then(() => null, error => error)
  assert.equal(self.status, 400)
  assert.match(String(self.message), /自己/, 'a self edge is refused with its stated reason')

  const missingId = '00000000-0000-4000-8000-000000000000'
  const missing = await request('POST', relationsBase(book), { dependent_id: b.id, prerequisite_id: missingId })
    .then(() => null, error => error)
  assert.equal(missing.status, 404, 'a dangling target is refused')

  const cross = await edge(b, foreign).then(() => null, error => error)
  assert.equal(cross.status, 404, 'a cross-notebook edge is refused')
  assert.ok(!String(cross.message).includes('外部目标标题'), 'the refusal never leaks the foreign title')

  await edge(a, c)
  const cycle = await edge(c, b).then(() => null, error => error)
  assert.equal(cycle.status, 400)
  assert.match(String(cycle.message), /循环/, 'the cycle refusal states the rule')
  const afterCycle = await relationsOf()
  assert.equal(afterCycle.edges.length, 2, 'the refused edge is not stored')

  const removed = await removeEdge(b, a)
  assert.equal(removed.removed, 1)
  const removedAgain = await removeEdge(b, a)
  assert.equal(removedAgain.removed, 0, 'removing twice is idempotent')
  assert.equal(removedAgain.idempotent, true)
  assert.equal((await relationsOf()).edges.length, 1)
  console.log('PASS add/list/remove, idempotent repeat, and self/cycle/missing/cross-notebook refusals')
})

test('deleting an objective removes its edges while rewriting it keeps them and does not satisfy old prerequisites', async t => {
  const { request, book, other, create, edge, relationsOf, pathOf, quiz } = await setup(t)
  const a = await create('先修目标')
  const b = await create('后续目标')
  const c = await create('第三目标')
  const foreign = await request('POST', objectiveBase(other), { title: '外部目标标题' })
  await edge(b, a)
  await edge(c, b)
  const beforeView = await relationsOf()
  assert.deepEqual(beforeView.edges.map(row => [row.dependent_id, row.prerequisite_id]).sort(),
    [[b.id, a.id], [c.id, b.id]].sort())

  // Evidence bound to the current revision is real until the objective is
  // rewritten. Rewriting keeps the edge but makes the old evidence stale, so
  // the prerequisite objective is not silently marked satisfied.
  const bound = await bindAttempt(request, book, quiz, a.id, true)
  assert.equal((await request('GET', `${objectiveBase(book)}/${a.id}`)).revision, 1)
  const patched = await request('PATCH', `${objectiveBase(book)}/${a.id}`, { base_revision: 1, title: '先修目标（二版）' })
  assert.equal(patched.revision, 2)
  const afterRewrite = await relationsOf()
  assert.deepEqual(afterRewrite.edges, beforeView.edges, 'rewriting an objective keeps its edges (keyed by id)')
  const detail = await request('GET', `${objectiveBase(book)}/${a.id}`)
  assert.ok(detail.evidence.every(row => row.objective_revision === 1 && row.stale === true))
  const afterPath = await pathOf()
  const stepA = afterPath.steps.find(step => step.objective_id === a.id)
  const stepB = afterPath.steps.find(step => step.objective_id === b.id)
  assert.equal(stepA.state, 'not_assessed', 'stale evidence never satisfies the rewritten prerequisite')
  assert.deepEqual(stepB.prerequisite_ids, [a.id], 'the dependency itself survives the rewrite')
  assert.ok(afterPath.steps.findIndex(step => step.objective_id === a.id)
    < afterPath.steps.findIndex(step => step.objective_id === b.id))
  assert.ok(bound.id)

  const crossDelete = await request('DELETE', `/api/notebooks/${book.id}/learning-objectives/${foreign.id}`)
    .then(() => null, error => error)
  assert.equal(crossDelete.status, 404, 'a foreign objective cannot be deleted here')

  const deleted = await request('DELETE', `${objectiveBase(book)}/${b.id}`)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.removed_edges, 2, 'both edges that touch the deleted objective are removed')
  assert.deepEqual((await relationsOf()).edges, [])
  assert.deepEqual((await pathOf()).steps.map(step => step.objective_id).sort(), [a.id, c.id].sort())
  const dangling = await request('POST', relationsBase(book), { dependent_id: c.id, prerequisite_id: b.id })
    .then(() => null, error => error)
  assert.equal(dangling.status, 404, 'the deleted objective is no longer a valid target')
  const again = await request('DELETE', `${objectiveBase(book)}/${b.id}`).then(() => null, error => error)
  assert.equal(again.status, 404)
  console.log('PASS deleting an objective removes its edges, rewriting keeps them without satisfying stale evidence')
})

test('the study path is deterministic, orders prerequisites before dependents and weak points first', async t => {
  const { request, book, create, edge, removeEdge, pathOf, quiz } = await setup(t)
  const one = await create('目标一')
  const two = await create('目标二')
  const three = await create('目标三')
  const ids = [one.id, two.id, three.id]

  const initial = await pathOf()
  assert.deepEqual(initial.steps.map(step => step.objective_id), [...ids].sort(), 'unassessed ties break by id')
  assert.deepEqual(initial.steps.map(step => step.index), [0, 1, 2])
  assert.ok(initial.steps[0].reasons.includes('next'), 'exactly the first step is the next one')
  assert.equal(initial.steps.filter(step => step.reasons.includes('next')).length, 1)
  assert.ok(initial.steps.every(step => step.reasons.includes('weak_point')), 'every not-assessed objective is a weak point')
  assert.ok(initial.steps.every(step => step.reason.length > 0))
  assert.deepEqual((await pathOf()).steps, initial.steps, 'the same rows produce the same order')

  // Changing one objective's evidence moves it to the front: a wrong answer is
  // the weakest point and is studied before the untouched objectives.
  await bindAttempt(request, book, quiz, three.id, false)
  const afterEvidence = await pathOf()
  assert.equal(afterEvidence.steps[0].objective_id, three.id)
  assert.equal(afterEvidence.steps[0].state, 'needs_practice')
  assert.ok(afterEvidence.steps[0].reasons.includes('weak_point'))

  await edge(two, one)
  const withEdge = await pathOf()
  const position = id => withEdge.steps.findIndex(step => step.objective_id === id)
  assert.ok(position(one.id) < position(two.id), 'a prerequisite is always ordered before its dependent')
  const stepOne = withEdge.steps.find(step => step.objective_id === one.id)
  assert.ok(stepOne.reasons.includes('prerequisite'))
  assert.deepEqual(stepOne.dependent_ids, [two.id])
  const stepTwo = withEdge.steps.find(step => step.objective_id === two.id)
  assert.deepEqual(stepTwo.prerequisite_ids, [one.id])
  assert.ok(!stepTwo.reasons.includes('prerequisite'), 'a leaf is not a prerequisite of anything')

  // Removing the prerequisite recomputes the order from mastery alone: the
  // wrong-answer objective is first again even though it is listed later by id.
  const x = await create('先修 X')
  const y = await create('后续 Y')
  await bindAttempt(request, book, quiz, y.id, false)
  const beforeLink = (await pathOf()).steps.map(step => step.objective_id)
  assert.ok(beforeLink.indexOf(y.id) < beforeLink.indexOf(x.id))
  await edge(y, x)
  const linked = (await pathOf()).steps.map(step => step.objective_id)
  assert.ok(linked.indexOf(x.id) < linked.indexOf(y.id))
  const removed = await removeEdge(y, x)
  assert.equal(removed.removed, 1)
  const afterRemoval = (await pathOf()).steps.map(step => step.objective_id)
  assert.ok(afterRemoval.indexOf(y.id) < afterRemoval.indexOf(x.id), 'the weak point returns first once the prerequisite is removed')
  console.log('PASS path: deterministic id tie-break, weak points first, prerequisites before dependents, removal recomputes')
})

test('a stored cycle is refused before any ordering and the graph stays readable', async t => {
  const { app, request, book, create, edge, pathOf, relationsOf } = await setup(t)
  const a = await create('循环目标 A')
  const b = await create('循环目标 B')
  await edge(b, a)
  // Simulate a document written by an older build or edited out of band: the
  // read path must refuse to order it instead of producing a half-path.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
      relationKey(book),
      JSON.stringify({ edges: [
        { dependent_id: b.id, prerequisite_id: a.id, created_at: '2026-12-14T00:00:00.000Z' },
        { dependent_id: a.id, prerequisite_id: b.id, created_at: '2026-12-14T00:00:00.000Z' },
      ] }),
    )
  } finally { db.close() }
  const refused = await pathOf().then(() => null, error => error)
  assert.equal(refused.status, 400)
  assert.match(String(refused.message), /循环/, 'the ordering refusal states the cycle rule')
  const view = await relationsOf()
  assert.equal(view.edges.length, 2, 'the stored edge document stays readable for inspection')
  const repaired = await request('DELETE', `${relationsBase(book)}/${a.id}/${b.id}`)
  assert.equal(repaired.removed, 1)
  const ordered = await pathOf()
  assert.deepEqual(ordered.steps.map(step => step.objective_id), [a.id, b.id])
  console.log('PASS a stored cycle is refused before ordering, stays readable, and can be repaired')
})

test('continue learning reports the latest submitted attempt and links the exact quiz, restart-safe', async t => {
  const { app, request, book, create, pathOf, quiz } = await setup(t)

  const empty = await request('GET', continueBase(book))
  assert.equal(empty.policy_version, 1)
  assert.equal(empty.empty, true, 'no activity is an explicit empty state')
  assert.equal(empty.position, null)
  assert.equal(empty.next, null)

  // An objective with no evidence is a suggested start, not a recorded position.
  const objective = await create('继续作答目标')
  const suggested = await request('GET', continueBase(book))
  assert.equal(suggested.empty, false)
  assert.equal(suggested.position, null)
  assert.equal(suggested.next.action, 'independent_check')

  const attempt = await bindAttempt(request, book, quiz, objective.id, true)
  const continued = await request('GET', continueBase(book))
  assert.equal(continued.empty, false)
  assert.equal(continued.position.kind, 'attempt')
  assert.equal(continued.position.attempt_id, attempt.id)
  assert.equal(continued.position.quiz_id, quiz.id)
  assert.equal(continued.position.quiz_title, '响应时间测验')
  assert.equal(continued.position.correct, 3)
  assert.ok(continued.position.at_ms > 0)
  assert.ok(continued.position.label.includes('响应时间测验'))
  assert.equal(continued.next.action, 'independent_check')
  assert.equal(continued.next.quiz_id, quiz.id, 'the next step links the exact quiz the evidence came from')
  assert.equal((await pathOf()).steps.length, 1)

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const read = resumed.core.request.bind(resumed.core)
    const replayed = await read('GET', continueBase(book))
    assert.deepEqual(replayed.position, continued.position, 'the last position survives a restart')
    assert.deepEqual(replayed.next, continued.next)
    assert.equal(replayed.empty, false)
  } finally { await resumed.cleanup() }
  console.log('PASS continue learning: empty state, attempt position, exact quiz link, restart-safe')
})

test('continue learning falls back to the exact unread chapter of the most recent overview', async t => {
  const { app, request, book, dry, wet, model } = await setup(t)
  const overview = await publishedStudioJob(request, `/api/notebooks/${book.id}/learning-overviews`, {
    title: overviewName, focus: '对照干燥与湿润条件', source_ids: [dry.id, wet.id], provider_id: model.id, chapter_count: 2,
  }, 'learning_overview')
  const [first, second] = overview.chapters
  const visited = await request('PATCH', `/api/notebooks/${book.id}/learning-overviews/${overview.id}/progress`, {
    base_version: overview.progress.version, chapter_id: first.id, action: 'complete', completed: true,
  })
  assert.equal(visited.progress.completed_chapter_ids[0], first.id)

  const continued = await request('GET', continueBase(book))
  assert.equal(continued.empty, false)
  assert.equal(continued.position.kind, 'chapter')
  assert.equal(continued.position.overview_id, overview.id)
  assert.equal(continued.position.chapter_id, first.id)
  assert.equal(continued.position.chapter_title, '干燥记录')
  assert.equal(continued.next.action, 'continue_reading')
  assert.equal(continued.next.overview_id, overview.id)
  assert.equal(continued.next.chapter_id, second.id, 'the next chapter is named exactly')
  assert.ok(continued.next.label.includes('湿润记录'))

  // A graded card is also a study position; the more recent row wins.
  const deck = await request('POST', `/api/notebooks/${book.id}/learning-decks`, {
    title: '响应时间卡片',
    cards: ['条件', '数值', '单位'].map(prompt => ({ prompt, answer: '80 ms', citation: dryQuote, source_id: dry.id })),
  })
  const graded = await request('POST', `/api/learning-cards/${deck.cards[0].id}/review-events`, {
    grade: 'again', request_id: 'relations-card-1',
  })
  assert.equal(graded.idempotent, false)
  const afterCard = await request('GET', continueBase(book))
  assert.equal(afterCard.position.kind, 'card', 'the later card grade is the most recent position')
  assert.equal(afterCard.position.deck_id, deck.id)
  assert.equal(afterCard.position.grade, 'again')
  assert.equal(afterCard.next.action, 'continue_reading', 'with no objectives the path is empty, so reading is next')

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const read = resumed.core.request.bind(resumed.core)
    const replayed = await read('GET', continueBase(book))
    assert.equal(replayed.position.kind, 'card')
    assert.equal(replayed.position.deck_id, deck.id)
    assert.equal(replayed.next.chapter_id, second.id)
  } finally { await resumed.cleanup() }
  console.log('PASS continue learning: chapter position and exact next chapter, card grade, restart-safe')
})

test('deleting a notebook removes its own relation document and leaves the sibling graph byte-identical', async t => {
  const { app, request, book, other, create, relationsOf } = await setup(t)
  const a = await create('删除目标 A')
  const b = await create('删除目标 B')
  await request('POST', relationsBase(book), { dependent_id: b.id, prerequisite_id: a.id })
  const foreign = await request('POST', objectiveBase(other), { title: '外部目标一' })
  const foreignTwo = await request('POST', objectiveBase(other), { title: '外部目标二' })
  await request('POST', relationsBase(other), { dependent_id: foreignTwo.id, prerequisite_id: foreign.id })

  // A document whose notebook is already gone cannot be proven owned by any
  // live notebook: the preview lists it and the deletion leaves it alone.
  const missing = '00000000-0000-4000-8000-000000000000'
  const orphanKey = `learning.relations.v1:${missing}`
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?)')
      .run(orphanKey, JSON.stringify({ edges: [] }))
    const rows = () => db.prepare('SELECT key,value FROM app_settings ORDER BY key').all()
    const before = rows()
    const preview = await request('GET', `/api/notebooks/${book.id}/delete-preview?include=learning`)
    assert.equal(preview.learning_cleanup.relations_edges, 1, 'the edge is attributed to the notebook being deleted')
    assert.equal(preview.learning_cleanup.quizzes, 1)
    assert.equal(preview.learning_cleanup.attempts, 0)
    assert.equal(preview.learning_cleanup.orphan_candidates.notebook_documents, 1,
      'the pre-existing orphan document is listed separately')

    const deleted = await request('DELETE', `/api/notebooks/${book.id}`)
    assert.equal(deleted.cleanup.relations_documents, 1)
    await assert.rejects(request('GET', relationsBase(book)), error => error.status === 404)
    const after = rows()
    assert.equal(after.filter(row => row.key === relationKey(book)).length, 0,
      'the deleted notebook has no relation document left')
    assert.deepEqual(after.filter(row => row.key === orphanKey), before.filter(row => row.key === orphanKey),
      'an unprovable orphan document is never deleted')
    const siblingBefore = before.filter(row => row.key.includes(other.id))
    const siblingAfter = after.filter(row => row.key.includes(other.id))
    assert.deepEqual(siblingAfter, siblingBefore, 'the sibling relation document is byte-identical')
    const siblingView = await request('GET', relationsBase(other))
    assert.equal(siblingView.edges.length, 1)
    assert.equal(siblingView.edges[0].dependent_id, foreignTwo.id)
  } finally { db.close() }
  const leftover = await request('GET', `/api/notebooks/${other.id}/delete-preview?include=learning`)
  assert.equal(leftover.learning_cleanup.orphan_candidates.notebook_documents, 1,
    'the orphan inventory still reports the unprovable document after an unrelated deletion')
})
