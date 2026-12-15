import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

test('T16-A: three cited cards resume at the second card with mastery, and both versions stay readable', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '学习卡片' })
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id,
      title: '亲和力测定',
      content: '亲和力需要实验测定，浓度为 42 mM。不能只靠结构预测。',
    })
    const cards = [
      { prompt: '如何判断结合？', answer: '需要实验测定', citation: '亲和力需要实验测定', source_id: source.id },
      { prompt: '浓度是多少？', answer: '42 mM', citation: '浓度为 42 mM', source_id: source.id },
      { prompt: '能否只靠预测？', answer: '不能', citation: '不能只靠结构预测', source_id: source.id },
    ]
    await assert.rejects(request('POST', `/api/notebooks/${book.id}/learning-decks`, {
      title: '不完整',
      cards: cards.slice(0, 2),
    }), /正好三张/)
    await assert.rejects(request('POST', `/api/notebooks/${book.id}/learning-decks`, {
      title: '无依据',
      cards: cards.map((card, index) => index === 1 ? { ...card, citation: '原文里没有这句话' } : card),
    }), /引文必须来自资料原文/)

    const deck = await request('POST', `/api/notebooks/${book.id}/learning-decks`, { title: '三张学习卡', cards })
    assert.equal(deck.cards.length, 3)
    assert.equal(deck.position, 1)
    assert.deepEqual(deck.cards.map(card => card.mastery), ['new', 'new', 'new'])
    assert.deepEqual(deck.cards.map(card => card.revision), [1, 1, 1])
    const sourceVersion = deck.cards[1].source_version_id
    assert.ok(sourceVersion)
    const version = await request('GET', `/api/source-versions/${sourceVersion}`)
    assert.equal(version.source_id, source.id)
    assert.equal(version.id, sourceVersion)
    const definition = await request('GET', `/api/learning-cards/${deck.cards[1].id}/revisions/1`)
    assert.equal(definition.answer, '42 mM')
    assert.equal(definition.citation, '浓度为 42 mM')
    assert.equal(definition.source_version_id, sourceVersion)

    await request('PATCH', `/api/learning-decks/${deck.id}`, { position: 2 })
    await request('PATCH', `/api/learning-decks/${deck.id}/cards/${deck.cards[0].id}`, { mastery: 'known' })
    await request('PATCH', `/api/learning-decks/${deck.id}/cards/${deck.cards[1].id}`, { mastery: 'review' })
    await app.core.stop()

    const reopened = await startCore(app.dataDir)
    try {
      const read = reopened.core.request.bind(reopened.core)
      const resumed = await read('GET', `/api/learning-decks/${deck.id}`)
      assert.equal(resumed.position, 2)
      assert.equal(resumed.cards[0].mastery, 'known')
      assert.equal(resumed.cards[1].mastery, 'review')
      assert.equal(resumed.cards[1].answer, '42 mM')
      assert.equal(resumed.cards[2].mastery, 'new')
      const edited = await read('PATCH', `/api/learning-decks/${deck.id}/cards/${deck.cards[1].id}`, { answer: '42 mmol/L，需重测' })
      assert.equal(edited.position, 2)
      assert.equal(edited.cards[1].revision, 2)
      assert.equal(edited.cards[1].mastery, 'review')
      assert.equal(edited.cards[1].source_version_id, sourceVersion)
      assert.equal(edited.cards[0].revision, 1)
      const first = await read('GET', `/api/learning-cards/${deck.cards[1].id}/revisions/1`)
      const second = await read('GET', `/api/learning-cards/${deck.cards[1].id}/revisions/2`)
      assert.equal(first.answer, '42 mM')
      assert.equal(second.answer, '42 mmol/L，需重测')
      assert.equal(first.source_version_id, sourceVersion)
      const still = await read('GET', `/api/source-versions/${sourceVersion}`)
      assert.equal(still.content_hash, version.content_hash)
      assert.equal(still.source_id, source.id)
    } finally { await reopened.cleanup() }
  } finally { await app.cleanup() }
})

// phase-3 review: progress, weak points, the daily plan and the journal are
// recomputed from committed rows on every read. No model is used by any of the
// projections below; the only dispatches are the seeded quiz and overview.
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const reviewKinds = ['single_choice', 'multiple_choice', 'fill_blank']
const DAY_MS = 24 * 60 * 60 * 1000
const iso = ms => new Date(ms).toISOString()

function reviewQuizReply(body) {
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

function reviewOverviewReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  assert.ok(dry && wet, 'the overview request carries both selected records')
  return JSON.stringify({ chapters: [
    { title: '干燥实验', body: '先确认测量对象和单位，再读干燥组的数值。', question: '干燥组的读数是多少？',
      citations: [{ ref: dry.ref, quote: dryQuote }], recommended: ['quiz'] },
    { title: '湿润实验', body: '比较两组之前先把单位统一。', question: '湿润组与干燥组的差是多少？',
      citations: [{ ref: wet.ref, quote: wetQuote }], recommended: ['quiz'] },
  ] })
}

const evidencePath = (book, objective) => `/api/notebooks/${book.id}/learning-objectives/${objective.id}/evidence`

function correctAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
}

async function submittedAttempt(request, book, quiz, answers = null) {
  const attempt = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
  const graded = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}/submit`, {
    base_version: attempt.version, answers: answers ?? correctAnswers(attempt),
  })
  assert.equal(graded.status, 'submitted')
  return attempt
}

async function reviewFixture(t) {
  const app = await startCore()
  const provider = await mockProvider({ reply(body) {
    const instruction = body.messages[0].content
    if (instruction.startsWith('Quiz generation.')) return reviewQuizReply(body)
    if (instruction.startsWith('Learning overview generation.')) return reviewOverviewReply(body)
    throw new Error('unexpected provider request: ' + instruction.slice(0, 60))
  } })
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: '进度投影测试', kind: 'openai', base_url: provider.base_url, chat_model: 'progress-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '学习进度投影' })
  const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
  const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
  const quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
    title: '响应时间复习测验', source_ids: [dry.id, wet.id], kinds: reviewKinds, question_count: 3, provider_id: model.id,
  }, 'quiz', 1)
  const overview = await publishedStudioJob(request, `/api/notebooks/${book.id}/learning-overviews`, {
    title: '响应时间阅读路线', chapter_count: 2, provider_id: model.id, source_ids: [dry.id, wet.id],
  }, 'learning_overview')
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  db.exec('PRAGMA busy_timeout = 10000')
  t.after(async () => { db.close(); await provider.close(); await app.cleanup() })
  return { app, request, book, dry, wet, quiz, overview, model, db, provider }
}

test('phase3-review: the progress projection counts reading and independent passes separately and is recomputable', { timeout: 40_000 }, async t => {
  const { request, book, dry, wet, quiz, overview, provider } = await reviewFixture(t)
  const dispatches = provider.calls.length
  const base = `/api/notebooks/${book.id}`
  const objective = await request('POST', `${base}/learning-objectives`, { title: '掌握响应时间' })
  const attempt = await submittedAttempt(request, book, quiz)
  const bound = await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  assert.equal(bound.created, 3)
  const [first] = overview.chapters
  const completed = await request('PATCH', `${base}/learning-overviews/${overview.id}/progress`, {
    base_version: overview.progress.version, chapter_id: first.id, action: 'complete', completed: true,
  })
  assert.equal(completed.completed_count, 1)

  const read = () => request('GET', `${base}/learning-progress`)
  const firstRead = await read()
  assert.equal(firstRead.policy_version, 1)
  assert.equal(firstRead.reading.completed_chapters, 1)
  assert.equal(firstRead.reading.total_chapters, 2)
  assert.equal(firstRead.items.length, 1)
  const item = firstRead.items[0]
  assert.equal(item.objective_id, objective.id)
  // Reading completion and the independent pass are separate counters.
  assert.deepEqual([item.reading.completed, item.reading.total], [1, 2])
  assert.equal(item.independent_pass.count, 3)
  assert.equal(item.independent_pass.state, 'developing')
  assert.deepEqual(item.independent_pass.attempt_ids, [attempt.id])
  assert.ok(item.reading.basis.every(entry => entry.source_ids.some(id => id === dry.id || id === wet.id)))
  assert.equal(item.latest_outcome.kind, 'independent')
  assert.equal(item.latest_outcome.attempt_id, attempt.id)
  assert.ok(item.latest_outcome.evidence_id)
  assert.equal(item.weak_points[0].kind, 'missing_independent')
  assert.equal(item.next_step.action, 'independent_check')
  assert.equal(item.next_step.quiz_id, quiz.id)
  assert.equal(item.next_step.attempt_id, attempt.id)
  // Same inputs produce the same projection (the read clock is not part of it).
  const second = await read()
  assert.deepEqual(second.items, firstRead.items)
  assert.deepEqual(second.reading, firstRead.reading)
  assert.equal(provider.calls.length, dispatches, 'the progress projection never calls a model')
})

test('phase3-review: a newer error moves the weak point and next step; removing or staling evidence updates the projection', { timeout: 40_000 }, async t => {
  const { request, book, dry, quiz, db } = await reviewFixture(t)
  const base = `/api/notebooks/${book.id}`
  const objective = await request('POST', `${base}/learning-objectives`, { title: '比较两组读数' })
  const good = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: good.id })
  const attempt = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
  const answers = attempt.questions.map(question => question.kind === 'single_choice'
    ? { question_id: question.id, selected_ids: [question.options[2].id] }
    : question.kind === 'multiple_choice'
      ? { question_id: question.id, selected_ids: [question.options[0].id] }
      : { question_id: question.id, text: '999 ms' })
  const graded = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}/submit`, {
    base_version: attempt.version, answers,
  })
  assert.equal(graded.status, 'submitted')
  // Bind only the dry-condition question: the three wrong rows of one
  // submission share its submission timestamp and tie-break by severity and
  // id, so binding the whole attempt would not name a unique weak point.
  await request('POST', evidencePath(book, objective), { attempt_id: attempt.id, question_ids: [attempt.questions[0].id] })

  const read = () => request('GET', `${base}/learning-progress`)
  const practicing = (await read()).items[0]
  assert.equal(practicing.independent_pass.state, 'needs_practice')
  assert.equal(practicing.independent_pass.count, 3, 'only the first correct attempt counts as independent')
  assert.equal(practicing.latest_outcome.kind, 'incorrect')
  assert.equal(practicing.latest_outcome.attempt_id, attempt.id)
  assert.equal(practicing.weak_points.length, 1)
  assert.equal(practicing.weak_points[0].kind, 'incorrect')
  assert.equal(practicing.weak_points[0].attempt_id, attempt.id)
  assert.ok(practicing.weak_points[0].evidence_id)
  assert.equal(practicing.weak_points[0].source_id, dry.id)
  assert.equal(practicing.next_step.action, 'review_source')
  assert.equal(practicing.next_step.source_id, dry.id)
  assert.equal(practicing.next_step.attempt_id, attempt.id)

  // Removing the wrong attempt drops its evidence and returns the first correct
  // attempt as the latest outcome.
  db.prepare('DELETE FROM objective_evidence WHERE objective_id=? AND attempt_id=?').run(objective.id, attempt.id)
  const removed = (await read()).items[0]
  assert.equal(removed.independent_pass.state, 'developing')
  assert.equal(removed.latest_outcome.kind, 'independent')
  assert.equal(removed.weak_points[0].kind, 'missing_independent')
  assert.equal(removed.next_step.action, 'independent_check')

  // Marking the remaining evidence stale (a newer quiz revision) removes it
  // from the current assessment without deleting history.
  db.prepare('UPDATE objective_evidence SET quiz_revision=999 WHERE objective_id=? AND attempt_id=?').run(objective.id, good.id)
  const stale = (await read()).items[0]
  assert.equal(stale.independent_pass.count, 0)
  assert.equal(stale.independent_pass.state, 'not_assessed')
  assert.equal(stale.latest_outcome, null)
  assert.equal(stale.weak_points[0].kind, 'missing_independent')
  assert.equal(stale.weak_points[0].evidence_id, null)
  assert.equal(stale.next_step.action, 'independent_check')
  assert.equal(stale.next_step.quiz_id, null)
})

test('phase3-review: the daily plan uses the explicit local day, keeps due instants stable and derives the journal skeleton', { timeout: 40_000 }, async t => {
  const { request, book, quiz, db } = await reviewFixture(t)
  const base = `/api/notebooks/${book.id}`
  const objective = await request('POST', `${base}/learning-objectives`, { title: '今日复习' })
  const attempt = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  // The activity lives inside the tested local day; the evidence's three-day
  // developing interval puts the due date three local days later, so the plan
  // for that later day is the one that carries the item.
  const east = 480
  const day = '2026-12-15'
  const dueDay = '2026-12-18'
  const dayStart = Date.parse(`${day}T00:00:00.000Z`) - east * 60_000
  const dueDayStart = Date.parse(`${dueDay}T00:00:00.000Z`) - east * 60_000
  db.prepare('UPDATE learning_objective_revisions SET created_at=? WHERE objective_id=?').run(iso(dayStart - 1000), objective.id)
  db.prepare('UPDATE objective_evidence SET created_at=? WHERE objective_id=? AND attempt_id=?').run(iso(dayStart + 100), objective.id, attempt.id)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(dayStart + 400), attempt.id)

  const planD = await request('GET', `${base}/learning-plan/${dueDay}/${east}`)
  assert.equal(planD.policy_version, 1)
  assert.equal(planD.day, dueDay)
  assert.equal(planD.tz_offset_minutes, east)
  assert.equal(planD.day_start_ms, dueDayStart)
  assert.equal(planD.day_end_ms, dueDayStart + DAY_MS)
  assert.equal(planD.due_count, 1)
  assert.equal(planD.due[0].objective_id, objective.id)
  assert.ok(planD.due[0].due_at < planD.day_end_ms)
  assert.equal(planD.due[0].due, planD.due[0].due_at <= planD.now_ms, 'the due flag is still relative to the server clock')
  assert.equal(planD.due[0].next_step.quiz_id, quiz.id)
  assert.equal(planD.weak_point_count, 1)
  assert.equal(planD.weak_points[0].objective_id, objective.id)
  assert.equal(planD.next_action.action, 'independent_check')
  // The local window moves with the timezone; the due instant does not.
  const west = await request('GET', `${base}/learning-plan/${dueDay}/-300`)
  assert.equal(west.day_start_ms, Date.parse(`${dueDay}T00:00:00.000Z`) + 300 * 60_000)
  assert.deepEqual(west.due.map(entry => entry.due_at), planD.due.map(entry => entry.due_at))
  const again = await request('GET', `${base}/learning-plan/${dueDay}/${east}`)
  assert.deepEqual(again.due, planD.due, 'repeated reads keep the same due instants')
  assert.deepEqual(again.next_action, planD.next_action)
  // On the activity day itself the item is not yet due, but the weak point and
  // the suggested next action are already visible.
  const beforeDue = await request('GET', `${base}/learning-plan/${day}/${east}`)
  assert.equal(beforeDue.due_count, 0)
  assert.equal(beforeDue.weak_point_count, 1)
  assert.equal(beforeDue.next_action.action, 'independent_check')

  // The journal preview is derived from the day's activity and is not persisted
  // until generate/save runs.
  const preview = await request('GET', `${base}/learning-journal/${day}/${east}`)
  assert.equal(preview.exists, false)
  assert.equal(preview.user_edited, false)
  assert.equal(preview.body, preview.generated_body)
  assert.match(preview.generated_body, /学习日志/)
  assert.match(preview.generated_body, /今日活动/)
  assert.match(preview.generated_body, /- 提交作答 1 份/)
  assert.match(preview.generated_body, /- 绑定目标证据 3 条/)
  assert.match(preview.generated_body, /- 到期复习 0 项/)
  assert.match(preview.generated_body, /- 薄弱点 1 项/)
  assert.match(preview.generated_body, /- 下次起点：独立检验 今日复习/)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key LIKE 'learning.journal.v1:%'").get().n, 0, 'reading a preview never persists')
})

test('phase3-review: the journal is editable, idempotent, duplicate-free and survives a restart', { timeout: 40_000 }, async t => {
  const { app, request, book, dry, quiz, db } = await reviewFixture(t)
  const base = `/api/notebooks/${book.id}`
  const east = -new Date().getTimezoneOffset()
  const day = new Date(Date.now() + east * 60_000).toISOString().slice(0, 10)
  const dayBefore = new Date(Date.now() + east * 60_000 - DAY_MS).toISOString().slice(0, 10)
  // Seed activity inside the selected local day: one card grade, one submitted
  // and bound attempt, and one note.
  const objective = await request('POST', `${base}/learning-objectives`, { title: '今日目标' })
  const attempt = await submittedAttempt(request, book, quiz)
  await request('POST', evidencePath(book, objective), { attempt_id: attempt.id })
  const deck = await request('POST', `${base}/learning-decks`, { title: '今日卡片', cards: ['甲', '乙', '丙'].map(prompt => ({
    prompt, answer: '80 ms', citation: dryQuote, source_id: dry.id,
  })) })
  const rated = await request('POST', `/api/learning-cards/${deck.cards[0].id}/review-events`, { grade: 'known', request_id: 'journal-seed-1' })
  assert.equal(rated.idempotent, false)
  await request('POST', '/api/notes', { notebook_id: book.id, title: '今日笔记', content: '单位换算需要复核。' })

  const readDay = () => request('GET', `${base}/learning-journal/${day}/${east}`)
  const generate = () => request('POST', `${base}/learning-journal/${day}/${east}/generate`, {})
  const preview = await readDay()
  assert.match(preview.generated_body, /卡片评分 1 次/)
  assert.match(preview.generated_body, /提交作答 1 份/)
  assert.match(preview.generated_body, /绑定目标证据 3 条/)
  assert.match(preview.generated_body, /保存笔记 1 条/)

  const generated = await generate()
  assert.equal(generated.exists, true)
  assert.equal(generated.user_edited, false)
  assert.equal(generated.idempotent, false)
  assert.equal(await generate().then(entry => entry.idempotent), true)
  assert.deepEqual((await readDay()).body, generated.body)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key LIKE 'learning.journal.v1:%'").get().n, 1, 'one entry per day')

  const saved = await request('PUT', `${base}/learning-journal/${day}/${east}`, { body: '我今天弄清了干燥组的单位。' })
  assert.equal(saved.body, '我今天弄清了干燥组的单位。')
  assert.equal(saved.user_edited, true)
  const regenerated = await generate()
  assert.equal(regenerated.body, saved.body, 'regeneration never overwrites a user edit')
  assert.equal(regenerated.user_edited, true)
  assert.equal(regenerated.idempotent, true)
  const rejected = await request('PUT', `${base}/learning-journal/${day}/${east}`, { body: '' }).then(() => null, error => error)
  assert.ok(rejected && [400, 422].includes(rejected.status), 'an empty journal body is refused')

  const old = await request('POST', `${base}/learning-journal/${dayBefore}/${east}/generate`, {})
  assert.match(old.generated_body, /学习日志/)
  const list = await request('GET', `${base}/learning-journal`)
  assert.equal(list.entries.length, 2)
  assert.equal(list.entries[0].day, day)
  assert.equal(list.entries[0].body, saved.body)
  assert.equal(list.entries[1].day, dayBefore, 'older entries stay readable')

  await request('POST', `${base}/learning-journal/${day}/${east}/generate`, {})
  assert.equal((await request('GET', `${base}/learning-journal`)).entries.length, 2, 'regeneration never duplicates an entry')

  // A real restart keeps the edited day readable and regeneration stays
  // duplicate-free.
  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const read = resumed.core.request.bind(resumed.core)
    const afterRestart = await read('GET', `${base}/learning-journal/${day}/${east}`)
    assert.equal(afterRestart.body, saved.body)
    assert.equal(afterRestart.user_edited, true)
    assert.equal(afterRestart.generated_body, generated.generated_body)
    const regeneratedAfterRestart = await read('POST', `${base}/learning-journal/${day}/${east}/generate`, {})
    assert.equal(regeneratedAfterRestart.body, saved.body)
    assert.equal(regeneratedAfterRestart.idempotent, true)
    const afterList = await read('GET', `${base}/learning-journal`)
    assert.equal(afterList.entries.length, 2, 'restart and regeneration keep exactly two entries')
    assert.equal(afterList.entries.find(entry => entry.day === day).body, saved.body)
  } finally { await resumed.cleanup() }
})

test('phase3-review: the pending-review ICS export is deterministic and URL-free', { timeout: 40_000 }, async t => {
  const { request, book, db } = await reviewFixture(t)
  const base = `/api/notebooks/${book.id}`
  const due = await request('POST', `${base}/learning-objectives`, { title: '已到期目标' })
  const future = await request('POST', `${base}/learning-objectives`, { title: '未来目标' })
  db.prepare('UPDATE learning_objective_revisions SET created_at=? WHERE objective_id=?').run(iso(Date.now() - DAY_MS), due.id)
  db.prepare('UPDATE learning_objective_revisions SET created_at=? WHERE objective_id=?').run(iso(Date.now() + 30 * DAY_MS), future.id)

  const first = await request('GET', `${base}/review-queue/export`)
  assert.equal(first.policy_version, 1)
  assert.equal(first.item_count, 1)
  assert.match(first.filename, /\.ics$/)
  assert.match(first.content, /BEGIN:VCALENDAR/)
  assert.match(first.content, /END:VCALENDAR/)
  assert.ok(first.content.includes(`UID:review-${due.id}@open-notebook`))
  assert.ok(!first.content.includes(future.id), 'a not-yet-due objective is not exported')
  assert.match(first.content, /DTSTART:\d{8}T\d{6}Z/)
  assert.ok(!/(https?:\/\/)|(^|\r\n)ORGANIZER/m.test(first.content), 'the export carries no network reference')
  const second = await request('GET', `${base}/review-queue/export`)
  assert.equal(second.content, first.content, 'a repeated export is byte-identical')
  const uids = first.content.match(/UID:[^\r\n]+/g)
  assert.equal(new Set(uids).size, uids.length, 'each item keeps one stable UID')
})
