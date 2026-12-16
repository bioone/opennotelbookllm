// R4-T15 (joint R3-T18 / R3-T19 / R3-T20 / R3-T21): the next step must always
// be executable. Every case runs through the real HTTP path with a local mock
// provider and a temporary SQLite workspace:
//
//  a) a path whose first item is already passed (and its review not yet due)
//     must never be offered as the next action; the due, not-passed review is
//     offered instead;
//  b) a deferral follows the last effective action, not the maximum deferral
//     ever recorded;
//  c) the suggested action links back to a legal source version/passage (the
//     same resolve route the desktop panel uses);
//  d) the action explains itself and replays byte-identically after a restart;
//     the path entry and the daily-plan entry agree on the same action;
//  e) suggestions stay pull-only (reading a plan writes no decision), skip
//     takes effect without moving the due instant, and no crate is left
//     without an explanation.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const DAY_MS = 24 * 3_600_000
const iso = ms => new Date(ms).toISOString()
const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const fieldQuote = 'C 组在野外条件下的中位响应时间为 160 ms。'

const quizBase = book => `/api/notebooks/${book.id}/quizzes`
const objectiveBase = book => `/api/notebooks/${book.id}/learning-objectives`
const queueBase = book => `/api/notebooks/${book.id}/review-queue`
const pathBase = book => `/api/notebooks/${book.id}/learning-path`
const continueBase = book => `/api/notebooks/${book.id}/learning-continue`
const quizPath = (book, quiz) => `${quizBase(book)}/${quiz.id}`
const attemptPath = (book, quiz, attempt) => `${quizPath(book, quiz)}/attempts/${attempt.id}`
const evidencePath = (book, objective) => `${objectiveBase(book)}/${objective.id}/evidence`
const bind = (request, book, objective, attempt, questionIds = null) => request('POST', evidencePath(book, objective),
  questionIds ? { attempt_id: attempt.id, question_ids: questionIds } : { attempt_id: attempt.id })
const pin = (db, attempt, at) => db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(at === null ? '' : iso(at), attempt.id)
const rowOf = (items, id) => items.find(item => item.objective_id === id)

// One mock provider answers whichever excerpt set the request carries: the
// dry/wet pair yields the two-family fixture, the field-only request yields a
// genuinely different question family and context.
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
    name: 'R4-15 fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-15-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-15 下一步接回原文' })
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
  if (question.kind === 'single_choice' || question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[2].id] }
  return { question_id: question.id, text: '999 ms' }
}

async function submittedAttempt(request, book, quiz, mutate = null) {
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const answers = correctAnswers(attempt).map((answer, index) => mutate?.(attempt.questions[index], answer, index) ?? answer)
  const graded = await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers })
  assert.equal(graded.status, 'submitted')
  return attempt
}

// The documented counterexample: A is demonstrated with its 7-day review still
// in the future, and is the first step only because B depends on it. B has a
// real error whose one-day review is already due and still cites the dry source.
async function dueScenario(t) {
  const fixture = await setup(t)
  const { request, book, dry, wet, field, model, db } = fixture
  const quiz = await makeQuiz(request, book, model, '干燥湿润测验', [dry.id, wet.id])
  const fieldQuiz = await makeQuiz(request, book, model, '野外测验', [field.id])
  const now = Date.now()
  const a = await request('POST', objectiveBase(book), { title: '已通过且复习未到期' })
  const b = await request('POST', objectiveBase(book), { title: '到期需要回原文' })
  const first = await submittedAttempt(request, book, quiz)
  const second = await submittedAttempt(request, book, fieldQuiz)
  await bind(request, book, a, first, [first.questions[0].id])
  await bind(request, book, a, second, [second.questions[0].id])
  pin(db, first, now - 5 * DAY_MS)
  pin(db, second, now - 4 * DAY_MS) // A demonstrated; review due in three days.
  const wrong = await submittedAttempt(request, book, quiz, (question, answer, index) => index === 0 ? wrongAnswer(question) : answer)
  await bind(request, book, b, wrong, [wrong.questions[0].id])
  pin(db, wrong, now - 2 * DAY_MS) // B needs practice; review due yesterday.
  await request('POST', `${objectiveBase(book)}/relations`, { dependent_id: b.id, prerequisite_id: a.id })
  // C depends on B, which has no pass: a locked dependent must never be offered.
  const c = await request('POST', objectiveBase(book), { title: '先修未满足，锁定' })
  await request('POST', `${objectiveBase(book)}/relations`, { dependent_id: c.id, prerequisite_id: b.id })
  return { ...fixture, quiz, fieldQuiz, a, b, c, first, second, wrong, now }
}

test('R4-T15(a): a passed, not-yet-due first path item is never the next action', { timeout: 60_000 }, async t => {
  const { request, book, a, b, c, dry } = await dueScenario(t)
  const studyPath = await request('GET', pathBase(book))
  assert.equal(studyPath.steps[0].objective_id, a.id, 'the counterexample places the passed objective first')
  assert.equal(studyPath.steps[0].state, 'demonstrated')
  assert.equal(studyPath.steps[0].next_step.action, 'review')

  const continued = await request('GET', continueBase(book))
  assert.ok(continued.next, 'a next action must exist')
  assert.notEqual(continued.next.objective_id, a.id, 'an already passed objective must not be the next action')
  assert.equal(continued.next.objective_id, b.id, 'the earliest executable due review is suggested')
  assert.equal(continued.next.action, 'review_source')
  assert.ok(continued.next.due_at <= continued.now_ms, 'the suggested review is actually due')
  assert.equal(continued.next.source_id, dry.id, 'the suggestion names the source passage it must return to')
  assert.equal(continued.next.prerequisites_checked, true, 'the recommendation states the prerequisite premise')
  assert.ok(continued.next.reason.includes('先修已通过'), `the premise is spelled out: ${continued.next.reason}`)
  assert.ok(continued.next_action_excluded.some(row => row.objective_id === c.id && row.code === 'prerequisite_unmet'),
    'a locked dependent is excluded with its stated reason')
  assert.equal(studyPath.steps.find(step => step.objective_id === c.id)?.actionable, false, 'a locked step is never marked actionable')

  // The path carries the same shared selector result, so both entries agree.
  assert.equal(studyPath.next_action.objective_id, b.id)
  assert.equal(studyPath.next_action.due_at, continued.next.due_at)
})

test('R4-T15(b): the last deferral decides the due instant, not the maximum one', { timeout: 40_000 }, async t => {
  const { request, book } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '延期取最后有效动作' })
  const base = Date.now()
  const farUntil = base + 3 * DAY_MS
  const nearUntil = base + DAY_MS
  const first = await request('POST', `${queueBase(book)}/${objective.id}/defer`, { until_ms: farUntil })
  assert.ok(first.due_at >= farUntil, 'the first deferral moves the due instant forward')
  const second = await request('POST', `${queueBase(book)}/${objective.id}/defer`, { until_ms: nearUntil })
  assert.ok(second.due_at > base, 'the item stays deferred')
  assert.ok(second.due_at <= nearUntil + 10_000, `the last deferral (${iso(nearUntil)}) must win, got ${iso(second.due_at)}`)
  assert.ok(second.due_at < farUntil - 10_000, 'the earlier maximum deferral must not be kept')

  // The queue and the plan read the same override.
  const queueRow = rowOf((await request('GET', queueBase(book))).items, objective.id)
  assert.equal(queueRow.due_at, second.due_at)
  assert.equal(queueRow.override, 'defer')
  assert.equal(queueRow.valid_until, nearUntil)
})

test('R4-T15(c): the suggested action returns to its legal source passage', { timeout: 60_000 }, async t => {
  const { request, book, a, b, dry, quiz, wrong } = await dueScenario(t)
  const continued = await request('GET', continueBase(book))
  assert.equal(continued.next.objective_id, b.id, 'the due, not-passed objective is the next action')
  assert.equal(continued.next.quiz_id, quiz.id)
  assert.equal(continued.next.attempt_id, wrong.id)
  assert.ok(continued.next.question_id)
  assert.equal(continued.next.source_id, dry.id)

  // Walk the exact desktop route: attempt feedback finds the citation, then the
  // resolve route proves the passage is still current in the cited source.
  const attempt = await request('GET', attemptPath(book, quiz, wrong))
  const citation = (attempt.result?.feedback ?? []).find(item => item.question_id === continued.next.question_id)?.citations?.[0]
  assert.ok(citation, 'the suggested evidence has a citation')
  const resolved = await request('GET',
    `${attemptPath(book, quiz, wrong)}/questions/${continued.next.question_id}/citations/${encodeURIComponent(citation.label)}/resolve`)
  assert.equal(resolved.open_current, true, 'the cited passage is a legal, still-current source version')
  assert.equal(resolved.citation.source_id, dry.id)
  assert.equal(resolved.citation.content, dryQuote)
  assert.notEqual(a.id, b.id)
})

test('R4-T15(d): the action explains itself and replays identically after a restart', { timeout: 60_000 }, async t => {
  const { app, request, book, a, b } = await dueScenario(t)
  const continued = await request('GET', continueBase(book))
  assert.equal(continued.next.objective_id, b.id)
  assert.equal(typeof continued.next.reason, 'string', 'every step carries an explanation')
  assert.ok(continued.next.reason.includes('到期'), `the explanation names the due instant: ${continued.next.reason}`)
  assert.ok(continued.next.reasons.includes('due'), 'the reason codes include the due state')
  assert.ok(continued.next.anchor_ms > 0, 'the action names the evidence anchor it is computed from')
  assert.ok(Number.isInteger(continued.next.due_at))
  assert.equal(continued.next.valid_until, null, 'a plain due review has no override deadline')
  const excluded = continued.next_action_excluded
  assert.ok(Array.isArray(excluded) && excluded.length > 0, 'the response explains what it passed over')
  assert.ok(excluded.some(row => row.objective_id === a.id && row.code === 'passed_not_due'),
    'the passed, not-yet-due first path item is named as excluded')

  // Two entries agree, byte for byte, on the same selector result.
  const east = 480
  const day = new Date(Date.now() + east * 60_000).toISOString().slice(0, 10)
  const plan = await request('GET', `/api/notebooks/${book.id}/learning-plan/${day}/${east}`)
  assert.equal(plan.next_action.objective_id, continued.next.objective_id)
  assert.equal(plan.next_action.action, continued.next.action)
  assert.equal(plan.next_action.label, continued.next.label)
  assert.equal(plan.next_action.due_at, continued.next.due_at)
  assert.equal(plan.next_action.reason, continued.next.reason)
  assert.ok(plan.next_action_excluded.some(row => row.objective_id === a.id && row.code === 'passed_not_due'))

  const replay = await request('GET', continueBase(book))
  assert.deepEqual(replay.next, continued.next, 'the same rows and clock replay the same action')
  assert.deepEqual(replay.next_action_excluded, continued.next_action_excluded)

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const read = resumed.core.request.bind(resumed.core)
    const afterRestart = await read('GET', continueBase(book))
    assert.deepEqual(afterRestart.next, continued.next, 'the action survives a restart unchanged')
    assert.deepEqual(afterRestart.next_action_excluded, continued.next_action_excluded)
    const planAfterRestart = await read('GET', `/api/notebooks/${book.id}/learning-plan/${day}/${east}`)
    assert.equal(planAfterRestart.next_action.reason, continued.next.reason)
  } finally { await resumed.cleanup() }
})

test('R4-T15(e): skip takes effect without moving the due instant, and reads write no suggestion history', { timeout: 60_000 }, async t => {
  const { request, book, db, quiz, a, b } = await dueScenario(t)
  const count = sql => db.prepare(sql).get().n
  const decisionsBefore = count('SELECT COUNT(*) AS n FROM review_decisions')

  // Reading the plan and the continue entry is a pure pull: it never appends a
  // decision or a review action by itself.
  const beforeSkip = rowOf((await request('GET', queueBase(book))).items, b.id)
  // A deferral first: the last effective action moves the due instant, so the
  // deferred item is not offered as the next step.
  const deferred = await request('POST', `${queueBase(book)}/${b.id}/defer`, { until_ms: Date.now() + 3 * DAY_MS })
  assert.equal(deferred.override, 'defer')
  assert.ok(deferred.due_at > beforeSkip.due_at, 'the deferral moves the due instant')
  const whileDeferred = await request('GET', continueBase(book))
  assert.notEqual(whileDeferred.next?.objective_id, b.id, 'a deferred item is not the next step')
  assert.ok(whileDeferred.next_action_excluded.some(row => row.objective_id === b.id && row.code === 'deferred'))

  // Then a skip: the newest action governs, and the due instant returns to the
  // policy value while the round is hidden.
  const skipped = await request('POST', `${queueBase(book)}/${b.id}/skip`, {})
  assert.equal(skipped.skipped, true, 'the skip is the last effective action')
  assert.equal(skipped.override, 'skip')
  assert.equal(skipped.due_at, beforeSkip.due_at, 'skip supersedes the earlier deferral without moving the due instant')
  assert.equal(skipped.state, 'needs_practice', 'skip is not completion')

  const continued = await request('GET', continueBase(book))
  assert.equal(continued.next, null, 'with the only due review skipped there is no executable objective step left')
  assert.ok(continued.next_action_excluded.some(row => row.objective_id === b.id && row.code === 'skipped_this_round'))
  assert.ok(continued.next_action_excluded.some(row => row.objective_id === a.id && row.code === 'passed_not_due'))
  assert.ok(count('SELECT COUNT(*) AS n FROM review_decisions') >= decisionsBefore + 1,
    'the explicit queue read persisted the decision history, not the background')

  // New evidence opens the next round: the skipped round is consumed and B is
  // offered again.
  const fresh = await submittedAttempt(request, book, quiz)
  await bind(request, book, b, fresh, [fresh.questions[1].id])
  const nextRound = await request('GET', continueBase(book))
  assert.equal(nextRound.next.objective_id, b.id, 'new evidence opens the next round')
  assert.ok(!nextRound.next_action_excluded.some(row => row.objective_id === b.id && row.code === 'skipped_this_round'))
})

test('R4-T15(e2): before anything exists the suggestion surface is empty and plan reads stay read-only', { timeout: 40_000 }, async t => {
  const { request, book, db } = await setup(t)
  const count = sql => db.prepare(sql).get().n
  const tables = () => ({
    actions: count('SELECT COUNT(*) AS n FROM review_actions'),
    decisions: count('SELECT COUNT(*) AS n FROM review_decisions'),
    jobs: count('SELECT COUNT(*) AS n FROM jobs'),
  })
  const before = tables()
  const continued = await request('GET', continueBase(book))
  assert.equal(continued.policy_version, 1)
  assert.equal(continued.empty, true, 'no activity is an explicit empty state')
  assert.equal(continued.next, null)
  assert.equal(continued.position, null)
  const east = 480
  const day = new Date(Date.now() + east * 60_000).toISOString().slice(0, 10)
  const plan = await request('GET', `/api/notebooks/${book.id}/learning-plan/${day}/${east}`)
  assert.equal(plan.next_action, null, 'nothing is pushed before it is asked for')
  assert.equal(plan.due_count, 0)
  assert.deepEqual(tables(), before, 'reading a plan or a continue entry writes no suggestion state')

  const objective = await request('POST', objectiveBase(book), { title: '只有被询问才出现' })
  assert.equal(tables().decisions, 0, 'creating a goal writes no decision')
  await request('GET', continueBase(book))
  assert.equal(tables().decisions, 0, 'the continue entry evaluates in memory')
  await request('GET', `${queueBase(book)}`)
  assert.equal(tables().decisions, 1, 'only the explicit review queue persists its history')
  assert.ok(objective.id)
})

test('R4-T15(f): the selector stays deterministic and bounded on 1000 nodes', { timeout: 90_000 }, async t => {
  const { request, book, db } = await setup(t)
  const base = Date.now() - 1000 * 60_000
  const insertObjective = db.prepare(
    'INSERT INTO learning_objectives(id,notebook_id,title,description,revision,status,created_at,updated_at) VALUES(?,?,?,?,1,\'active\',?,?)')
  const insertRevision = db.prepare(
    'INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at) VALUES(?,1,?,\'\',?)')
  db.exec('BEGIN')
  for (let i = 0; i < 1000; i++) {
    const id = `r4-15-perf-${String(i).padStart(4, '0')}`
    const stamp = iso(base + i)
    insertObjective.run(id, book.id, `批量目标 ${i}`, '', stamp, stamp)
    insertRevision.run(id, `批量目标 ${i}`, stamp)
  }
  db.exec('COMMIT')

  const started = Date.now()
  const studyPath = await request('GET', pathBase(book))
  const pathMs = Date.now() - started
  assert.equal(studyPath.steps.length, 1000)
  assert.equal(studyPath.next_action.objective_id, 'r4-15-perf-0000', 'the earliest due unassessed goal is offered')
  assert.equal(studyPath.steps.find(step => step.actionable)?.objective_id, 'r4-15-perf-0000')

  const continueStarted = Date.now()
  const continued = await request('GET', continueBase(book))
  const continueMs = Date.now() - continueStarted
  assert.equal(continued.next.objective_id, 'r4-15-perf-0000', 'path and continue agree at scale')
  const replay = await request('GET', pathBase(book))
  assert.equal(replay.next_action.objective_id, continued.next.objective_id, 'repeated reads stay deterministic')
  assert.ok(pathMs < 30_000, `1000-node path sort took ${pathMs} ms`)
  assert.ok(continueMs < 30_000, `1000-node continue took ${continueMs} ms`)
  console.log(`PERF R4-T15 1000 nodes: learning-path ${pathMs} ms, learning-continue ${continueMs} ms`)
})
