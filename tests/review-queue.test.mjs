// R3-T19: the review policy is a pure function over evidence with an explicit
// clock, exposed as a queue that explains its decision. Repeated reads stay
// unique; skip and defer are recorded but never count as completion; a newer
// error wins; two independent corrects need different questions, different
// attempts and at least 24 hours.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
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
  // The row explains the basis of the decision: the latest valid evidence row
  // and the attempt it came from, not just a count.
  assert.ok(item.basis_evidence_id, 'the decision names its evidence row')
  assert.equal(item.basis_attempt_id, attempt.id)
  assert.ok(attempt.questions.some(question => question.id === item.basis_question_id))
  assert.equal(item.basis_kind, 'independent')
  assert.ok(item.basis_at_ms > 0)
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
  // Regenerate before any evidence is bound so the 24-hour pair is scored on one
  // current quiz revision; evidence from the old revision stays historical.
  const { title, ...parameters } = body
  const regenerated = await request('POST', `${quizPath(book, quiz)}/regenerate`, { ...parameters, focus: '湿润复核', base_revision: quiz.revision })
  assert.equal(regenerated.revision, 2)
  const firstAttempt = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: firstAttempt.id, question_ids: [firstAttempt.questions[0].id] })

  const secondAttempt = await submittedAttempt(request, book, quiz)
  const secondQuestion = secondAttempt.questions[1]
  await request('POST', evidencePath(book, objective), { attempt_id: secondAttempt.id, question_ids: [secondQuestion.id] })

  // Push the two independent corrects at least 24 hours apart. The submission
  // time of each attempt is what the policy orders and scores by, so the test
  // pins the attempt rows, never the binding time.
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(base), firstAttempt.id)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(base + 25 * 3_600_000), secondAttempt.id)
  const demonstrated = itemOf(await request('GET', queueBase(book)))
  assert.equal(demonstrated.state, 'demonstrated')
  assert.equal(demonstrated.next_action, 'review')
  assert.match(demonstrated.reason, /24/)

  // A newer valid error goes back to practice; skip and defer do not complete it.
  const wrong = correctAnswers(secondAttempt).map((answer, index) => index === 0 ? { ...answer, selected_ids: [secondAttempt.questions[0].options[2].id] } : answer)
  const thirdAttempt = await submittedAttempt(request, book, quiz, wrong)
  await request('POST', evidencePath(book, objective), { attempt_id: thirdAttempt.id, question_ids: [secondAttempt.questions[0].id] })
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(base + 30 * 3_600_000), thirdAttempt.id)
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

test('R3-T19: an empty goal keeps one due time and one decision row, and past defers are refused', { timeout: 40_000 }, async t => {
  const { request, book, db } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '稳定到期锚点' })
  const rows = () => db.prepare('SELECT COUNT(*) AS n FROM review_decisions WHERE objective_id = ?').get(objective.id).n
  const due = new Set()
  const history = []
  for (let i = 0; i < 3; i++) {
    if (i) await wait(45)
    const { items } = await request('GET', queueBase(book))
    assert.equal(items.length, 1)
    assert.equal(items[0].objective_id, objective.id)
    assert.equal(items[0].state, 'not_assessed')
    assert.equal(items[0].basis_evidence_id, null, 'a data-less decision has no evidence basis')
    assert.equal(items[0].basis_attempt_id, null)
    due.add(items[0].due_at)
    history.push(rows())
  }
  assert.equal(due.size, 1, 'the due time must not drift with the read clock')
  assert.deepEqual(history, [1, 1, 1], 'reading the queue never appends a decision per read')

  const past = await request('POST', `${queueBase(book)}/${objective.id}/defer`, { until_ms: Date.now() - 86_400_000 })
    .then(() => null, caught => caught)
  assert.ok(past && [400, 422].includes(past.status), 'a past defer must be refused with an input error')
  const future = await request('POST', `${queueBase(book)}/${objective.id}/defer`, { until_ms: Date.now() + 86_400_000 })
  assert.equal(future.due, false)
  assert.ok(future.due_at > Date.now())
})

test('R3-T19: the 24-hour boundary is scored on the submission time, not the binding order', { timeout: 40_000 }, async t => {
  const { request, book, body, quiz, db } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '提交时间边界' })
  const base = Date.parse('2026-12-01T00:00:00.000Z')
  // Regenerate before any evidence is bound so both attempts score on the
  // current quiz revision.
  const { title, ...parameters } = body
  const regenerated = await request('POST', `${quizPath(book, quiz)}/regenerate`, { ...parameters, focus: '边界复核', base_revision: quiz.revision })
  assert.equal(regenerated.revision, 2)
  const first = await submittedAttempt(request, book, quiz)
  const second = await submittedAttempt(request, book, quiz)
  // Bind the later submission first: the binding order must not matter.
  await request('POST', evidencePath(book, objective), { attempt_id: second.id, question_ids: [second.questions[1].id] })
  await request('POST', evidencePath(book, objective), { attempt_id: first.id, question_ids: [first.questions[0].id] })
  const pin = (attempt, at) => db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(at), attempt.id)

  // 23:59:59 is still short of a full day; exactly 24:00:00 demonstrates.
  pin(first, base)
  pin(second, base + 23 * 3_600_000 + 59 * 60_000 + 59_000)
  assert.equal(itemOf(await request('GET', queueBase(book))).state, 'developing')

  pin(second, base + 24 * 3_600_000)
  const demonstrated = itemOf(await request('GET', queueBase(book)))
  assert.equal(demonstrated.state, 'demonstrated')
  assert.equal(demonstrated.next_action, 'review')

  // Moving the recorded binding time two days later changes nothing: the
  // submission time is the only clock the policy reads.
  db.prepare('UPDATE objective_evidence SET created_at=? WHERE objective_id=?').run(iso(base + 48 * 3_600_000), objective.id)
  assert.equal(itemOf(await request('GET', queueBase(book))).state, 'demonstrated')

  // A single submission with both a correct and a wrong question is decided by
  // the outcome severity, never by the question id that happens to sort first.
  const mixed = await request('POST', objectiveBase(book), { title: '同刻对错' })
  const attempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const answers = attempt.questions.map(question => question.id === attempt.questions[0].id
    ? { question_id: question.id, selected_ids: [question.options[1].id] }
    : correctAnswers(attempt).find(answer => answer.question_id === question.id))
  await request('POST', `${attemptPath(book, quiz, attempt)}/submit`, { base_version: attempt.version, answers })
  await request('POST', evidencePath(book, mixed), { attempt_id: attempt.id, question_ids: attempt.questions.slice(0, 2).map(question => question.id) })
  pin(attempt, base + 72 * 3_600_000)
  const mixedItem = (await request('GET', queueBase(book))).items.find(item => item.objective_id === mixed.id)
  assert.equal(mixedItem.state, 'needs_practice', 'the wrong answer must outweigh the correct one from the same submission')
  assert.equal(mixedItem.basis_kind, 'incorrect')
})

test('R3-T19: the local midnight boundary and a timezone change never move a pinned due instant', { timeout: 40_000 }, async t => {
  const DAY_MS = 24 * 60 * 60 * 1000
  const { request, book, db } = await setup(t)
  const objective = await request('POST', objectiveBase(book), { title: '本地午夜边界' })
  const base = `/api/notebooks/${book.id}`
  const east = 480
  const day = '2026-12-15'
  const dayStart = Date.parse(`${day}T00:00:00.000Z`) - east * 60_000
  const beforeMidnight = dayStart - 1000
  const pin = at => db.prepare('UPDATE learning_objective_revisions SET created_at=? WHERE objective_id=?').run(iso(at), objective.id)

  // 23:59:59 local is still due at the end of the previous local day and
  // carries into the boundary day; 00:00:00 belongs only to its own day.
  pin(beforeMidnight)
  const nightQueue = await request('GET', queueBase(book))
  assert.equal(itemOf(nightQueue).due_at, beforeMidnight, 'the due instant is exactly the stable anchor')
  const previous = await request('GET', `${base}/learning-plan/2026-12-14/${east}`)
  assert.equal(previous.day_start_ms, dayStart - DAY_MS)
  assert.equal(previous.day_end_ms, dayStart)
  assert.equal(previous.due_count, 1)
  assert.equal(previous.due[0].due_at, beforeMidnight)
  const boundary = await request('GET', `${base}/learning-plan/${day}/${east}`)
  assert.equal(boundary.day_start_ms, dayStart)
  assert.equal(boundary.due_count, 1)
  assert.equal(boundary.due[0].due_at, beforeMidnight)

  pin(dayStart)
  const midnightQueue = await request('GET', queueBase(book))
  assert.equal(itemOf(midnightQueue).due_at, dayStart)
  const before = await request('GET', `${base}/learning-plan/2026-12-14/${east}`)
  assert.equal(before.due_count, 0, 'exactly midnight is not part of the previous local day')
  const after = await request('GET', `${base}/learning-plan/${day}/${east}`)
  assert.equal(after.due_count, 1, 'exactly midnight belongs to its own local day')
  assert.equal(after.due[0].due_at, dayStart)

  // A client timezone change moves the local window, never the due instant.
  const west = await request('GET', `${base}/learning-plan/${day}/-300`)
  assert.equal(west.day_start_ms, Date.parse(`${day}T00:00:00.000Z`) + 300 * 60_000)
  assert.notEqual(west.day_start_ms, after.day_start_ms)
  assert.equal(west.due_count, 1)
  assert.equal(west.due[0].due_at, dayStart)
  const repeated = await request('GET', queueBase(book))
  assert.equal(itemOf(repeated).due_at, dayStart, 'repeated reads never drift the due instant')
})

test('R3-T19: calendar export follows the today plan for skips, offers an explicit full schedule, and stays byte-identical across a restart', { timeout: 60_000 }, async t => {
  const { app, request, book } = await setup(t)
  const base = `/api/notebooks/${book.id}`
  const objective = await request('POST', `${base}/learning-objectives`, { title: '演示复习' })
  const east = 480
  const day = new Date(Date.now() + east * 60_000).toISOString().slice(0, 10)
  const plan = () => request('GET', `${base}/learning-plan/${day}/${east}`)
  const dueExport = () => request('GET', `${base}/review-queue/export`)
  const allExport = () => request('GET', `${base}/review-queue/export?scope=all`)

  const fresh = await dueExport()
  assert.equal(fresh.scope, 'due')
  assert.equal(fresh.item_count, 1)
  assert.ok(fresh.content.includes(`UID:review-${objective.id}@open-notebook`))
  const freshAll = await allExport()
  assert.equal(freshAll.scope, 'all')
  assert.equal(freshAll.item_count, 1)
  assert.equal((await plan()).due_count, 1)

  const before = (await request('GET', queueBase(book))).items.find(item => item.objective_id === objective.id)
  const skipped = await request('POST', `${queueBase(book)}/${objective.id}/skip`, {})
  assert.equal(skipped.skipped, true, 'the round is marked skipped')
  assert.equal(skipped.override, 'skip')
  assert.equal(skipped.state, 'not_assessed', 'skip is not completion')
  assert.equal(skipped.due_at, before.due_at, 'skip never moves the due instant')

  const hidden = await dueExport()
  assert.equal(hidden.item_count, 0, 'the default due export excludes a skipped round just like the today plan')
  assert.ok(!hidden.content.includes(objective.id))
  const full = await allExport()
  assert.equal(full.item_count, 1, 'scope=all keeps the skipped item in the full schedule')
  assert.ok(full.content.includes(objective.id))
  assert.equal((await plan()).due_count, 0)

  assert.equal((await dueExport()).content, hidden.content, 'a repeated due export is byte-identical')
  assert.equal((await allExport()).content, full.content, 'a repeated full export is byte-identical')
  const uids = full.content.match(/UID:[^\r\n]+/g)
  assert.equal(new Set(uids).size, uids.length, 'each objective keeps one stable UID')
  const dtstart = /DTSTART:(\d{8}T\d{6}Z)/.exec(full.content)[1]
  const expected = iso(before.due_at).replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '')
  assert.equal(dtstart, expected, 'DTSTART is derived from the stored due instant in UTC')

  const invalid = await request('GET', `${base}/review-queue/export?scope=everything`).then(() => null, caught => caught)
  assert.ok(invalid && invalid.status === 400, 'an unknown export scope is a validation error')

  // Different local timezone windows never move the stored due instant or the
  // exported event; the calendar only reads stored UTC instants.
  const west = await request('GET', `${base}/learning-plan/${day}/-300`)
  assert.equal(west.due_count, 0)
  assert.equal(itemOf(await request('GET', queueBase(book))).due_at, before.due_at)

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const read = resumed.core.request.bind(resumed.core)
    const afterDue = await read('GET', `${base}/review-queue/export`)
    const afterAll = await read('GET', `${base}/review-queue/export?scope=all`)
    assert.equal(afterDue.content, hidden.content, 'a restart keeps the default export stable')
    assert.equal(afterAll.content, full.content, 'a restart keeps the full export stable')
    const row = (await read('GET', queueBase(book))).items.find(item => item.objective_id === objective.id)
    assert.equal(row.skipped, true, 'the skip survives the restart')
    assert.equal(row.due_at, before.due_at)
    assert.equal(row.state, 'not_assessed')
  } finally { await resumed.cleanup() }
})

test('R3-T19: local DST offset changes keep due instants and calendar events fixed', { timeout: 40_000 }, async t => {
  const { request, book, db } = await setup(t)
  const base = `/api/notebooks/${book.id}`
  const objective = await request('POST', `${base}/learning-objectives`, { title: '夏令时边界' })
  const pinned = Date.parse('2026-03-08T06:30:00.000Z')
  db.prepare('UPDATE learning_objective_revisions SET created_at=? WHERE objective_id=?').run(iso(pinned), objective.id)
  const exported = await request('GET', `${base}/review-queue/export`)
  assert.equal(exported.item_count, 1)
  const dtstart = /DTSTART:(\d{8}T\d{6}Z)/.exec(exported.content)[1]
  assert.equal(dtstart, '20260308T063000Z', 'the event uses the stored UTC instant, not a local offset')

  for (const offset of [-300, -240]) {
    const day = await request('GET', `${base}/learning-plan/2026-03-08/${offset}`)
    assert.equal(day.due_count, 1, `the due item is still planned on the local day at offset ${offset}`)
    assert.equal(day.due[0].due_at, pinned)
    const previous = await request('GET', `${base}/learning-plan/2026-03-07/${offset}`)
    assert.equal(previous.due_count, 0, 'an item due after the local day ends is not pulled back a day')
  }
  const after = await request('GET', `${base}/review-queue/export`)
  assert.equal(after.content, exported.content, 'a timezone change never shifts or duplicates the event')
})

test('R3-T19: skip and defer are scoped to the objective revision, and repeated clicks stay idempotent', { timeout: 60_000 }, async t => {
  const { request, book } = await setup(t)
  const base = `/api/notebooks/${book.id}`
  const objectives = `${base}/learning-objectives`
  const queue = `${base}/review-queue`
  const objective = await request('POST', objectives, { title: '演示复习' })
  const row = async () => (await request('GET', queue)).items.find(item => item.objective_id === objective.id)
  const dueExport = () => request('GET', `${queue}/export`)

  const firstSkip = await request('POST', `${queue}/${objective.id}/skip`, {})
  const secondSkip = await request('POST', `${queue}/${objective.id}/skip`, {})
  assert.equal(firstSkip.skipped, true)
  assert.equal(secondSkip.skipped, true)
  assert.equal(firstSkip.override, 'skip')
  assert.equal(secondSkip.override, 'skip')
  assert.equal(secondSkip.due_at, firstSkip.due_at, 'a repeated skip is idempotent')
  assert.equal((await dueExport()).item_count, 0)

  const rev2 = await request('PATCH', `${objectives}/${objective.id}`, { base_revision: 1, title: '第二版目标' })
  assert.equal(rev2.revision, 2)
  const afterSkipRevision = await row()
  assert.equal(afterSkipRevision.objective_revision, 2)
  assert.equal(afterSkipRevision.skipped, false, 'a new objective revision opens a new round')
  assert.equal(afterSkipRevision.override, null)
  assert.equal(afterSkipRevision.override_stale, true)
  assert.equal(afterSkipRevision.override_revision, 1)
  assert.equal(afterSkipRevision.due, true, 'the new round is due immediately')
  assert.equal((await dueExport()).item_count, 1, 'the new round is back in the default due export')

  const until = Date.now() + 48 * 3_600_000
  const deferred = await request('POST', `${queue}/${objective.id}/defer`, { until_ms: until })
  assert.equal(deferred.override, 'defer')
  assert.equal(deferred.override_stale, false)
  assert.equal(deferred.override_revision, 2)
  assert.equal(deferred.skipped, false)
  assert.equal(deferred.due, false)
  assert.equal((await dueExport()).item_count, 0)
  const repeatedDefer = await request('POST', `${queue}/${objective.id}/defer`, { until_ms: until })
  assert.equal(repeatedDefer.due_at, deferred.due_at, 'a repeated deferral is idempotent')
  assert.equal(repeatedDefer.override, 'defer')
  const shorter = await request('POST', `${queue}/${objective.id}/defer`, { until_ms: Date.now() + 24 * 3_600_000 })
  assert.ok(shorter.due_at < deferred.due_at, 'a later shorter deferral replaces the earlier one')

  const rev3 = await request('PATCH', `${objectives}/${objective.id}`, { base_revision: 2, title: '第三版目标' })
  assert.equal(rev3.revision, 3)
  const afterDeferRevision = await row()
  assert.equal(afterDeferRevision.objective_revision, 3)
  assert.equal(afterDeferRevision.override, null, 'an older deferral no longer suppresses the new revision')
  assert.equal(afterDeferRevision.override_stale, true)
  assert.equal(afterDeferRevision.override_revision, 2)
  assert.equal(afterDeferRevision.skipped, false)
  assert.equal(afterDeferRevision.valid_until, null)
  assert.equal(afterDeferRevision.due, true)
  const east = 480
  const day = new Date(Date.now() + east * 60_000).toISOString().slice(0, 10)
  const plan = await request('GET', `${base}/learning-plan/${day}/${east}`)
  assert.ok(plan.due.some(item => item.objective_id === objective.id), 'the revised goal is back in today plan')
  assert.equal((await dueExport()).item_count, 1, 'the revised goal is back in the default due export')
})

test('R3-T19: late-bound evidence lifts a skip without shortening a deferral, and a revoked basis stays reviewable', { timeout: 60_000 }, async t => {
  const { request, book, quiz, db } = await setup(t)
  const base = `/api/notebooks/${book.id}`
  const objectives = `${base}/learning-objectives`
  const queue = `${base}/review-queue`
  const bind = (objective, attempt, questionIds) => request('POST', `${evidencePath(book, objective)}`,
    { attempt_id: attempt.id, question_ids: questionIds })
  const pin = (attempt, at) => db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(at), attempt.id)
  const rowOf = async id => (await request('GET', queue)).items.find(item => item.objective_id === id)
  const dueExport = () => request('GET', `${queue}/export`)
  const east = 480
  const day = new Date(Date.now() + east * 60_000).toISOString().slice(0, 10)
  const plan = () => request('GET', `${base}/learning-plan/${day}/${east}`)

  // Late-bound evidence (bound after the skip) opens the next round.
  const late = await request('POST', objectives, { title: '晚绑定证据' })
  await request('POST', `${queue}/${late.id}/skip`, {})
  const lateAttempt = await submittedAttempt(request, book, quiz)
  pin(lateAttempt, Date.now() - 4 * 86_400_000)
  await bind(late, lateAttempt, [lateAttempt.questions[0].id])
  const lateRow = await rowOf(late.id)
  assert.equal(lateRow.skipped, false, 'evidence bound after the skip is newer evidence')
  assert.equal(lateRow.due, true, 'the recall from four days ago is due again')
  assert.ok((await plan()).due.some(item => item.objective_id === late.id))

  // A newer piece of evidence does not shorten an explicit deferral on the
  // same revision.
  const deferred = await request('POST', objectives, { title: '延期不被新证据缩短' })
  const until = Date.now() + 48 * 3_600_000
  const deferral = await request('POST', `${queue}/${deferred.id}/defer`, { until_ms: until })
  assert.equal(deferral.override, 'defer')
  await wait(5)
  const wrongAttempt = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const wrongAnswers = correctAnswers(wrongAttempt).map((answer, index) => index === 0
    ? { ...answer, selected_ids: [wrongAttempt.questions[0].options[2].id] }
    : answer)
  const graded = await request('POST', `${attemptPath(book, quiz, wrongAttempt)}/submit`, {
    base_version: wrongAttempt.version, answers: wrongAnswers,
  })
  assert.equal(graded.status, 'submitted')
  pin(wrongAttempt, Date.now() - 5 * 86_400_000)
  await bind(deferred, wrongAttempt, [wrongAttempt.questions[0].id])
  const deferredRow = await rowOf(deferred.id)
  assert.equal(deferredRow.override, 'defer')
  assert.equal(deferredRow.due, false)
  assert.ok(deferredRow.due_at >= until, 'newer evidence does not shorten the explicit deferral')
  assert.ok(!(await dueExport()).content.includes(deferred.id), 'the deferred item stays out of the due export')

  // Revoking the cited basis after a skip was already lifted must not resurrect
  // the skip: the goal becomes a review-source item, not hidden.
  const revoked = await request('POST', objectives, { title: '资料撤销' })
  await request('POST', `${queue}/${revoked.id}/skip`, {})
  await wait(5)
  const revokedAttempt = await submittedAttempt(request, book, quiz)
  pin(revokedAttempt, Date.now() - 5 * 86_400_000)
  await bind(revoked, revokedAttempt, [revokedAttempt.questions[0].id])
  assert.equal((await rowOf(revoked.id)).skipped, false, 'binding new evidence consumed the skip')
  const links = db.prepare('SELECT source_id FROM notebook_sources WHERE notebook_id=?').all(book.id)
  for (const { source_id: sourceId } of links) {
    db.prepare('DELETE FROM notebook_sources WHERE notebook_id=? AND source_id=?').run(book.id, sourceId)
  }
  const revokedRow = await rowOf(revoked.id)
  assert.equal(revokedRow.skipped, false, 'revoking the basis does not resurrect a consumed skip')
  assert.equal(revokedRow.state, 'not_assessed')
  assert.equal(revokedRow.next_action, 'review_source')
  assert.match(revokedRow.reason, /原文/)
  assert.equal(revokedRow.basis_stale, true)
  assert.equal(revokedRow.due, true)
  const revokedExport = await dueExport()
  assert.ok(revokedExport.content.includes(revoked.id), 'a stale basis stays in the due export')

  // Old decision rows stay readable while a read recomputes with the current
  // policy and appends at most one new decision row.
  const history = await request('POST', objectives, { title: '旧决策历史' })
  db.prepare('INSERT INTO review_decisions(id,notebook_id,objective_id,policy_version,state,next_action,due_at,reason,decided_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('legacy-decision', book.id, history.id, 0, 'legacy_state', 'legacy_action', 1, '旧策略原因', '2020-01-01T00:00:00.000Z')
  const historyRow = await rowOf(history.id)
  assert.notEqual(historyRow.state, 'legacy_state', 'the read recomputes with the current policy')
  assert.equal(historyRow.policy_version, 1)
  const historyRows = () => db.prepare('SELECT policy_version,state,reason FROM review_decisions WHERE objective_id=? ORDER BY decided_at,id').all(history.id)
  const firstRows = historyRows()
  assert.ok(firstRows.some(row => row.policy_version === 0 && row.reason === '旧策略原因'), 'the old policy row stays readable')
  assert.ok(firstRows.some(row => row.policy_version === 1 && row.state === historyRow.state), 'the recomputed decision is appended')
  await request('GET', queue)
  assert.equal(historyRows().length, firstRows.length, 'repeated reads append no duplicate decision')
})
