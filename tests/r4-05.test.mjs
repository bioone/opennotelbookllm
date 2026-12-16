// R4-T05 (joint R3-T18 / R3-T19 / R3-T20): unanswered, helped and independently
// graded evidence are separate observations. Two blank questions stay
// unanswered instead of becoming errors, a hint survives a wrong answer, a
// later independent correct answer is separate evidence while the earlier
// attempt stays traceable, binding the same attempt twice stays idempotent,
// an objective of another notebook is refused server-side, and an attempt
// stored before help tracking stays unknown instead of being promoted to
// independent. Everything is driven through the real quiz/attempt HTTP path.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const iso = ms => new Date(ms).toISOString()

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
  const request = app.core.request.bind(app.core)
  const body = { name: 'R4-05 学习本' }
  const book = await request('POST', '/api/notebooks', body)
  const other = await request('POST', '/api/notebooks', { name: 'R4-05 外部本' })
  const dry = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。`,
  })
  const wet = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。`,
  })
  const provider = await mockProvider({ reply: quizReply })
  t.after(provider.close)
  const connection = await request('POST', '/api/providers', {
    name: 'R4-05 fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-05-fixture', is_default: true,
  })
  const quiz = await publishedStudioJob(request, quizBase(book), {
    title: '响应时间测验', source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: connection.id,
  }, 'quiz', 1)
  return { app, request, book, other, quiz, dry, wet, body }
}

function correctAnswer(question) {
  if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
  if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
  return { question_id: question.id, text: '120 ms' }
}

function wrongAnswer(question) {
  if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[1].id] }
  if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[2].id] }
  return { question_id: question.id, text: '80 ms' }
}

const questionOf = (attempt, kind) => attempt.questions.find(question => question.kind === kind)

async function startAttempt(request, book, quiz) {
  return request('POST', `${quizPath(book, quiz)}/attempts`, {})
}

async function submit(request, book, quiz, attempt, answers) {
  return request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers })
}

function attemptEvidence(detail, attemptId) {
  return detail.evidence.filter(row => row.attempt_id === attemptId)
}

test('R4-T05: two blanks stay unanswered and a hinted error keeps its help as the only evidence', { timeout: 35_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '独立证据与未答分离' })
  const attempt = await startAttempt(request, book, quiz)
  const single = questionOf(attempt, 'single_choice')
  const multi = questionOf(attempt, 'multiple_choice')
  const fill = questionOf(attempt, 'fill_blank')
  const hint = await request('POST', `${attemptPath(book, quiz, attempt)}/help`, { question_id: single.id, kind: 'hint' })
  assert.equal(hint.recorded, true)
  // One answer after the hint, two questions left blank.
  const graded = await submit(request, book, quiz, attempt, [wrongAnswer(single)])
  assert.equal(graded.status, 'submitted')
  assert.equal(graded.answered, 1, 'only one question was answered')
  assert.equal(graded.total, 3)
  assert.equal(graded.correct, 0, 'whole-quiz scoring still gives no point for a blank')

  const bound = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(bound.created, 1, 'only the answered question creates evidence')
  assert.equal(bound.skipped, 2, 'both blanks are explicitly skipped')
  assert.equal(bound.evidence.length, 3, 'the response reports one observation per selected question')
  const byQuestion = Object.fromEntries(bound.evidence.map(item => [item.question_id, item]))
  assert.equal(byQuestion[single.id].kind, 'incorrect')
  assert.equal(byQuestion[single.id].answer_state, 'submitted')
  assert.equal(byQuestion[single.id].grade, 'incorrect')
  assert.equal(byQuestion[single.id].help_seen, true, 'the hint survives the wrong answer')
  assert.equal(byQuestion[single.id].help_state, 'hint')
  assert.ok(byQuestion[single.id].evidence_id)
  for (const blank of [multi, fill]) {
    assert.equal(byQuestion[blank.id].kind, 'omitted', 'a blank is unanswered, not incorrect')
    assert.equal(byQuestion[blank.id].answer_state, 'omitted')
    assert.equal(byQuestion[blank.id].grade, 'unknown')
    assert.equal(byQuestion[blank.id].help_seen, false)
    assert.equal(byQuestion[blank.id].evidence_id, null, 'a blank never gets an evidence row')
    assert.equal(byQuestion[blank.id].reason, '未作答不计入错误或负证据')
  }

  const detail = await request('GET', `${objectiveBase(book)}/${objective.id}`)
  assert.equal(detail.evidence.length, 1, 'no negative mastery evidence exists for the blanks')
  assert.equal(detail.evidence[0].kind, 'incorrect')
  assert.equal(detail.evidence[0].help_seen, true)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const stored = db.prepare('SELECT question_id,evidence_kind,help_seen FROM objective_evidence WHERE objective_id=?').all(objective.id)
  db.close()
  assert.equal(stored.length, 1)
  assert.equal(stored[0].evidence_kind, 'incorrect')
  assert.equal(stored[0].help_seen, 1)
  assert.ok(!stored.some(row => [multi.id, fill.id].includes(row.question_id)), 'no row is stored for a blank')

  const queueRow = (await request('GET', queueBase(book))).items.find(item => item.objective_id === objective.id)
  assert.equal(queueRow.evidence_count, 1, 'only the actual answer counts')
  assert.equal(queueRow.state, 'needs_practice', 'the one real error still asks for practice')
  assert.equal(queueRow.basis_kind, 'incorrect')

  // Binding the same attempt again reuses the same row and never doubles it.
  const again = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(again.created, 0)
  assert.equal(again.evidence[0].id, bound.evidence[0].id)
  assert.equal((await request('GET', `${objectiveBase(book)}/${objective.id}`)).evidence.length, 1)
})

test('R4-T05: a later independent answer is new evidence and the earlier hinted error stays traceable', { timeout: 35_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '两次观察可追溯' })
  const first = await startAttempt(request, book, quiz)
  const single = questionOf(first, 'single_choice')
  await request('POST', `${attemptPath(book, quiz, first)}/help`, { question_id: single.id, kind: 'hint' })
  await submit(request, book, quiz, first, [wrongAnswer(single)])
  const firstBound = await request('POST', evidencePath(book, objective), { attempt_id: first.id })
  assert.equal(firstBound.created, 1)

  const second = await startAttempt(request, book, quiz)
  await submit(request, book, quiz, second, [correctAnswer(single)])
  const secondBound = await request('POST', evidencePath(book, objective), { attempt_id: second.id })
  assert.equal(secondBound.created, 1)
  assert.equal(secondBound.skipped, 2)

  // Pin the submission times so the later attempt is provably later than the
  // first: the policy orders events by submission time, not by binding order.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(Date.now() - 48 * 3_600_000), first.id)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(Date.now() - 24 * 3_600_000), second.id)
  db.close()

  const detail = await request('GET', `${objectiveBase(book)}/${objective.id}`)
  const earlier = attemptEvidence(detail, first.id)
  assert.equal(earlier.length, 1, 'the earlier attempt stays as history')
  assert.equal(earlier[0].kind, 'incorrect')
  assert.equal(earlier[0].help_seen, true)
  assert.equal(earlier[0].stale, false)
  const later = attemptEvidence(detail, second.id)
  assert.equal(later.length, 1)
  assert.equal(later[0].kind, 'independent', 'an unhinted correct answer on a different attempt is independent')
  assert.equal(later[0].help_seen, false)

  const [listed] = await request('GET', objectiveBase(book))
  assert.equal(listed.independent_count, 1)
  assert.equal(listed.assisted_count, 0)
  assert.equal(listed.unknown_count, 0)
  const queueRow = (await request('GET', queueBase(book))).items.find(item => item.objective_id === objective.id)
  assert.equal(queueRow.basis_attempt_id, second.id, 'the newest independent answer is the current basis')
  assert.equal(queueRow.basis_kind, 'independent')
  assert.equal(queueRow.state, 'developing')
})

test('R4-T05: an unrelated objective only receives the answered items, and a foreign notebook is refused', { timeout: 35_000 }, async t => {
  const { request, book, other, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '已确认目标' })
  const unrelated = await request('POST', objectiveBase(book), { title: '无关的线性代数目标' })
  const foreign = await request('POST', objectiveBase(other), { title: '外部笔记本目标' })
  const attempt = await startAttempt(request, book, quiz)
  const single = questionOf(attempt, 'single_choice')
  const multi = questionOf(attempt, 'multiple_choice')
  const fill = questionOf(attempt, 'fill_blank')
  await request('POST', `${attemptPath(book, quiz, attempt)}/help`, { question_id: single.id, kind: 'hint' })
  await submit(request, book, quiz, attempt, [wrongAnswer(single)])

  // The same attempt bound to an unrelated goal never silently imports the
  // blanks: it is downgraded to the answered item only.
  const downgraded = await request('POST', evidencePath(book, unrelated), { attempt_id: attempt.id })
  assert.equal(downgraded.created, 1, 'only the real answer is bound')
  assert.equal(downgraded.skipped, 2, 'the two blanks are reported, not counted')
  const unrelatedDetail = await request('GET', `${objectiveBase(book)}/${unrelated.id}`)
  assert.equal(unrelatedDetail.evidence.length, 1)
  assert.equal(unrelatedDetail.evidence[0].question_id, single.id)

  // Explicitly selecting only blanks is refused, not stored as errors.
  const blanks = await request('POST', evidencePath(book, unrelated), {
    attempt_id: attempt.id, question_ids: [multi.id, fill.id],
  }).then(() => null, caught => caught)
  assert.ok(blanks && blanks.status >= 400 && blanks.status < 500)
  assert.match(String(blanks.message), /未作答/)
  assert.equal((await request('GET', `${objectiveBase(book)}/${unrelated.id}`)).evidence.length, 1)

  // An objective of another notebook can never claim this attempt.
  const refused = await request('POST', evidencePath(other, foreign), { attempt_id: attempt.id })
    .then(() => null, caught => caught)
  assert.ok(refused && refused.status >= 400 && refused.status < 500)
  assert.ok(!String(refused.message).includes('外部笔记本目标'), 'the refusal leaks no foreign objective data')
  assert.equal((await request('GET', `${objectiveBase(other)}/${foreign.id}`)).evidence.length, 0)
  await assert.rejects(request('GET', `${objectiveBase(book)}/${foreign.id}`), caught => caught.status === 404)

  // Re-binding the confirmed objective does not double its single row.
  const first = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  const repeat = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(first.created, 1)
  assert.equal(repeat.created, 0)
  assert.equal(repeat.evidence[0].id, first.evidence[0].id)
})

test('R4-T05: legacy attempts without help records stay unknown and are never promoted to independent', { timeout: 35_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '旧记录的未知帮助' })
  const attempt = await startAttempt(request, book, quiz)
  await submit(request, book, quiz, attempt, attempt.questions.map(correctAnswer))
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  db.prepare('UPDATE quiz_attempts SET help_tracked=0 WHERE id=?').run(attempt.id)
  db.close()

  const bound = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(bound.created, 3)
  assert.ok(bound.evidence.every(item => item.kind === 'unknown'), 'an old attempt is never called independent')
  assert.ok(bound.evidence.every(item => item.help_state === 'unknown'))
  assert.ok(bound.evidence.every(item => item.help_seen === false))

  const repeat = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(repeat.created, 0)
  assert.ok(repeat.evidence.every(item => item.kind === 'unknown'), 'rebinding never reclassifies an unknown row')
})

test('R4-T05: empty selections and blank text are omissions, a foreign question id is refused', { timeout: 35_000 }, async t => {
  const { request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '空值与错误输入' })
  const attempt = await startAttempt(request, book, quiz)
  const single = questionOf(attempt, 'single_choice')
  const multi = questionOf(attempt, 'multiple_choice')
  const fill = questionOf(attempt, 'fill_blank')
  const graded = await submit(request, book, quiz, attempt, [
    correctAnswer(single),
    { question_id: multi.id, selected_ids: [] },
    { question_id: fill.id, text: '   ' },
  ])
  assert.equal(graded.status, 'submitted')
  assert.equal(graded.answered, 1, 'an empty selection and blank text are not answers')
  const detail = await request('GET', `${attemptPath(book, quiz, attempt)}`)
  assert.deepEqual(detail.answers.map(answer => answer.question_id), [single.id])

  const bound = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(bound.created, 1)
  assert.equal(bound.skipped, 2)
  const byQuestion = Object.fromEntries(bound.evidence.map(item => [item.question_id, item]))
  assert.equal(byQuestion[single.id].kind, 'independent')
  assert.equal(byQuestion[multi.id].kind, 'omitted')
  assert.equal(byQuestion[fill.id].kind, 'omitted')

  // A question that is not part of this quiz revision is an input error.
  const second = await startAttempt(request, book, quiz)
  const bad = await request('POST', `${attemptPath(book, quiz, second)}/submit`, {
    base_version: second.version,
    answers: [{ question_id: randomUUID(), selected_ids: [single.options[0].id] }],
  }).then(() => null, caught => caught)
  assert.ok(bad && bad.status >= 400 && bad.status < 500)
  assert.match(String(bad.message), /不属于本次测验/)
})

test('R4-T05: rebinding downgrades an old blank-as-error row in place and keeps its identity', { timeout: 35_000 }, async t => {
  const { app, request, book, quiz } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '旧行明确降级' })
  const attempt = await startAttempt(request, book, quiz)
  const single = questionOf(attempt, 'single_choice')
  const multi = questionOf(attempt, 'multiple_choice')
  await request('POST', `${attemptPath(book, quiz, attempt)}/help`, { question_id: single.id, kind: 'hint' })
  await submit(request, book, quiz, attempt, [wrongAnswer(single)])
  assert.equal((await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })).created, 1)

  // Simulate what the pre-R4 build stored: the blank was an incorrect row and
  // the hinted wrong answer lost its help flag.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const oldRow = randomUUID()
  db.prepare('INSERT INTO objective_evidence(id,objective_id,objective_revision,notebook_id,attempt_id,quiz_id,quiz_revision,question_id,evidence_kind,help_seen,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(oldRow, objective.id, 1, book.id, attempt.id, quiz.id, 1, multi.id, 'incorrect', 0, iso(Date.now()))
  db.prepare('UPDATE objective_evidence SET help_seen=0 WHERE objective_id=? AND question_id=?').run(objective.id, single.id)
  db.close()

  const rebound = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(rebound.created, 0, 'the old row is reused, never duplicated')
  assert.equal(rebound.reconciled, 2, 'the blank row is downgraded and the help flag is recomputed')
  assert.equal(rebound.skipped, 2, 'both blanks are reported')
  const detail = await request('GET', `${objectiveBase(book)}/${objective.id}`)
  const blankRow = detail.evidence.find(row => row.question_id === multi.id)
  assert.equal(blankRow.kind, 'unknown', 'an old blank-as-error row is downgraded, never deleted or made correct')
  assert.equal(blankRow.id, oldRow, 'the historical row keeps its identity')
  const helpedRow = detail.evidence.find(row => row.question_id === single.id)
  assert.equal(helpedRow.kind, 'incorrect')
  assert.equal(helpedRow.help_seen, true, 'the hint is recomputed from the recorded help event')
  const [listed] = await request('GET', objectiveBase(book))
  assert.equal(listed.unknown_count, 1)
  assert.equal(listed.assisted_count, 0)
  assert.equal(listed.independent_count, 0)
})
