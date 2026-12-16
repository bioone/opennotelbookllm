// R4-T14 (joint R3-T18 / R3-T19 / R3-T20): measure independent explanation and
// transfer separately from recall. Every case runs through the real
// quiz/attempt/objective/review-queue HTTP path with a local mock provider:
//
//  a) a broken or missing submission time can never promote an objective;
//  b) the same question regenerated under a new id is one question family and
//     one context, never a new context or "migration";
//  c) a correct answer one hour after an error does not restore "demonstrated";
//  d) a genuinely new context (another source) retained across a day is
//     explainable, and later counter-evidence is kept and moves the state;
//  e) a high-confidence wrong answer stays recorded as wrong (stored
//     self-report is shown beside the committed grade, never instead of it);
//  f) binding the same evidence in reverse order is idempotent and reaches the
//     same decision.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const DAY_MS = 24 * 3_600_000
const iso = ms => new Date(ms).toISOString()
const T0 = Date.parse('2026-12-01T00:00:00.000Z')

const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const fieldQuote = 'C 组在野外条件下的中位响应时间为 160 ms。'

const quizBase = book => `/api/notebooks/${book.id}/quizzes`
const objectiveBase = book => `/api/notebooks/${book.id}/learning-objectives`
const queueBase = book => `/api/notebooks/${book.id}/review-queue`
const quizPath = (book, quiz) => `${quizBase(book)}/${quiz.id}`
const attemptPath = (book, quiz, attempt) => `${quizPath(book, quiz)}/attempts/${attempt.id}`
const evidencePath = (book, objective) => `${objectiveBase(book)}/${objective.id}/evidence`

// One mock provider answers whichever excerpt set the request carries: the
// dry/wet pair yields the R3 fixture questions, a field-only request yields a
// genuinely new context (new prompt family, new cited source).
function quizReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const evidence = input.evidence ?? []
  const find = quote => evidence.find(item => item.excerpt.includes(quote))
  const field = find(fieldQuote)
  if (field) {
    const point = { ref: field.ref, quote: fieldQuote }
    return JSON.stringify({ questions: [
      { kind: 'single_choice', prompt: '野外条件下的读数是多少？', hint: '先找条件。', options: ['160 ms', '80 ms', '120 ms'], correct_option_indexes: [0], explanation: '野外对应记录 C。', citations: [point] },
      { kind: 'multiple_choice', prompt: '野外记录说明了哪些条件？', hint: '查看记录 C。', options: ['C 组为野外条件', '采样点独立', 'C 组为真空条件'], correct_option_indexes: [0, 1], explanation: '记录 C 说明野外条件且采样点独立。', citations: [point] },
      { kind: 'fill_blank', prompt: '请填写野外条件下的读数，含单位。', hint: '查看记录 C。', options: [], accepted_answers: ['160 ms', '160 毫秒'], explanation: '读数取自野外组。', citations: [point] },
    ] })
  }
  const dry = find(dryQuote)
  const wet = find(wetQuote)
  assert.ok(dry && wet, 'the dry/wet quiz request carries both excerpts')
  const dryEvidence = { ref: dry.ref, quote: dryQuote }
  const wetEvidence = { ref: wet.ref, quote: wetQuote }
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt: '干燥条件下的读数是多少？', hint: '先辨认实验条件。', options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0], explanation: '干燥对应记录 A。', citations: [dryEvidence] },
    { kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两个记录。', options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'], correct_option_indexes: [0, 1], explanation: '两组分别说明干燥与湿润。', citations: [dryEvidence, wetEvidence] },
    { kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B。', options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组。', citations: [wetEvidence] },
  ] })
}

async function setup(t) {
  const app = await startCore()
  const provider = await mockProvider({ reply: quizReply })
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: 'R4-14 fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-14-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-14 迁移测量本' })
  const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
  const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
  const field = await request('POST', '/api/sources', { notebook_id: book.id, title: '野外记录', kind: 'text', content: `${fieldQuote}采样点独立。` })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 10_000 })
  t.after(async () => { db.close(); await provider.close(); await app.cleanup() })
  return { app, request, book, dry, wet, field, model, db }
}

async function makeQuiz(request, book, model, title, sourceIds) {
  return publishedStudioJob(request, quizBase(book), {
    title, source_ids: sourceIds, kinds, question_count: 3, provider_id: model.id,
  }, 'quiz', 1)
}

function correctAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
}

function wrongAnswer(question) {
  if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[2].id] }
  if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[2].id] }
  return { question_id: question.id, text: '999 ms' }
}

async function submittedAttempt(request, book, quiz, mutate = null) {
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const answers = correctAnswers(attempt).map((answer, index) => mutate?.(attempt.questions[index], answer, index) ?? answer)
  const graded = await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers })
  assert.equal(graded.status, 'submitted')
  return attempt
}

const bind = (request, book, objective, attempt, questionIds = null) => request('POST', evidencePath(book, objective),
  questionIds ? { attempt_id: attempt.id, question_ids: questionIds } : { attempt_id: attempt.id })
const pin = (db, attempt, at) => db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(at === null ? '' : iso(at), attempt.id)
const queueRow = async (request, book, objective) => (await request('GET', queueBase(book))).items.find(item => item.objective_id === objective.id)
const detail = (request, book, objective) => request('GET', `${objectiveBase(book)}/${objective.id}`)
const rowOf = (detail, evidenceId) => detail.evidence.find(row => row.id === evidenceId)

test('R4-T14(a): a broken submission time can never promote, and repairing it keeps the pair explainable', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, model, db } = await setup(t)
  const quiz = await makeQuiz(request, book, model, '时间核对测验', [dry.id, wet.id])
  const objective = await request('POST', objectiveBase(book), { title: '坏日期不能升级' })
  const first = await submittedAttempt(request, book, quiz)
  const second = await submittedAttempt(request, book, quiz)
  const firstBound = await bind(request, book, objective, first, [first.questions[0].id])
  const secondBound = await bind(request, book, objective, second, [second.questions[1].id])
  const firstEvidence = firstBound.evidence[0].evidence_id
  const secondEvidence = secondBound.evidence[0].evidence_id
  assert.ok(firstEvidence && secondEvidence)

  // The first submission time is unreadable. The two questions are different
  // families and 25 hours apart, so only the missing date prevents a promotion.
  pin(db, first, null)
  pin(db, second, T0 + 25 * 3_600_000)
  const held = await queueRow(request, book, objective)
  assert.notEqual(held.state, 'demonstrated', 'a record with an unreadable date must never promote')
  assert.equal(held.state, 'developing')
  assert.match(held.reason, /时间/)

  const heldDetail = await detail(request, book, objective)
  assert.equal(heldDetail.state_v2.state_model_version, 2, 'the v2 evidence model is exposed')
  assert.equal(heldDetail.state_v2.promotion.state, 'developing')
  assert.equal(heldDetail.state_v2.promotion.pair, null)
  const unknown = heldDetail.state_v2.unknowns.find(entry => entry.evidence_id === firstEvidence)
  assert.ok(unknown, 'the untrusted record is named, not silently dropped')
  assert.ok(unknown.reasons.some(reason => /时间/.test(reason)))
  const firstRow = rowOf(heldDetail, firstEvidence)
  assert.equal(firstRow.time_trusted, false, 'the history row carries the trust flag')
  assert.equal(rowOf(heldDetail, secondEvidence).time_trusted, true)
  const recall = heldDetail.state_v2.dimensions.find(item => item.dimension === 'recall')
  assert.equal(recall.trusted_count, 0, 'an untrusted success is never counted as a retained observation')

  // Repair the date: the same two independent corrects 25 hours apart, in two
  // families and two contexts, now demonstrate with the exact pair named.
  pin(db, first, T0)
  const demonstrated = await queueRow(request, book, objective)
  assert.equal(demonstrated.state, 'demonstrated')
  assert.match(demonstrated.reason, /24/)
  const fixedDetail = await detail(request, book, objective)
  const pair = fixedDetail.state_v2.promotion.pair
  assert.ok(pair, 'a promotion states the two rows it rests on')
  assert.deepEqual([pair.first_evidence_id, pair.second_evidence_id].sort(), [firstEvidence, secondEvidence].sort())
  assert.ok(pair.gap_ms >= DAY_MS)
  assert.equal(pair.family_changed, true)
  assert.equal(pair.context_changed, true, 'a different cited source is a different context')
  assert.equal((await detail(request, book, objective)).state_v2.promotion.pair.first_evidence_id, pair.first_evidence_id,
    'repeated reads explain the same pair')
})

test('R4-T14(b): the same question under a new id is one family and one context, never migration', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, model, db } = await setup(t)
  const quiz = await makeQuiz(request, book, model, '原测验', [dry.id, wet.id])
  const rewritten = await makeQuiz(request, book, model, '同题重生成', [dry.id, wet.id])
  const objective = await request('POST', objectiveBase(book), { title: '同题新 ID 不算迁移' })
  const first = await submittedAttempt(request, book, quiz)
  const second = await submittedAttempt(request, book, rewritten)
  assert.equal(first.questions[0].prompt, second.questions[0].prompt, 'the fixture regenerates the same prompt')
  assert.notEqual(first.questions[0].id, second.questions[0].id, 'only the id changed')
  const firstBound = await bind(request, book, objective, first, [first.questions[0].id])
  const secondBound = await bind(request, book, objective, second, [second.questions[0].id])
  pin(db, first, T0)
  pin(db, second, T0 + DAY_MS)

  const row = await queueRow(request, book, objective)
  assert.notEqual(row.state, 'demonstrated', 'a regenerated question is not a second independent check')
  assert.equal(row.state, 'developing')
  assert.match(row.reason, /题族|ID/)
  const page = await detail(request, book, objective)
  assert.equal(page.state_v2.promotion.pair, null)
  assert.ok(page.state_v2.promotion.held.some(reason => /题族|改写|ID/.test(reason)), 'the explanation names the same-family block')
  const family = rowOf(page, firstBound.evidence[0].evidence_id).family
  const same = page.state_v2.concepts.filter(item => item.family === family)
  assert.equal(same.length, 1, 'the rewrite joins the same concept instead of creating a new context')
  assert.equal(same[0].independent_count, 2)
  assert.equal(rowOf(page, secondBound.evidence[0].evidence_id).family, family)
  assert.deepEqual(rowOf(page, secondBound.evidence[0].evidence_id).context_sources,
    rowOf(page, firstBound.evidence[0].evidence_id).context_sources)
})

test('R4-T14(c): a correct answer one hour after an error does not restore demonstrated', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, model, db } = await setup(t)
  const quiz = await makeQuiz(request, book, model, '纠错测验', [dry.id, wet.id])
  const rewritten = await makeQuiz(request, book, model, '同题重测', [dry.id, wet.id])
  const objective = await request('POST', objectiveBase(book), { title: '错后一小时不算恢复' })
  const first = await submittedAttempt(request, book, quiz)
  const second = await submittedAttempt(request, book, rewritten)
  const wrong = await submittedAttempt(request, book, quiz, (question, answer, index) => index === 0 ? wrongAnswer(question) : answer)
  const later = await submittedAttempt(request, book, quiz)
  await bind(request, book, objective, first, [first.questions[0].id])
  await bind(request, book, objective, second, [second.questions[0].id])
  const errorBound = await bind(request, book, objective, wrong, [wrong.questions[0].id])
  await bind(request, book, objective, later, [later.questions[1].id])
  pin(db, first, T0)
  pin(db, second, T0 + 24 * 3_600_000)
  pin(db, wrong, T0 + 25 * 3_600_000)
  pin(db, later, T0 + 26 * 3_600_000)

  const row = await queueRow(request, book, objective)
  assert.notEqual(row.state, 'demonstrated', 'a fast correct answer never erases an error')
  assert.equal(row.state, 'developing')
  assert.match(row.reason, /错误/)
  const page = await detail(request, book, objective)
  assert.equal(page.state_v2.promotion.state, 'developing')
  assert.equal(page.state_v2.promotion.pair, null)
  const errorRow = rowOf(page, errorBound.evidence[0].evidence_id)
  assert.equal(errorRow.kind, 'incorrect')
  const concept = page.state_v2.concepts.find(item => item.family === errorRow.family)
  assert.ok(concept.review_required, 'the new error marks the related independent evidence for review')
  assert.ok(concept.error_count >= 1)
  assert.ok(page.evidence.some(entry => entry.id === errorBound.evidence[0].evidence_id), 'counter-evidence stays readable history')
})

test('R4-T14(d): retained cross-day success in a genuinely new context is explainable and later counter-evidence wins', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, field, model, db } = await setup(t)
  const quiz = await makeQuiz(request, book, model, '干燥情境测验', [dry.id, wet.id])
  const fieldQuiz = await makeQuiz(request, book, model, '野外情境测验', [field.id])
  const objective = await request('POST', objectiveBase(book), { title: '跨情境隔日保持' })
  const first = await submittedAttempt(request, book, quiz)
  const second = await submittedAttempt(request, book, fieldQuiz)
  const firstBound = await bind(request, book, objective, first, [first.questions[0].id])
  const secondBound = await bind(request, book, objective, second, [second.questions[0].id])
  pin(db, first, T0)
  pin(db, second, T0 + 25 * 3_600_000)

  const row = await queueRow(request, book, objective)
  assert.equal(row.state, 'demonstrated')
  assert.match(row.reason, /24/)
  const page = await detail(request, book, objective)
  const pair = page.state_v2.promotion.pair
  assert.ok(pair, 'the promotion names its evidence pair')
  assert.equal(pair.context_changed, true)
  assert.equal(pair.family_changed, true)
  assert.deepEqual(pair.first_context_sources, [dry.id])
  assert.deepEqual(pair.second_context_sources, [field.id])
  const transfer = page.state_v2.dimensions.find(item => item.dimension === 'transfer')
  assert.ok(transfer.independent_count >= 1, 'success in a never-validated context is measured as transfer')

  // Counter-evidence the next hour: the state must move and the explanation
  // must keep the error and the earlier successes in the same read.
  const wrong = await submittedAttempt(request, book, quiz, (question, answer, index) => index === 1 ? wrongAnswer(question) : answer)
  const wrongBound = await bind(request, book, objective, wrong, [wrong.questions[1].id])
  pin(db, wrong, T0 + 26 * 3_600_000)
  const afterError = await queueRow(request, book, objective)
  assert.equal(afterError.state, 'needs_practice')
  assert.match(afterError.reason, /错误/)
  const afterPage = await detail(request, book, objective)
  assert.ok(afterPage.evidence.some(entry => entry.id === wrongBound.evidence[0].evidence_id), 'the new error is kept')
  for (const evidenceId of [firstBound.evidence[0].evidence_id, secondBound.evidence[0].evidence_id]) {
    assert.ok(afterPage.evidence.some(entry => entry.id === evidenceId), 'earlier independent evidence stays readable')
  }
  const conflicted = afterPage.state_v2.concepts.filter(item => item.review_required)
  assert.ok(conflicted.length >= 1, 'a newer error marks related independent evidence for review')
})

test('R4-T14(e): a high-confidence wrong answer stays wrong and never becomes independent', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, model, db } = await setup(t)
  const quiz = await makeQuiz(request, book, model, '高把握误答测验', [dry.id, wet.id])
  const objective = await request('POST', objectiveBase(book), { title: '高把握误答仍是错误' })
  const attempt = await submittedAttempt(request, book, quiz, (question, answer, index) => index === 0 ? wrongAnswer(question) : answer)
  // Persist a self-reported high confidence beside the committed answer, the
  // way an imported or future client record could carry it. It is a
  // self-report: the binding must show it and still record `incorrect`.
  const stored = db.prepare('SELECT answers_json FROM quiz_attempts WHERE id=?').get(attempt.id)
  const answers = JSON.parse(stored.answers_json).map(answer => answer.question_id === attempt.questions[0].id
    ? { ...answer, confidence: 'high' } : answer)
  db.prepare('UPDATE quiz_attempts SET answers_json=? WHERE id=?').run(JSON.stringify(answers), attempt.id)

  const bound = await bind(request, book, objective, attempt, [attempt.questions[0].id])
  const observed = bound.evidence[0]
  assert.equal(observed.grade, 'incorrect')
  assert.equal(observed.kind, 'incorrect', 'confidence can never upgrade a wrong answer')
  assert.equal(observed.confidence, 'high')
  assert.match(observed.confidence_note, /错误/)
  const row = await queueRow(request, book, objective)
  assert.equal(row.state, 'needs_practice')
  const page = await detail(request, book, objective)
  assert.equal(page.state_v2.promotion.state, 'needs_practice')
  assert.match(page.state_v2.promotion.reason, /错误/)
  const errorRow = rowOf(page, observed.evidence_id)
  assert.equal(errorRow.kind, 'incorrect')
  const concept = page.state_v2.concepts.find(item => item.family === errorRow.family)
  assert.equal(concept.latest_kind, 'incorrect')
  assert.ok(concept.error_count >= 1)
  assert.equal(concept.independent_count, 0, 'a wrong answer adds no independent recall credit')
  // Rebinding keeps the same row and the same classification.
  const again = await bind(request, book, objective, attempt, [attempt.questions[0].id])
  assert.equal(again.created, 0)
  assert.equal(again.evidence[0].evidence_id, observed.evidence_id)
  assert.equal(again.evidence[0].kind, 'incorrect')
})

test('R4-T14(f): reverse-order binding is idempotent and reaches the same decision', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, model, db } = await setup(t)
  const quiz = await makeQuiz(request, book, model, '逆序绑定测验', [dry.id, wet.id])
  const forward = await request('POST', objectiveBase(book), { title: '顺序绑定' })
  const reverse = await request('POST', objectiveBase(book), { title: '逆序绑定' })
  const earlier = await submittedAttempt(request, book, quiz)
  const later = await submittedAttempt(request, book, quiz, (question, answer, index) => index === 0 ? wrongAnswer(question) : answer)
  pin(db, earlier, T0)
  pin(db, later, T0 + 25 * 3_600_000)

  const forwardFirst = await bind(request, book, forward, earlier, [earlier.questions[0].id])
  const forwardSecond = await bind(request, book, forward, later, [later.questions[0].id])
  const reverseFirst = await bind(request, book, reverse, later, [later.questions[0].id])
  const reverseSecond = await bind(request, book, reverse, earlier, [earlier.questions[0].id])
  const readQueue = () => request('GET', queueBase(book))
  const items = (await readQueue()).items
  const rowOfObjective = objective => items.find(item => item.objective_id === objective.id)
  const comparable = row => ({
    state: row.state, next_action: row.next_action, due_at: row.due_at, reason: row.reason,
    basis_attempt_id: row.basis_attempt_id, basis_kind: row.basis_kind, evidence_count: row.evidence_count,
  })
  assert.deepEqual(comparable(rowOfObjective(forward)), comparable(rowOfObjective(reverse)),
    'the binding order never decides the current assessment')
  assert.equal(rowOfObjective(reverse).basis_attempt_id, later.id)

  // Rebinding every attempt changes nothing, and each question keeps exactly
  // one evidence row per objective. Rows of different objectives are separate
  // by construction, so identity is checked per objective.
  const repeatForwardFirst = await bind(request, book, forward, earlier, [earlier.questions[0].id])
  const repeatForwardLater = await bind(request, book, forward, later, [later.questions[0].id])
  const repeatReverseFirst = await bind(request, book, reverse, earlier, [earlier.questions[0].id])
  const repeatReverseLater = await bind(request, book, reverse, later, [later.questions[0].id])
  for (const repeat of [repeatForwardFirst, repeatForwardLater, repeatReverseFirst, repeatReverseLater]) {
    assert.equal(repeat.created, 0)
  }
  assert.equal(repeatForwardFirst.evidence[0].evidence_id, forwardFirst.evidence[0].evidence_id)
  assert.equal(repeatForwardLater.evidence[0].evidence_id, forwardSecond.evidence[0].evidence_id)
  assert.equal(repeatReverseFirst.evidence[0].evidence_id, reverseSecond.evidence[0].evidence_id)
  assert.equal(repeatReverseLater.evidence[0].evidence_id, reverseFirst.evidence[0].evidence_id)
  assert.deepEqual((await readQueue()).items, items, 'replay after rebinding is byte-identical')
  const counts = db.prepare('SELECT objective_id, attempt_id, question_id, COUNT(*) AS n FROM objective_evidence GROUP BY objective_id, attempt_id, question_id HAVING n > 1').all()
  assert.equal(counts.length, 0, 'no attempt/question pair is ever stored twice')
})
