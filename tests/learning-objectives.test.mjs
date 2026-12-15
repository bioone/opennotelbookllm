// R3-T18: versioned learning objectives on top of quizzes. Evidence is derived
// server-side from the attempt, its quiz revision, the question and the help
// state; an old attempt without help records stays unknown, a hinted correct
// answer stays assisted, rebinding is idempotent, and editing the objective or
// regenerating the quiz only marks the basis stale.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const iso = ms => new Date(ms).toISOString()

const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'

const quizBase = book => `/api/notebooks/${book.id}/quizzes`
const objectiveBase = book => `/api/notebooks/${book.id}/learning-objectives`
const queueBase = book => `/api/notebooks/${book.id}/review-queue`
const objectivePath = (book, objective) => `${objectiveBase(book)}/${objective.id}`
const quizPath = (book, quiz) => `${quizBase(book)}/${quiz.id}`
const attemptPath = (book, quiz, attempt) => `${quizPath(book, quiz)}/attempts/${attempt.id}`

function quizReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  assert(dry && wet, 'the teacher receives both selected excerpts')
  const dryEvidence = { ref: dry.ref, quote: dryQuote }
  const wetEvidence = { ref: wet.ref, quote: wetQuote }
  return JSON.stringify({
    questions: [
      {
        kind: 'single_choice', prompt: '干燥条件下的读数是多少？', hint: '先辨认实验条件。',
        options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0],
        explanation: '干燥条件对应记录 A。', citations: [dryEvidence],
      },
      {
        kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两个记录的条件。',
        options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'], correct_option_indexes: [0, 1],
        explanation: '两组记录分别说明了干燥与湿润。', citations: [dryEvidence, wetEvidence],
      },
      {
        kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B。',
        options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组。',
        citations: [wetEvidence],
      },
    ],
  })
}

async function setup(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: quizReply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Objective fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'objective-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '学习目标本' })
  const other = await request('POST', '/api/notebooks', { name: '外部笔记本' })
  const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
  const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
  await request('POST', '/api/sources', { notebook_id: other.id, title: '外部资料', kind: 'text', content: '外部资料内容。' })
  const body = { title: '响应时间测验', source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: connection.id }
  const quiz = await publishedStudioJob(request, quizBase(book), body, 'quiz', 1)
  return { app, request, book, other, body, quiz, dry, wet }
}

function correctAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
}

async function submittedAttempt(request, book, quiz) {
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const answers = correctAnswers(attempt)
  const graded = await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers })
  assert.equal(graded.status, 'submitted')
  assert.equal(graded.correct, 3)
  return attempt
}

// One wrong single-choice answer, everything else correct: the submission has
// both kinds of outcome under one submission timestamp.
async function mixedAttempt(request, book, quiz) {
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const answers = attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[1].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
  const graded = await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers })
  assert.equal(graded.status, 'submitted')
  assert.equal(graded.correct, 2)
  return attempt
}

const singleQuestion = attempt => attempt.questions.find(question => question.kind === 'single_choice')

test('R3-T18: independent evidence binds once, survives restart and leaks no answer keys', { timeout: 35_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '掌握响应时间条件', description: '能区分干燥与湿润。' })
  assert.equal(objective.revision, 1)
  const attempt = await submittedAttempt(request, book, quiz)

  // Bind one question first, then the whole attempt: the first binding is reused.
  const single = attempt.questions.find(question => question.kind === 'single_choice')
  const first = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id, question_ids: [single.id] })
  assert.equal(first.created, 1)
  assert.deepEqual(first.evidence.map(item => item.kind), ['independent'])
  const all = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id })
  assert.equal(all.created, 2, 'only the remaining questions are new')
  assert.equal(all.evidence.length, 3)
  assert.ok(all.evidence.every(item => item.kind === 'independent'))
  assert.ok(all.evidence.every(item => item.quiz_revision === quiz.revision && item.objective_revision === 1 && item.stale === false))
  const again = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id })
  assert.equal(again.created, 0, 'rebinding one submission never doubles the evidence')
  assert.equal(again.evidence.length, 3)

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const reopened = resumed.core.request.bind(resumed.core)
    const detail = await reopened('GET', objectivePath(book, objective))
    assert.equal(detail.evidence.length, 3)
    assert.ok(detail.evidence.every(item => item.kind === 'independent'))
    const text = JSON.stringify(detail)
    for (const key of ['correct_option_ids', 'accepted_answers', 'explanation', 'citations']) {
      assert.ok(!text.includes(key), `objective detail leaked ${key}`)
    }
  } finally {
    await resumed.cleanup()
  }
})

test('R3-T18: a hinted correct answer is assisted, an attempt without help records is unknown', { timeout: 35_000 }, async t => {
  const { request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '提示与独立' })
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const single = attempt.questions.find(question => question.kind === 'single_choice')
  const multi = attempt.questions.find(question => question.kind === 'multiple_choice')
  const hint = await request('POST', `${attemptPath(book, quiz, attempt)}/help`, { question_id: single.id, kind: 'hint' })
  assert.equal(hint.recorded, true)
  assert.equal((await request('POST', `${attemptPath(book, quiz, attempt)}/help`, { question_id: single.id, kind: 'hint' })).recorded, false)
  await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers: correctAnswers(attempt) })
  const bound = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id })
  const byQuestion = Object.fromEntries(bound.evidence.map(item => [item.question_id, item]))
  assert.equal(byQuestion[single.id].kind, 'assisted')
  assert.equal(byQuestion[single.id].help_seen, true)
  assert.equal(byQuestion[multi.id].kind, 'independent', 'the untouched question stays independent')

})

test('R3-T18: a draft is refused, another notebook is refused without leaking, and an old attempt is unknown', { timeout: 35_000 }, async t => {
  const { app, request, book, other, quiz } = await setup(t)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const objective = await request('POST', objectiveBase(book), { title: '旧作答核对' })
  const draft = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  await assert.rejects(
    request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: draft.id }),
    /已提交/,
  )
  await request('POST', `${attemptPath(book, quiz, draft)}/submit`, { base_version: draft.version, answers: correctAnswers(draft) })
  // Simulate an attempt stored before help tracking existed.
  db.prepare('UPDATE quiz_attempts SET help_tracked=0 WHERE id=?').run(draft.id)
  const bound = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: draft.id })
  assert.ok(bound.evidence.every(item => item.kind === 'unknown'))

  const foreign = await request('POST', objectiveBase(other), { title: '外部目标标题' })
  const error = await request('POST', `${objectivePath(other, foreign)}/evidence`, { attempt_id: draft.id }).then(() => null, caught => caught)
  assert.ok(error)
  assert.ok(!String(error.message).includes('外部目标标题'))
  await assert.rejects(request('GET', `${objectiveBase(book)}/${foreign.id}`), caught => caught.status === 404)
  db.close()
})

test('R3-T18: editing the objective or regenerating the quiz keeps old evidence and marks it stale', { timeout: 35_000 }, async t => {
  const { request, book, body, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '可修订目标' })
  const attempt = await submittedAttempt(request, book, quiz)
  await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id })

  const edited = await request('PATCH', objectivePath(book, objective), { base_revision: 1, title: '可修订目标（二版）' })
  assert.equal(edited.revision, 2)
  const afterEdit = await request('GET', objectivePath(book, objective))
  assert.ok(afterEdit.evidence.every(item => item.objective_revision === 1 && item.stale === true))
  assert.equal(afterEdit.revisions.length, 2)
  await assert.rejects(request('PATCH', objectivePath(book, objective), { base_revision: 1, title: '过期编辑' }), caught => caught.status === 409)

  const { title, ...parameters } = body
  const regenerated = await request('POST', `${quizPath(book, quiz)}/regenerate`, { ...parameters, focus: '湿润条件复核', base_revision: quiz.revision })
  assert.equal(regenerated.revision, 2)
  const afterRegenerate = await request('GET', objectivePath(book, objective))
  assert.ok(afterRegenerate.evidence.every(item => item.quiz_revision === 1 && item.stale === true))
  const old = await request('GET', attemptPath(book, quiz, attempt))
  assert.equal(old.status, 'submitted')
  assert.equal(old.revision, 1)
  assert.equal(old.correct, 3)
})

test('R3-T19: the decision follows the attempt submission time, so binding order and a later binding agree', { timeout: 40_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const base = `/api/notebooks/${book.id}`
  const forward = await request('POST', objectiveBase(book), { title: '顺序绑定' })
  const reverse = await request('POST', objectiveBase(book), { title: '逆序绑定' })
  const earlier = await submittedAttempt(request, book, quiz)
  await wait(80)
  const later = await mixedAttempt(request, book, quiz)
  const bind = (objective, attempt) => request('POST', `${objectivePath(book, objective)}/evidence`,
    { attempt_id: attempt.id, question_ids: [singleQuestion(attempt).id] })
  // The same two attempts, bound in opposite orders: the wrong answer is the
  // first binding of one goal and the last binding of the other.
  await bind(forward, earlier)
  await bind(reverse, later)
  await wait(80)
  await bind(forward, later)
  await bind(reverse, earlier)

  const readQueue = () => request('GET', queueBase(book))
  const items = (await readQueue()).items
  const rowOf = objective => items.find(item => item.objective_id === objective.id)
  const forwardRow = rowOf(forward)
  const reverseRow = rowOf(reverse)
  assert.equal(forwardRow.state, 'needs_practice')
  assert.equal(reverseRow.state, 'needs_practice', 'the reverse binding must reach the later wrong submission')
  assert.equal(reverseRow.next_action, 'review_source')
  for (const row of [forwardRow, reverseRow]) {
    assert.equal(row.basis_attempt_id, later.id)
    assert.equal(row.basis_kind, 'incorrect')
    assert.equal(row.evidence_count, 2)
  }
  const comparable = row => ({ state: row.state, next_action: row.next_action, due_at: row.due_at,
    reason: row.reason, basis_attempt_id: row.basis_attempt_id, basis_kind: row.basis_kind, evidence_count: row.evidence_count })
  assert.deepEqual(comparable(forwardRow), comparable(reverseRow), 'the same history must produce the same advice')
  assert.deepEqual((await readQueue()).items, items, 'replay is byte-identical')

  // The binding time stays audit information: moving it one day forward never
  // changes the latest submission, the state or the advice.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 5_000 })
  try {
    db.prepare('UPDATE objective_evidence SET created_at=?1 WHERE objective_id=?2').run(iso(Date.now() + 86_400_000), reverse.id)
  } finally {
    db.close()
  }
  const laterBinding = (await readQueue()).items
  assert.deepEqual(laterBinding, items, 'a binding one day later keeps the same latest attempt and advice')
})

test('R3-T19: removing, relinking and re-versioning a cited source change current credit but keep history', { timeout: 40_000 }, async t => {
  const { app, request, book, quiz, dry, wet } = await setup(t)
  const base = `/api/notebooks/${book.id}`
  const objective = await request('POST', objectiveBase(book), { title: '原文依据有效性' })
  const attempt = await submittedAttempt(request, book, quiz)
  const bound = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id })
  assert.equal(bound.created, 3)
  const single = attempt.questions.find(question => question.kind === 'single_choice')
  const multi = attempt.questions.find(question => question.kind === 'multiple_choice')
  const fill = attempt.questions.find(question => question.kind === 'fill_blank')
  const detail = () => request('GET', objectivePath(book, objective))
  const queueItem = async () => (await request('GET', queueBase(book))).items.find(item => item.objective_id === objective.id)
  const staleByQuestion = async () => Object.fromEntries((await detail()).evidence.map(row => [row.question_id, row.stale]))

  assert.deepEqual(await staleByQuestion(), { [single.id]: false, [multi.id]: false, [fill.id]: false })
  const firstDetail = await detail()
  assert.ok(firstDetail.evidence.every(row => typeof row.submitted_at === 'string' && row.submitted_at.length > 0),
    'every current row carries the attempt submission time')
  assert.equal((await queueItem()).evidence_count, 3)

  // Removing the only source the first two questions cite takes exactly those
  // rows out of the current assessment; the historical rows stay listed.
  await request('DELETE', `/api/notebooks/${book.id}/sources/${dry.id}`)
  assert.deepEqual(await staleByQuestion(), { [single.id]: true, [multi.id]: true, [fill.id]: false })
  const afterDry = await queueItem()
  assert.equal(afterDry.evidence_count, 1, 'only the question whose source is still linked counts')
  assert.equal((await detail()).evidence.length, 3, 'removed basis never deletes history')

  // With no current basis left the queue asks the reader to check the original
  // text instead of pretending the goal is simply unassessed.
  await request('DELETE', `/api/notebooks/${book.id}/sources/${wet.id}`)
  assert.deepEqual(await staleByQuestion(), { [single.id]: true, [multi.id]: true, [fill.id]: true })
  const withoutBasis = await queueItem()
  assert.equal(withoutBasis.evidence_count, 0)
  assert.equal(withoutBasis.state, 'not_assessed')
  assert.equal(withoutBasis.next_action, 'review_source')
  assert.match(withoutBasis.reason, /原文/)
  assert.equal(withoutBasis.basis_stale, true)
  assert.ok(withoutBasis.basis_evidence_id, 'the suggestion names the row whose original must be checked')

  // Every view reads the same rule: the progress projection, the path and the
  // journal all point back to the original text instead of asking for a fresh
  // independent check.
  const progress = (await request('GET', `${base}/learning-progress`)).items.find(item => item.objective_id === objective.id)
  assert.equal(progress.next_step.action, 'review_source')
  assert.equal(progress.weak_points[0].kind, 'source_check')
  // Every remaining row is stale history, so the weak point may name any source
  // whose original must be checked; it must be one of the cited ones.
  assert.ok([dry.id, wet.id].includes(progress.weak_points[0].source_id),
    'the source check names a cited original')
  const pathStep = (await request('GET', `${base}/learning-path`)).steps.find(step => step.objective_id === objective.id)
  assert.equal(pathStep.next_step.action, 'review_source')
  assert.match(pathStep.reason, /核对原文/)
  const day = new Date().toISOString().slice(0, 10)
  const journal = await request('GET', `${base}/learning-journal/${day}/0`)
  assert.match(journal.generated_body, /下次起点：回原文复习/)

  // Relinking both sources restores the exact same rows as current evidence.
  await request('POST', `/api/notebooks/${book.id}/sources/${dry.id}`, {})
  assert.deepEqual(await staleByQuestion(), { [single.id]: false, [multi.id]: true, [fill.id]: true })
  assert.equal((await queueItem()).evidence_count, 1)
  await request('POST', `/api/notebooks/${book.id}/sources/${wet.id}`, {})
  assert.deepEqual(await staleByQuestion(), { [single.id]: false, [multi.id]: false, [fill.id]: false })
  const relinked = await queueItem()
  assert.equal(relinked.evidence_count, 3)
  assert.equal(relinked.state, 'developing')
  assert.equal(relinked.next_action, 'independent_check')

  // A new parse of a cited source (what a web refresh writes) invalidates the
  // rows quoted from the old parse even though the link itself is intact.
  const replacement = randomUUID()
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 5_000 })
  try {
    db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)')
      .run(replacement, dry.id, 'parse', `changed-${replacement}`, '[]', '[]', iso(Date.now()))
    db.prepare('UPDATE sources SET version_id=?1 WHERE id=?2').run(replacement, dry.id)
  } finally {
    db.close()
  }
  assert.deepEqual(await staleByQuestion(), { [single.id]: true, [multi.id]: true, [fill.id]: false })
  assert.equal((await queueItem()).evidence_count, 1)
  assert.equal((await detail()).evidence.length, 3, 'a superseded version is history, not a deletion')
})

test('R3-T18/T19: the list keeps the notebook identity and current counts exclude stale evidence', { timeout: 35_000 }, async t => {
  const { request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '有效证据投影' })
  const attempt = await submittedAttempt(request, book, quiz)
  const bound = await request('POST', `${objectivePath(book, objective)}/evidence`, { attempt_id: attempt.id })
  assert.equal(bound.created, 3)

  const [before] = await request('GET', objectiveBase(book))
  assert.equal(before.id, objective.id)
  assert.equal(before.notebook_id, book.id, 'the list row must carry the notebook id, not the goal id')
  assert.equal(before.independent_count, 3)
  assert.equal((await request('GET', queueBase(book))).items[0].state, 'developing')

  const edited = await request('PATCH', objectivePath(book, objective), { base_revision: 1, title: '有效证据投影（二版）' })
  assert.equal(edited.revision, 2)
  const detail = await request('GET', objectivePath(book, objective))
  assert.equal(detail.evidence.length, 3, 'stale evidence stays readable as history')
  assert.ok(detail.evidence.every(item => item.stale === true))

  const [after] = await request('GET', objectiveBase(book))
  assert.equal(after.notebook_id, book.id)
  assert.equal(after.independent_count, 0, 'stale evidence never drives the current count')
  const queue = await request('GET', queueBase(book))
  assert.equal(queue.items[0].state, 'not_assessed', 'no current evidence means the objective is unassessed')
  assert.equal(queue.items[0].evidence_count, 0)
})
