// R3-T19: the review policy is a pure function over evidence with an explicit
// clock, exposed as a queue that explains its decision. Repeated reads stay
// unique; skip and defer are recorded but never count as completion; a newer
// error wins; two independent corrects need different questions, different
// attempts and at least 24 hours.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'

const quizBase = book => `/api/notebooks/${book.id}/quizzes`
const objectiveBase = book => `/api/notebooks/${book.id}/learning-objectives`
const queueBase = book => `/api/notebooks/${book.id}/review-queue`
const quizPath = (book, quiz) => `${quizBase(book)}/${quiz.id}`
const attemptPath = (book, quiz, attempt) => `${quizPath(book, quiz)}/attempts/${attempt.id}`
const evidencePath = (book, objective) => `${objectiveBase(book)}/${objective.id}/evidence`

function quizReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  const dryEvidence = { ref: dry.ref, quote: dryQuote }
  const wetEvidence = { ref: wet.ref, quote: wetQuote }
  return JSON.stringify({
    questions: [
      { kind: 'single_choice', prompt: '干燥条件下的读数是多少？', hint: '先辨认实验条件。', options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0], explanation: '干燥对应记录 A。', citations: [dryEvidence] },
      { kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两个记录。', options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'], correct_option_indexes: [0, 1], explanation: '两组分别说明干燥与湿润。', citations: [dryEvidence, wetEvidence] },
      { kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B。', options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组。', citations: [wetEvidence] },
    ],
  })
}

async function setup(t) {
  const app = await startCore()
  const provider = await mockProvider({ reply: quizReply })
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Review fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'review-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '复习队列本' })
  const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
  const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
  const body = { title: '响应时间测验', source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: connection.id }
  const quiz = await publishedStudioJob(request, quizBase(book), body, 'quiz', 1)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  // One cleanup: the SQLite handle must close before the temp workspace is removed.
  t.after(async () => { db.close(); await provider.close(); await app.cleanup() })
  return { app, request, book, body, quiz, db }
}

function correctAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
}

async function submittedAttempt(request, book, quiz, answers = null) {
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const graded = await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, {
    base_version: attempt.version,
    answers: answers ?? correctAnswers(attempt),
  })
  assert.equal(graded.status, 'submitted')
  return attempt
}

const iso = ms => new Date(ms).toISOString()
const itemOf = queue => queue.items[0]

test('R3-T19: one independent correct is developing and the queue stays unique across restarts', { timeout: 40_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '掌握响应时间' })
  const attempt = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })

  const first = await request('GET', queueBase(book))
  assert.equal(first.policy_version, 1)
  assert.equal(first.items.length, 1)
  const item = itemOf(first)
  assert.equal(item.state, 'developing')
  assert.equal(item.next_action, 'independent_check')
  assert.equal(item.evidence_count, 3)
  assert.match(item.reason, /独立/)
  const again = await request('GET', queueBase(book))
  assert.deepEqual(again.items, first.items, 'repeated evaluation is identical')

  // Same attempt, two questions: not a demonstrated pair (and no 24h gap).
  const secondAttempt = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: secondAttempt.id, question_ids: secondAttempt.questions.slice(0, 2).map(q => q.id) })
  const beforeRestart = await request('GET', queueBase(book))
  assert.equal(itemOf(beforeRestart).state, 'developing')

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const reopened = resumed.core.request.bind(resumed.core)
    const afterRestart = await reopened('GET', queueBase(book))
    assert.equal(afterRestart.items.length, 1)
    assert.equal(afterRestart.items[0].state, 'developing')
    assert.equal(afterRestart.items[0].due_at, beforeRestart.items[0].due_at)
  } finally {
    await resumed.cleanup()
  }
})

test('R3-T19: two independent corrects 24 hours apart demonstrate, a newer error wins, skip and defer never complete', { timeout: 40_000 }, async t => {
  const { request, book, body, quiz, db } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '两次独立检验' })
  const base = Date.now() - 3 * 24 * 3_600_000
  const firstAttempt = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: firstAttempt.id, question_ids: [firstAttempt.questions[0].id] })

  const { title, ...parameters } = body
  const regenerated = await request('POST', `${quizPath(book, quiz)}/regenerate`, { ...parameters, focus: '湿润复核', base_revision: quiz.revision })
  assert.equal(regenerated.revision, 2)
  const secondAttempt = await submittedAttempt(request, book, quiz)
  const secondQuestion = secondAttempt.questions[0]
  await request('POST', evidencePath(book, objective), { attempt_id: secondAttempt.id, question_ids: [secondQuestion.id] })

  // Push the two independent corrects at least 24 hours apart.
  db.prepare('UPDATE objective_evidence SET created_at=? WHERE objective_id=? AND attempt_id=?').run(iso(base), objective.id, firstAttempt.id)
  db.prepare('UPDATE objective_evidence SET created_at=? WHERE objective_id=? AND attempt_id=?').run(iso(base + 25 * 3_600_000), objective.id, secondAttempt.id)
  const demonstrated = itemOf(await request('GET', queueBase(book)))
  assert.equal(demonstrated.state, 'demonstrated')
  assert.equal(demonstrated.next_action, 'review')
  assert.match(demonstrated.reason, /24/)

  // A newer valid error goes back to practice; skip and defer do not complete it.
  const wrong = correctAnswers(secondAttempt).map((answer, index) => index === 0 ? { ...answer, selected_ids: [secondAttempt.questions[0].options[2].id] } : answer)
  const thirdAttempt = await submittedAttempt(request, book, quiz, wrong)
  await request('POST', evidencePath(book, objective), { attempt_id: thirdAttempt.id, question_ids: [secondAttempt.questions[0].id] })
  db.prepare('UPDATE objective_evidence SET created_at=? WHERE objective_id=? AND attempt_id=?').run(iso(base + 30 * 3_600_000), objective.id, thirdAttempt.id)
  const practicing = itemOf(await request('GET', queueBase(book)))
  assert.equal(practicing.state, 'needs_practice')
  assert.equal(practicing.next_action, 'review_source')

  const skipped = await request('POST', `${queueBase(book)}/${objective.id}/skip`, {})
  assert.equal(skipped.state, 'needs_practice', 'skip is not completion')
  const until = Date.now() + 3 * 24 * 3_600_000
  const deferred = await request('POST', `${queueBase(book)}/${objective.id}/defer`, { until_ms: until })
  assert.equal(deferred.state, 'needs_practice')
  assert.ok(deferred.due_at >= until)
})
