import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const base = book => `/api/notebooks/${book.id}/quizzes`
const quizPath = (book, quiz) => `${base(book)}/${quiz.id}`
const attemptPath = (book, quiz, attempt) => `${quizPath(book, quiz)}/attempts/${attempt.id}`
const citationPath = (book, quiz, attempt, question) =>
  `${attemptPath(book, quiz, attempt)}/questions/${question.id}/citations/1/resolve`

const wrongBase = book => `/api/notebooks/${book.id}/wrong-answers`
const notePath = (book, attempt, question) =>
  `${wrongBase(book)}/${attempt.id}/questions/${question.id}/note`
const helpPath = (book, quiz, attempt) => `${attemptPath(book, quiz, attempt)}/help`
const practiceBody = (attempt, questionIds) => ({ re_practice: { attempt_id: attempt.id, question_ids: questionIds } })

function quizReply(body, revision = 1) {
  assert(body.messages[0].content.startsWith('Quiz generation.'))
  const input = JSON.parse(body.messages.at(-1).content)
  assert.equal(input.title, '响应时间测验')
  assert.equal(input.question_count, 3)
  assert.deepEqual(new Set(input.kinds), new Set(kinds))
  assert(!JSON.stringify(input).includes('UNSELECTED_RAW'))
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  assert(dry && wet, 'the teacher receives excerpts from both selected sources')
  const dryEvidence = { ref: dry.ref, quote: dryQuote }
  const wetEvidence = { ref: wet.ref, quote: wetQuote }
  return JSON.stringify({
    questions: [
      {
        kind: 'single_choice',
        prompt: revision === 1 ? '干燥条件下的读数是多少？' : '湿润条件下的读数是多少？',
        hint: '先辨认实验条件。',
        options: ['80 ms', '120 ms', '160 ms'],
        correct_option_indexes: [revision === 1 ? 0 : 1],
        explanation: revision === 1 ? '干燥条件对应记录 A。' : '湿润条件对应记录 B。',
        citations: [revision === 1 ? dryEvidence : wetEvidence],
      },
      {
        kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两个记录的条件。',
        options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'],
        correct_option_indexes: [0, 1], explanation: '两组记录分别说明了干燥与湿润。',
        citations: [dryEvidence, wetEvidence],
      },
      {
        kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B 的中位响应时间。',
        options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组的原始记录。',
        citations: [wetEvidence],
      },
    ],
  })
}

async function setup(t, reply = quizReply) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Quiz fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'quiz-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '响应实验' })
  const other = await request('POST', '/api/notebooks', { name: '外部笔记本' })
  const create = (nb, title, content) =>
    request('POST', '/api/sources', { notebook_id: nb.id, title, kind: 'text', content })
  const dry = await create(book, '干燥记录', `🧪 ${dryQuote}实验对象一致。`)
  const wet = await create(book, '湿润记录', `${wetQuote}温度有独立记录。`)
  await create(book, '没有选择的记录', 'UNSELECTED_RAW 是本内未选择的文字。')
  const foreign = await create(other, '其他资料', 'UNSELECTED_RAW 属于另一本笔记本。')
  const body = { title: '响应时间测验', source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: connection.id }
  return { app, provider, request, book, other, dry, wet, foreign, body }
}

test('R3-T13/T29: quiz tasks publish and meter only the revision they generated', async t => {
  const { request, book, body, provider } = await setup(t)
  const quiz = await publishedStudioJob(request, base(book), body, 'quiz', 1)
  const { title, ...options } = body
  const regenerated = await publishedStudioJob(request, `${quizPath(book, quiz)}/regenerate`,
    { ...options, base_revision: quiz.revision, focus: '比较实验条件' }, 'quiz', 2)
  assert.equal(regenerated.title, title)
  assert.equal(regenerated.id, quiz.id)
  assert.equal(provider.calls.length, 2)
})

function assertNoKey(attempt) {
  assert.equal(attempt.status, 'answering')
  assert.equal(Object.hasOwn(attempt, 'result'), false)
  assert.equal(attempt.correct, undefined)
  const forbidden = ['accepted_answers', 'correct_option_ids', 'explanation', 'citations']
  for (const question of attempt.questions) {
    for (const key of forbidden) assert.equal(Object.hasOwn(question, key), false, `premature question field: ${key}`)
    assert(question.options.every(option => !Object.hasOwn(option, 'correct')))
  }
}

test('Studio quizzes grade three formats against the attempted revision and retain scoped source feedback', { timeout: 35_000 }, async t => {
  let teacherRevision = 1
  const { app, provider, request, book, other, dry, foreign, body } = await setup(t, prompt => quizReply(prompt, teacherRevision))
  await assert.rejects(request('POST', base(book), { ...body, source_ids: [dry.id, foreign.id] }),
    error => [400, 404].includes(error.status))
  assert.equal(provider.calls.length, 0)

  const quiz = await request('POST', base(book), body)
  assert.equal(quiz.revision, 1)
  assert.equal(quiz.context_plan.focus, body.title)
  assert.equal(quiz.context_plan.partial, false)
  assert.equal(quiz.question_count, 3)
  const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(workspace.quizzes[0].id, quiz.id)
  assert.deepEqual(await request('GET', base(other)), [])
  await assert.rejects(request('GET', quizPath(other, quiz)), error => error.status === 404)

  const started = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  const duplicateStart = await request('POST', `${quizPath(book, quiz)}/attempts`, {})
  assert.equal(duplicateStart.id, started.id)
  assertNoKey(started)
  const questions = Object.fromEntries(started.questions.map(q => [q.kind, q]))
  assert.deepEqual(new Set(Object.keys(questions)), new Set(kinds))
  const single = questions.single_choice
  const multi = questions.multiple_choice
  const blank = questions.fill_blank
  const answers = [
    { question_id: single.id, selected_ids: [single.options[1].id] },
    { question_id: multi.id, selected_ids: [multi.options[1].id, multi.options[0].id] },
    { question_id: blank.id, text: '  120   MS  ' },
  ]
  await assert.rejects(request('GET', citationPath(book, quiz, started, single)),
    error => [404, 409].includes(error.status))
  await assert.rejects(request('PATCH', attemptPath(book, quiz, started), {
    base_version: started.version, answers: [{ question_id: single.id, selected_ids: [multi.options[0].id] }],
  }), error => error.status === 400)
  const draft = await request('PATCH', attemptPath(book, quiz, started), { base_version: started.version, answers: answers.slice(0, 2) })
  assert.equal(draft.answered, 2)
  assertNoKey(draft)
  await assert.rejects(request('PATCH', attemptPath(book, quiz, started), { base_version: started.version, answers: [] }),
    error => error.status === 409)

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const reopened = resumed.core.request.bind(resumed.core)
    const saved = await reopened('GET', attemptPath(book, quiz, started))
    assertNoKey(saved)
    assert.deepEqual(saved.answers, draft.answers)
    teacherRevision = 2
    const { title, ...parameters } = body
    const regenerated = await reopened('POST', `${quizPath(book, quiz)}/regenerate`, { ...parameters, focus: '湿润条件实验', base_revision: quiz.revision })
    assert.equal(regenerated.revision, 2)
    assert.equal(regenerated.context_plan.focus, '湿润条件实验')
    assert.deepEqual((await reopened('GET', quizPath(book, quiz))).context_plan, regenerated.context_plan)
    const old = await reopened('GET', attemptPath(book, quiz, started))
    assert.equal(old.revision, 1)
    assert.equal(old.questions[0].prompt, '干燥条件下的读数是多少？')

    const submitPath = `${attemptPath(book, quiz, started)}/submit`
    const graded = await reopened('POST', submitPath, { base_version: old.version, answers })
    assert.deepEqual([graded.status, graded.revision, graded.correct, graded.total], ['submitted', 1, 2, 3])
    const feedback = Object.fromEntries(graded.result.feedback.map(item => [item.question_id, item]))
    assert.equal(feedback[single.id].correct, false)
    assert.deepEqual(feedback[single.id].correct_option_ids, [single.options[0].id])
    assert.equal(feedback[single.id].explanation, '干燥条件对应记录 A。')
    assert.equal(feedback[single.id].citations[0].content, dryQuote)
    assert.equal(feedback[multi.id].correct, true)
    assert.equal(feedback[blank.id].correct, true)
    const alternateOrder = answers.map(a => a.question_id === multi.id ? { ...a, selected_ids: [...a.selected_ids].reverse() } : a)
    const replayed = await reopened('POST', submitPath, { base_version: old.version, answers: alternateOrder })
    assert.deepEqual(replayed.result, graded.result)
    await assert.rejects(reopened('POST', submitPath, { base_version: old.version, answers: answers.slice(1) }),
      error => error.status === 409)
    const citation = await reopened('GET', citationPath(book, quiz, started, single))
    assert.equal(citation.citation.content, dryQuote)
    assert.equal(citation.open_current, true)
    await assert.rejects(reopened('GET', citationPath(other, quiz, started, single)), error => error.status === 404)

    const fresh = await reopened('POST', `${quizPath(book, quiz)}/attempts`, {})
    assert.equal(fresh.revision, 2)
    assert.notEqual(fresh.id, started.id)
    assert.equal(fresh.questions[0].prompt, '湿润条件下的读数是多少？')
    assertNoKey(fresh)
    const freshBlank = fresh.questions.find(question => question.kind === 'fill_blank')
    const nextDraft = await reopened('PATCH', attemptPath(book, quiz, fresh), {
      base_version: fresh.version, answers: [{ question_id: freshBlank.id, text: '待核对的试答' }],
    })
    assertNoKey(nextDraft)
    assert.equal(nextDraft.answered, 1)
    const bundle = await reopened('GET', `/api/notebooks/${book.id}/export`)
    assert.equal(bundle.version, 12)
    assert.equal(bundle.quizzes.length, 1)
    const clean = await startCore()
    try {
      const restore = clean.core.request.bind(clean.core)
      const restoredBook = await restore('POST', '/api/import', { bundle })
      const [summary] = await restore('GET', base(restoredBook))
      assert.notEqual(summary.id, quiz.id)
      const copied = await restore('GET', quizPath(restoredBook, summary))
      const savedAttempt = copied.attempts.find(item => item.status === 'submitted')
      const beforeSubmit = copied.attempts.find(item => item.status === 'answering')
      assert.notEqual(savedAttempt.id, started.id)
      const historical = await restore('GET', attemptPath(restoredBook, copied, savedAttempt))
      assert.deepEqual([historical.revision, historical.result.correct, historical.result.total], [1, 2, 3])
      const restoredDraft = await restore('GET', attemptPath(restoredBook, copied, beforeSubmit))
      assertNoKey(restoredDraft)
      assert.equal(restoredDraft.answers[0].text, '待核对的试答')
      const newRef = await restore('GET', citationPath(restoredBook, copied, savedAttempt, historical.questions[0]))
      assert.equal(newRef.citation.content, dryQuote)
      assert.notEqual(newRef.citation.source_id, dry.id)
      assert.equal(newRef.open_current, true)
      const mismatchedScore = structuredClone(bundle)
      mismatchedScore.quizzes[0].attempts.find(item => item.status === 'submitted').correct = 3
      await assert.rejects(restore('POST', '/api/import', { bundle: mismatchedScore }), error => error.status === 400)
      assert.equal((await restore('GET', '/api/notebooks')).length, 1, 'invalid grading evidence rolls the entire restore back')
    } finally { await clean.cleanup() }

    await reopened('DELETE', `/api/notebooks/${book.id}/sources/${dry.id}`)
    const detached = await reopened('GET', citationPath(book, quiz, started, single))
    assert.deepEqual([detached.open_current, detached.open_version], [false, false])
    assert.equal(detached.citation.content, dryQuote)
    assert.deepEqual((await reopened('GET', attemptPath(book, quiz, started))).result, graded.result)
  } finally { await resumed.cleanup() }
})

test('quiz generation rejects an invalid key and an unsupported quotation before publication', { timeout: 20_000 }, async t => {
  let breakKey = true
  const { request, book, body } = await setup(t, prompt => {
    const answer = JSON.parse(quizReply(prompt))
    if (breakKey) answer.questions[0].correct_option_indexes = [3]
    else answer.questions[0].citations[0].quote = 'UNSELECTED_RAW'
    return JSON.stringify(answer)
  })
  await assert.rejects(request('POST', base(book), body), error => [400, 502].includes(error.status))
  breakKey = false
  await assert.rejects(request('POST', base(book), body), error => [400, 502].includes(error.status))
  assert.deepEqual(await request('GET', base(book)), [])
})

test('quiz publication rechecks the selected associations after generation', { timeout: 20_000 }, async t => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, book, dry, body } = await setup(t, async prompt => {
    const answer = quizReply(prompt)
    arrived.resolve()
    await release.promise
    return answer
  })
  const pending = request('POST', base(book), body).then(result => ({ result }), error => ({ error }))
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false })
      .then(() => assert.fail('quiz teacher did not receive the request'))])
    const link = `/api/notebooks/${book.id}/sources/${dry.id}`
    await request('DELETE', link)
    await request('POST', link, {})
  } finally { release.resolve() }
  assert.equal((await pending).error?.status, 409)
  assert.deepEqual(await request('GET', base(book)), [])
})

test('phase3-quiz: wrong answers are collected once per attempt and question, notes stay editable, and help steps are separate records', { timeout: 35_000 }, async t => {
  const { request, book, other, dry, body } = await setup(t)
  const quiz = await request('POST', base(book), body)
  const attempts = `${quizPath(book, quiz)}/attempts`
  const started = await request('POST', attempts, {})
  const questions = Object.fromEntries(started.questions.map(q => [q.kind, q]))
  const single = questions.single_choice
  const multi = questions.multiple_choice
  const blank = questions.fill_blank
  const answers = [
    { question_id: single.id, selected_ids: [single.options[1].id] },
    { question_id: multi.id, selected_ids: [multi.options[1].id, multi.options[0].id] },
    { question_id: blank.id, text: '120 ms' },
  ]

  // An unsubmitted draft with a wrong answer is never a collected error, and it
  // must not appear in another notebook either.
  const draft = await request('PATCH', attemptPath(book, quiz, started), { base_version: started.version, answers: answers.slice(0, 1) })
  assert.deepEqual((await request('GET', wrongBase(book))).entries, [])
  assert.deepEqual((await request('GET', wrongBase(other))).entries, [])

  // Progressive steps: the hint is public, the key evidence and the worked
  // reasoning come back only after the server records the reveal, once each.
  const hint = await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'hint' })
  assert.deepEqual([hint.kind, hint.recorded], ['hint', true])
  const evidence = await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'evidence' })
  assert.equal(evidence.recorded, true)
  assert.equal(evidence.evidence[0].content, dryQuote)
  assert.equal(evidence.evidence[0].source_title, '干燥记录')
  assert.equal(JSON.stringify(evidence).includes('干燥条件对应记录 A。'), false, 'the evidence step never carries the worked reasoning')
  const reasoning = await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'reasoning' })
  assert.equal(reasoning.recorded, true)
  assert.equal(reasoning.explanation, '干燥条件对应记录 A。')
  assert.equal((await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'answer' })).recorded, true)
  assert.equal((await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'evidence' })).recorded, false)
  await assert.rejects(request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'solution' }), error => error.status === 400)

  // Submitting grades every question; only the incorrect single-choice one is
  // collected, and the correct questions never are.
  const graded = await request('POST', `${attemptPath(book, quiz, started)}/submit`, { base_version: draft.version, answers })
  assert.equal(graded.result.correct, 2)
  const first = await request('GET', wrongBase(book))
  assert.equal(first.entries.length, 1)
  const [entry] = first.entries
  assert.deepEqual(
    { attempt_id: entry.attempt_id, quiz_id: entry.quiz_id, quiz_title: entry.quiz_title, revision: entry.revision, question_id: entry.question_id, question_index: entry.question_index, kind: entry.kind },
    { attempt_id: started.id, quiz_id: quiz.id, quiz_title: '响应时间测验', revision: 1, question_id: single.id, question_index: 1, kind: 'single_choice' })
  assert.equal(entry.prompt, single.prompt)
  assert.deepEqual(entry.original_answer, { answered: true, text: '120 ms' })
  assert.deepEqual(entry.correct_answer, ['80 ms'])
  assert.equal(entry.explanation, '干燥条件对应记录 A。')
  assert.equal(entry.citations[0].content, dryQuote)
  assert.equal(entry.citations[0].source_id, dry.id)
  assert.equal(typeof entry.graded_at, 'string')
  assert.deepEqual(entry.resolution, { state: 'unresolved', evidence: null })
  assert.deepEqual(entry.help.steps.map(step => step.kind), ['hint', 'evidence', 'reasoning', 'answer'])
  assert.equal(entry.help.hint_used, true)
  assert.equal(entry.help.answer_used, true)
  assert.equal(entry.note, null)
  assert.equal(entry.note_updated_at, null)

  // Re-reading never duplicates, and replaying the exact submission is stable.
  assert.deepEqual(await request('GET', wrongBase(book)), first)
  const replayed = await request('POST', `${attemptPath(book, quiz, started)}/submit`, { base_version: draft.version, answers })
  assert.deepEqual(replayed.result, graded.result)
  assert.deepEqual(await request('GET', wrongBase(book)), first)

  // The note is editable without touching the original answers, and only a
  // collected error accepts one.
  const saved = await request('PUT', notePath(book, started, single), { note: '把干燥条件看成了湿润。' })
  assert.equal(saved.note, '把干燥条件看成了湿润。')
  assert.equal(typeof saved.note_updated_at, 'string')
  assert.equal((await request('GET', wrongBase(book))).entries[0].note, '把干燥条件看成了湿润。')
  await request('PUT', notePath(book, started, single), { note: '干燥与湿润条件看反了。' })
  assert.equal((await request('GET', wrongBase(book))).entries[0].note, '干燥与湿润条件看反了。')
  assert.equal((await request('PUT', notePath(book, started, single), { note: '' })).note, null)
  await request('PUT', notePath(book, started, single), { note: '条件看反了。' })
  assert.deepEqual((await request('GET', attemptPath(book, quiz, started))).answers, graded.answers)
  await assert.rejects(request('PUT', notePath(book, started, multi), { note: '不是错题' }), error => [400, 404].includes(error.status))
  await assert.rejects(request('PUT', `/api/notebooks/${other.id}/wrong-answers/${started.id}/questions/${single.id}/note`, { note: 'x' }), error => [400, 404].includes(error.status))
  await assert.rejects(request('PUT', notePath(book, started, single), { note: 'x'.repeat(501) }), error => error.status === 400)
})

test('phase3-quiz: re-practice keeps the original attempt, an independent pass resolves without self-rating, and two windows cannot double-collect', { timeout: 35_000 }, async t => {
  const { request, book, dry, body } = await setup(t)
  const quiz = await request('POST', base(book), body)
  const attempts = `${quizPath(book, quiz)}/attempts`
  const started = await request('POST', attempts, {})
  const questions = Object.fromEntries(started.questions.map(q => [q.kind, q]))
  const single = questions.single_choice
  const multi = questions.multiple_choice
  const blank = questions.fill_blank
  const right = [
    { question_id: single.id, selected_ids: [single.options[0].id] },
    { question_id: multi.id, selected_ids: [multi.options[1].id, multi.options[0].id] },
    { question_id: blank.id, text: '120 毫秒' },
  ]
  const wrong = [{ question_id: single.id, selected_ids: [single.options[1].id] }]
  const wrongAll = [wrong[0], right[1], right[2]]
  const graded = await request('POST', `${attemptPath(book, quiz, started)}/submit`, { base_version: started.version, answers: wrongAll })
  assert.equal(graded.result.correct, 2)
  const before = await request('GET', wrongBase(book))
  assert.equal(before.entries.length, 1)

  // A manual 熟练 click and a known self-rating are not quiz evidence: the book
  // and the attempt are byte-for-byte unchanged by them.
  const deck = await request('POST', `/api/notebooks/${book.id}/learning-decks`, {
    title: '错题卡片',
    cards: [1, 2, 3].map(index => ({ prompt: `卡片 ${index}`, answer: '80 ms', citation: dryQuote, source_id: dry.id })),
  })
  const cardId = deck.cards[0].id
  await request('PATCH', `/api/learning-decks/${deck.id}/cards/${cardId}`, { mastery: 'known' })
  await request('POST', `/api/learning-cards/${cardId}/review-events`, { request_id: 'phase3-quiz-self-rating', grade: 'known' })
  assert.deepEqual(await request('GET', wrongBase(book)), before)
  assert.equal((await request('GET', attemptPath(book, quiz, started))).answers.length, 3)

  // 再练一次 starts a clearly-labeled attempt that keeps the collected keys;
  // two windows asking at once get the same one attempt.
  const practice = await request('POST', attempts, practiceBody(started, [single.id]))
  assert.equal(practice.status, 'answering')
  assert.notEqual(practice.id, started.id)
  assert.deepEqual(practice.practice.question_ids, [single.id])
  assert.equal(practice.practice.source_attempt_id, started.id)
  const [windowA, windowB] = await Promise.all([
    request('POST', attempts, practiceBody(started, [single.id])),
    request('POST', attempts, practiceBody(started, [single.id])),
  ])
  assert.equal(windowA.id, practice.id)
  assert.equal(windowB.id, practice.id)
  assert.equal((await request('GET', quizPath(book, quiz))).attempts.filter(item => item.status === 'answering').length, 1)

  // A hinted pass is recorded as help, but it is not an independent pass.
  await request('POST', helpPath(book, quiz, practice), { question_id: single.id, kind: 'hint' })
  const assisted = await request('POST', `${attemptPath(book, quiz, practice)}/submit`, { base_version: practice.version, answers: right })
  assert.equal(assisted.result.correct, 3)
  const afterAssisted = await request('GET', wrongBase(book))
  const [assistedEntry] = afterAssisted.entries
  assert.equal(assistedEntry.attempt_id, started.id)
  assert.equal(assistedEntry.resolution.state, 'unresolved', 'a hint-assisted answer never resolves the original error')
  const assistedRetry = assistedEntry.retries.find(item => item.attempt_id === practice.id)
  assert.deepEqual({ correct: assistedRetry.correct, help_used: assistedRetry.help_used }, { correct: true, help_used: true })
  assert.deepEqual(assistedRetry.answer, { answered: true, text: '80 ms' })
  assert.deepEqual(assistedEntry.original_answer, { answered: true, text: '120 ms' })

  // The same question answered again without help is the independent pass that
  // resolves the entry while the original record stays untouched.
  const independent = await request('POST', attempts, practiceBody(started, [single.id]))
  await request('POST', `${attemptPath(book, quiz, independent)}/submit`, { base_version: independent.version, answers: right })
  const afterIndependent = await request('GET', wrongBase(book))
  const resolved = afterIndependent.entries.find(item => item.attempt_id === started.id && item.question_id === single.id)
  assert.equal(resolved.resolution.state, 'resolved_independent')
  assert.equal(resolved.resolution.evidence.attempt_id, independent.id)
  assert.equal(resolved.original_answer.text, '120 ms')
  assert.equal(resolved.correct_answer[0], '80 ms')
  assert.deepEqual((await request('GET', attemptPath(book, quiz, started))).answers, graded.answers)

  // Two windows replaying the same submission cannot collect twice.
  const again = await request('POST', attempts, practiceBody(started, [single.id]))
  const replay = [
    request('POST', `${attemptPath(book, quiz, again)}/submit`, { base_version: again.version, answers: wrongAll }),
    request('POST', `${attemptPath(book, quiz, again)}/submit`, { base_version: again.version, answers: wrongAll }),
  ].map(promise => promise.then(value => ({ value }), error => ({ error })))
  const outcomes = await Promise.all(replay)
  assert.ok(outcomes.some(outcome => outcome.value), 'one window submits')
  const total = await request('GET', wrongBase(book))
  const collected = total.entries.filter(item => item.attempt_id === again.id && item.question_id === single.id)
  assert.equal(collected.length, 1, 'the retry is collected once per attempt and question, never twice')
  assert.equal(total.entries.filter(item => item.attempt_id === started.id).length, 1)
  assert.deepEqual((await request('GET', wrongBase(book))).entries.map(item => item.attempt_id), total.entries.map(item => item.attempt_id))

  // Once the quiz is regenerated, the collected keys belong to an old revision;
  // the retry refuses instead of drilling different questions under the same id.
  const { title, ...parameters } = body
  await request('POST', `${quizPath(book, quiz)}/regenerate`, { ...parameters, base_revision: quiz.revision })
  await assert.rejects(request('POST', attempts, practiceBody(started, [single.id])), error => error.status === 409)
})

test('phase3-quiz: the wrong-answer note and the re-practice scope survive export and restore', { timeout: 35_000 }, async t => {
  const { request, book, body } = await setup(t)
  const quiz = await request('POST', base(book), body)
  const attempts = `${quizPath(book, quiz)}/attempts`
  const started = await request('POST', attempts, {})
  const questions = Object.fromEntries(started.questions.map(q => [q.kind, q]))
  const single = questions.single_choice
  await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'hint' })
  await request('POST', helpPath(book, quiz, started), { question_id: single.id, kind: 'evidence' })
  const answers = started.questions.map(q => q.kind === 'fill_blank'
    ? { question_id: q.id, text: '120 ms' }
    : { question_id: q.id, selected_ids: q.kind === 'single_choice' ? [q.options[1].id] : [q.options[1].id, q.options[0].id] })
  await request('POST', `${attemptPath(book, quiz, started)}/submit`, { base_version: started.version, answers })
  await request('PUT', notePath(book, started, single), { note: '条件看反了。' })
  const practice = await request('POST', attempts, practiceBody(started, [single.id]))
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 12)
  const clean = await startCore()
  try {
    const restore = clean.core.request.bind(clean.core)
    const restoredBook = await restore('POST', '/api/import', { bundle })
    const [summary] = await restore('GET', base(restoredBook))
    const detail = await restore('GET', `${base(restoredBook)}/${summary.id}`)
    assert.equal(detail.attempts.length, 2)
    const restoredPractice = detail.attempts.find(item => item.status === 'answering')
    const restoredSubmitted = detail.attempts.find(item => item.status === 'submitted')
    const practiceDetail = await restore('GET', `${base(restoredBook)}/${summary.id}/attempts/${restoredPractice.id}`)
    assert.deepEqual(practiceDetail.practice.question_ids, [single.id])
    assert.equal(practiceDetail.practice.source_attempt_id, restoredSubmitted.id, 'the scope points at the restored source attempt')
    assert.notEqual(practiceDetail.practice.source_attempt_id, started.id)
    const restored = await restore('GET', wrongBase(restoredBook))
    assert.equal(restored.entries.length, 1)
    assert.equal(restored.entries[0].note, '条件看反了。')
    assert.equal(restored.entries[0].attempt_id, restoredSubmitted.id)
    assert.deepEqual(restored.entries[0].original_answer, { answered: true, text: '120 ms' })
    assert.deepEqual(restored.entries[0].help.steps.map(step => step.kind), ['hint', 'evidence'])
    assert.deepEqual(await restore('GET', wrongBase(restoredBook)), restored)

    // The restored help history still separates a hinted attempt from an
    // independent pass, and that pass resolves the restored entry.
    const restoredAnswers = practiceDetail.questions.map(q => q.kind === 'fill_blank'
      ? { question_id: q.id, text: '120 ms' }
      : { question_id: q.id, selected_ids: q.kind === 'single_choice' ? [q.options[0].id] : [q.options[1].id, q.options[0].id] })
    const submitted = await restore('POST', `${base(restoredBook)}/${summary.id}/attempts/${restoredPractice.id}/submit`,
      { base_version: practiceDetail.version, answers: restoredAnswers })
    assert.equal(submitted.result.correct, 3)
    const resolved = await restore('GET', wrongBase(restoredBook))
    assert.equal(resolved.entries[0].resolution.state, 'resolved_independent')
    assert.equal(resolved.entries[0].resolution.evidence.attempt_id, restoredPractice.id)
    assert.equal(resolved.entries[0].note, '条件看反了。')
    assert.equal(practice.status, 'answering')
  } finally { await clean.cleanup() }
})


test('phase3-quiz: deleting a notebook removes only its own wrong-answer rows and help records', { timeout: 60_000 }, async t => {
  const { app, request, book, other, body } = await setup(t)
  // The sibling notebook needs its own quiz from its own sources, so both sides
  // have the same kinds of rows to compare after one of them is deleted.
  const siblingDry = await request('POST', '/api/sources', { notebook_id: other.id, title: '姊妹干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
  const siblingWet = await request('POST', '/api/sources', { notebook_id: other.id, title: '姊妹湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
  const quizA = await request('POST', base(book), body)
  const quizB = await request('POST', base(other), { ...body, source_ids: [siblingDry.id, siblingWet.id] })
  assert.notEqual(quizA.id, quizB.id)

  const collect = async (notebook, quiz) => {
    const attempts = `${base(notebook)}/${quiz.id}/attempts`
    const started = await request('POST', attempts, {})
    const single = started.questions.find(q => q.kind === 'single_choice')
    await request('POST', helpPath(notebook, quiz, started), { question_id: single.id, kind: 'hint' })
    const answers = started.questions.map(q => q.kind === 'fill_blank'
      ? { question_id: q.id, text: '120 ms' }
      : { question_id: q.id, selected_ids: q.kind === 'single_choice' ? [q.options[1].id] : [q.options[1].id, q.options[0].id] })
    const graded = await request('POST', `${attemptPath(notebook, quiz, started)}/submit`, { base_version: started.version, answers })
    assert.equal(graded.result.correct, 2)
    await request('POST', attempts, practiceBody(started, [single.id]))
    return { started, single }
  }
  const a = await collect(book, quizA)
  const b = await collect(other, quizB)
  await request('PUT', notePath(book, a.started, a.single), { note: 'A-NOTE-UNIQUE-2471' })
  await request('PUT', notePath(other, b.started, b.single), { note: 'B-NOTE-UNIQUE-9153' })

  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    // Rows whose owner no longer exists can never be proven owned: they must be
    // reported separately and left alone by the deletion.
    const orphanNote = 'quiz.error_note.v1:gone-attempt:gone-question'
    const orphanPractice = 'quiz.practice.v1:gone-quiz:gone-attempt'
    db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?)')
      .run(orphanNote, JSON.stringify({ note: 'orphan', updated_at: 't' }))
    db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?)')
      .run(orphanPractice, JSON.stringify({ source_attempt_id: 'gone-attempt', question_ids: ['gone-question'], created_at: 't' }))
    db.prepare('INSERT INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES(?,?,?,?)')
      .run('gone-attempt', 'gone-question', 'hint', 't')

    const settings = () => db.prepare('SELECT key,value FROM app_settings ORDER BY key').all()
    const helpRows = () => db.prepare('SELECT attempt_id,question_id,kind,created_at FROM quiz_attempt_help ORDER BY attempt_id,kind').all()
    const before = settings()
    const helpBefore = helpRows()

    const preview = await request('GET', `/api/notebooks/${book.id}/delete-preview?include=learning`)
    const cleanup = preview.learning_cleanup
    assert.equal(cleanup.quizzes, 1)
    assert.equal(cleanup.attempts, 2, 'the submitted attempt and its re-practice draft both count')
    assert.equal(cleanup.wrong_answer_notes, 1)
    assert.equal(cleanup.practice_scopes, 1)
    assert.equal(cleanup.help_rows, 1)
    assert.equal(cleanup.orphan_candidates.wrong_answer_notes, 1)
    assert.equal(cleanup.orphan_candidates.practice_scopes, 1)
    assert.equal(cleanup.orphan_candidates.help_rows, 1)

    const deleted = await request('DELETE', `/api/notebooks/${book.id}`)
    assert.equal(deleted.cleanup.wrong_answer_notes, 1)
    assert.equal(deleted.cleanup.practice_scopes, 1)
    assert.equal(deleted.cleanup.help_rows, 1)
    await assert.rejects(request('GET', wrongBase(book)), error => error.status === 404)
    await assert.rejects(request('GET', base(book)), error => error.status === 404)

    const after = settings()
    assert.equal(after.filter(row => row.key.includes(a.started.id) || row.key.includes(quizA.id)).length, 0,
      'no wrong-answer row of the deleted notebook may survive')
    assert.deepEqual(after.filter(row => row.key === orphanNote), before.filter(row => row.key === orphanNote),
      'the unprovable orphan note is never deleted')
    assert.deepEqual(after.filter(row => row.key === orphanPractice), before.filter(row => row.key === orphanPractice))
    const siblingKeysBefore = before.filter(row => row.key.includes(b.started.id) || row.key.includes(quizB.id))
    const siblingKeysAfter = after.filter(row => row.key.includes(b.started.id) || row.key.includes(quizB.id))
    assert.deepEqual(siblingKeysAfter, siblingKeysBefore, 'the sibling note and practice scope are byte-identical')

    const helpAfter = helpRows()
    assert.equal(helpAfter.filter(row => row.attempt_id === a.started.id).length, 0,
      'the help record is purged with its attempt')
    assert.deepEqual(helpAfter.filter(row => row.attempt_id === b.started.id),
      helpBefore.filter(row => row.attempt_id === b.started.id), 'the sibling help record is unchanged')
    assert.deepEqual(helpAfter.filter(row => row.attempt_id === 'gone-attempt'),
      helpBefore.filter(row => row.attempt_id === 'gone-attempt'), 'the unprovable help row is never deleted')

    const survived = await request('GET', wrongBase(other))
    assert.equal(survived.entries.length, 1)
    assert.equal(survived.entries[0].note, 'B-NOTE-UNIQUE-9153')
    const siblingDetail = await request('GET', `${base(other)}/${quizB.id}`)
    assert.equal(siblingDetail.attempts.length, 2)
    const leftover = await request('GET', `/api/notebooks/${other.id}/delete-preview?include=learning`)
    assert.equal(leftover.learning_cleanup.orphan_candidates.wrong_answer_notes, 1)
    assert.equal(leftover.learning_cleanup.orphan_candidates.practice_scopes, 1)
    assert.equal(leftover.learning_cleanup.orphan_candidates.help_rows, 1)
  } finally { db.close() }
})
