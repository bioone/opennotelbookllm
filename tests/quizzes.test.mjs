import assert from 'node:assert/strict'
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
