// R3-T18 follow-up (joint R4-T14): counterexamples from the 2026-12-16 review
// promoted to a formal, user-path test. Both cases run through the real
// quiz/attempt/objective HTTP path with a local mock provider and a disposable
// SQLite database, and assert that a changed carrier or a reworded question is
// never sold as new learning evidence:
//
//   a) the same fact transcribed into a second source record: identical cited
//      content is one context, so the second answer is a review, not migration;
//   b) the same record asked with a different prompt family: still one context,
//      so two independent corrects a day apart stay "developing" and the hold
//      names the shared original text;
//   c) a genuinely new cited record with a new prompt family still demonstrates
//      once retained across a day — the legitimate control that must not be
//      blocked by the stricter rule.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const DAY_MS = 24 * 3_600_000
const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const quote = '甲站在干燥条件下的延迟为 80 ms。'
const original = '甲站在干燥条件下的延迟是多少？'
const reworded = '干燥时，甲站记录到了多长的延迟？'
const otherQuote = '丙站在真空条件下的延迟为 160 ms。'
const otherPrompt = '真空条件下的延迟是多少？'
const rewordToken = '[[REWORD]]'
const otherToken = '[[OTHER]]'

const quizBase = book => `/api/notebooks/${book.id}/quizzes`
const objectiveBase = book => `/api/notebooks/${book.id}/learning-objectives`

// One mock provider serves both excerpt sets; each question cites the single
// matching record so the cited content is what the rubric can group by.
function quizReply(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  const evidence = input.evidence ?? []
  const other = evidence.find(item => item.excerpt.includes(otherToken))
  if (other) {
    const point = { ref: other.ref, quote: otherQuote }
    return JSON.stringify({ questions: [
      { kind: 'single_choice', prompt: otherPrompt, options: ['160 ms', '80 ms', '0 ms'], correct_option_indexes: [0], hint: '先找条件。', explanation: '丙站对应 160 ms。', citations: [point] },
      { kind: 'multiple_choice', prompt: '丙站记录包含哪些条件？', options: ['丙站', '真空', '干燥'], correct_option_indexes: [0, 1], hint: '查看记录。', explanation: '丙站与真空条件。', citations: [point] },
      { kind: 'fill_blank', prompt: '写出丙站延迟的毫秒数。', options: [], accepted_answers: ['160'], hint: '查看记录。', explanation: '160 ms。', citations: [point] },
    ] })
  }
  const item = evidence.find(entry => entry.excerpt.includes(quote))
  assert.ok(item, 'the dry-record request carries the excerpt')
  const prompt = item.excerpt.includes(rewordToken) ? reworded : original
  const citation = [{ ref: item.ref, quote }]
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt, options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0], hint: '看记录。', explanation: '甲站记录为 80 ms。', citations: citation },
    { kind: 'multiple_choice', prompt: '材料描述了哪些属性？', options: ['甲站', '干燥', '乙站'], correct_option_indexes: [0, 1], hint: '看测量环境。', explanation: '甲站和干燥条件。', citations: citation },
    { kind: 'fill_blank', prompt: '用数字写出甲站读数，单位为毫秒。', options: [], accepted_answers: ['80'], hint: '核对甲站。', explanation: '干燥读数为 80。', citations: citation },
  ] })
}

async function setup(t) {
  const app = await startCore()
  const provider = await mockProvider({ reply: quizReply })
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: 'R3-T18 迁移反例', kind: 'openai', base_url: provider.base_url, chat_model: 'r3-t18-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '迁移反例本' })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 10_000 })
  t.after(async () => { db.close(); await provider.close(); await app.cleanup() })
  return { app, request, book, model, db }
}

const addSource = (request, book, title, content) =>
  request('POST', '/api/sources', { notebook_id: book.id, title, content, kind: 'text' })

async function solveOne(request, book, model, sourceId, atMs, promptOverride = null) {
  const quiz = await publishedStudioJob(request, quizBase(book), {
    title: `测验 ${promptOverride ?? original}`, source_ids: [sourceId],
    kinds, question_count: 3, provider_id: model.id,
  }, 'quiz', 1)
  const attemptPath = `${quizBase(book)}/${quiz.id}/attempts`
  const attempt = await request('POST', attemptPath, {})
  const question = attempt.questions.find(item => item.kind === 'single_choice')
  assert.equal(question.prompt, promptOverride ?? original)
  const graded = await request('POST', `${attemptPath}/${attempt.id}/submit`, {
    base_version: attempt.version,
    answers: [{ question_id: question.id, selected_ids: [question.options[0].id] }],
  })
  assert.equal(graded.result.correct, 1)
  return attempt
}

const bind = (request, book, objective, attempt) => request('POST', `${objectiveBase(book)}/${objective.id}/evidence`, { attempt_id: attempt.id })
const detail = (request, book, objective) => request('GET', `${objectiveBase(book)}/${objective.id}`)

test('R3-T18(a): a transcription of the same record is a review, never transfer', { timeout: 40_000 }, async t => {
  const { request, book, model, db } = await setup(t)
  const first = await addSource(request, book, '现场记录', `${quote}档案整理人甲。`)
  const second = await addSource(request, book, '同一测量的转录件', `${quote}这份文本转录了同一条甲站记录。`)
  assert.notEqual(first.id, second.id)
  const firstAttempt = await solveOne(request, book, model, first.id, 0)
  const secondAttempt = await solveOne(request, book, model, second.id, 25 * 3_600_000)
  const objective = await request('POST', objectiveBase(book), { title: '转录件不算迁移' })
  await bind(request, book, objective, firstAttempt)
  await bind(request, book, objective, secondAttempt)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(T0).toISOString(), firstAttempt.id)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(T0 + 25 * 3_600_000).toISOString(), secondAttempt.id)

  const page = await detail(request, book, objective)
  const transfer = page.state_v2.dimensions.find(item => item.dimension === 'transfer')
  assert.equal(transfer.trusted_count, 0, 'a second carrier of the same record is not a new situation')
  assert.notEqual(page.state_v2.promotion.state, 'demonstrated')
  assert.equal(page.state_v2.promotion.pair, null)
  assert.ok(
    page.state_v2.promotion.held.some(reason => /原文|题族/.test(reason)),
    `the hold names the shared record or family: ${JSON.stringify(page.state_v2.promotion.held)}`,
  )
})

test('R3-T18(b): a reworded question about the same record stays developing', { timeout: 40_000 }, async t => {
  const { request, book, model, db } = await setup(t)
  const source = await addSource(request, book, '现场记录', `${quote}档案整理人甲。`)
  const rewordedSource = await addSource(request, book, '同一记录的另一种问法', `${quote}${rewordToken}同一份原始记录。`)
  const firstAttempt = await solveOne(request, book, model, source.id, 0)
  const secondAttempt = await solveOne(request, book, model, rewordedSource.id, 25 * 3_600_000, reworded)
  const objective = await request('POST', objectiveBase(book), { title: '改写不算掌握' })
  await bind(request, book, objective, firstAttempt)
  await bind(request, book, objective, secondAttempt)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(T0).toISOString(), firstAttempt.id)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(T0 + 25 * 3_600_000).toISOString(), secondAttempt.id)

  const page = await detail(request, book, objective)
  assert.notEqual(page.state_v2.promotion.state, 'demonstrated', 'rephrasing one record is not mastery')
  assert.equal(page.state_v2.promotion.pair, null)
  const transfer = page.state_v2.dimensions.find(item => item.dimension === 'transfer')
  assert.equal(transfer.trusted_count, 0)
  const recall = page.state_v2.dimensions.find(item => item.dimension === 'recall')
  assert.ok(recall.trusted_count >= 1, 'the recall evidence is still recorded')
  assert.ok(
    page.state_v2.promotion.held.some(reason => /原文/.test(reason)),
    `the hold names the shared original: ${JSON.stringify(page.state_v2.promotion.held)}`,
  )
})

test('R3-T18(c): a genuinely new record with a new prompt still demonstrates across a day', { timeout: 40_000 }, async t => {
  const { request, book, model, db } = await setup(t)
  const source = await addSource(request, book, '现场记录', `${quote}档案整理人甲。`)
  const other = await addSource(request, book, '丙站记录', `${otherQuote}${otherToken}采样点独立。`)
  const firstAttempt = await solveOne(request, book, model, source.id, 0)
  const secondAttempt = await solveOne(request, book, model, other.id, 25 * 3_600_000, otherPrompt)
  const objective = await request('POST', objectiveBase(book), { title: '新的原文才算新情境' })
  await bind(request, book, objective, firstAttempt)
  await bind(request, book, objective, secondAttempt)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(T0).toISOString(), firstAttempt.id)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(T0 + 25 * 3_600_000).toISOString(), secondAttempt.id)

  const page = await detail(request, book, objective)
  assert.equal(page.state_v2.promotion.state, 'demonstrated', 'new cited content retained across a day is the legitimate control')
  const pair = page.state_v2.promotion.pair
  assert.ok(pair)
  assert.equal(pair.context_changed, true)
  const transfer = page.state_v2.dimensions.find(item => item.dimension === 'transfer')
  assert.ok(transfer.trusted_count >= 1, 'the new-content check is visible in the transfer dimension')
  assert.ok(pair.gap_ms >= DAY_MS)
})

test('R3-T19: a different citation boundary on the same fact is consolidation, while a new condition still transfers', { timeout: 60_000 }, async t => {
  const quote = '甲站在干燥条件下的延迟是 80 ms。'
  const originalPrompt = '干燥条件下甲站延迟多少毫秒？'
  const altPrompt = '请给出甲站干燥时的延迟读数。'
  const otherQuote = '丙站在真空条件下的延迟是 160 ms。'
  const otherPrompt = '真空条件下的延迟是多少？'
  const app = await startCore()
  let requestedQuote = ''
  let promptText = ''
  const provider = await mockProvider({ reply: body => {
    const input = JSON.parse(body.messages.at(-1).content)
    const excerpt = input.evidence.find(item => item.excerpt.includes(requestedQuote))
    assert.ok(excerpt)
    const citation = [{ ref: excerpt.ref, quote: requestedQuote }]
    if (requestedQuote === otherQuote) {
      return JSON.stringify({ questions: [
        { kind: 'single_choice', prompt: otherPrompt, options: ['160 ms', '80 ms', '0 ms'], correct_option_indexes: [0], explanation: '丙站对应 160 ms。', hint: '先找条件。', citations: citation },
        { kind: 'multiple_choice', prompt: '丙站记录包含哪些条件？', options: ['丙站', '真空', '干燥'], correct_option_indexes: [0, 1], explanation: '丙站与真空条件。', hint: '查看记录。', citations: citation },
        { kind: 'fill_blank', prompt: '写出丙站延迟的毫秒数。', options: [], accepted_answers: ['160'], explanation: '160 ms。', hint: '查看记录。', citations: citation },
      ] })
    }
    return JSON.stringify({ questions: [
      { kind: 'single_choice', prompt: promptText, options: ['80 ms', '60 ms', '40 ms'], correct_option_indexes: [0], explanation: '甲站为 80 ms。', hint: '看甲站。', citations: citation },
      { kind: 'multiple_choice', prompt: '资料描述哪些条件？', options: ['甲站', '干燥', '丙站'], correct_option_indexes: [0, 1], explanation: '甲站和干燥。', hint: '读资料。', citations: citation },
      { kind: 'fill_blank', prompt: '填写甲站延时的毫秒数。', options: [], accepted_answers: ['80'], explanation: '原文 80。', hint: '看延时。', citations: citation },
    ] })
  } })
  let db
  try {
    const request = app.core.request.bind(app.core)
    const model = await request('POST', '/api/providers', {
      name: 'R3-T19 引文边界', kind: 'openai', base_url: provider.base_url, chat_model: 'r3-t19-fixture', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: '引文边界本' })
    const source = await addSource(request, book, '唯一测量', `${quote}此条为同一份记录。`)
    const other = await addSource(request, book, '丙站测量', `${otherQuote}采样点独立。`)
    db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 10_000 })
    const base = `/api/notebooks/${book.id}`
    const pin = (attempt, at) => db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(new Date(at).toISOString(), attempt.id)
    async function solve(title, wording, excerpt, sourceId, atMs) {
      promptText = wording
      requestedQuote = excerpt
      const quiz = await publishedStudioJob(request, `${base}/quizzes`, {
        title, source_ids: [sourceId], kinds, question_count: 3, provider_id: model.id,
      }, 'quiz', 1)
      const attempts = `${base}/quizzes/${quiz.id}/attempts`
      const attempt = await request('POST', attempts, {})
      const question = attempt.questions.find(item => item.kind === 'single_choice')
      assert.equal(question.prompt, wording)
      const graded = await request('POST', `${attempts}/${attempt.id}/submit`, {
        base_version: attempt.version,
        answers: [{ question_id: question.id, selected_ids: [question.options[0].id] }],
      })
      assert.equal(graded.result.correct, 1)
      pin(attempt, atMs)
      return { attempt, questionId: question.id }
    }
    async function assess(title, second) {
      const objective = await request('POST', `${base}/learning-objectives`, { title })
      for (const item of [first, second]) {
        await request('POST', `${base}/learning-objectives/${objective.id}/evidence`, {
          attempt_id: item.attempt.id, question_ids: [item.questionId],
        })
      }
      const page = await request('GET', `${base}/learning-objectives/${objective.id}`)
      assert.equal(page.evidence.length, 2)
      const transfer = page.state_v2.dimensions.find(item => item.dimension === 'transfer')
      return {
        state: page.state_v2.promotion.state,
        pair: page.state_v2.promotion.pair,
        held: page.state_v2.promotion.held,
        transfer: transfer.trusted_count,
        contexts: page.evidence.map(row => row.context),
        concepts: page.state_v2.concepts.map(concept => concept.context),
      }
    }
    const first = await solve('原题', originalPrompt, quote, source.id, T0)
    const variants = {
      punctuation: await solve('去句号', altPrompt, quote.slice(0, -1), source.id, T0 + 25 * 3_600_000),
      extended: await solve('多引一句', altPrompt, quote.slice(0, -1) + '。此条为同一份记录。', source.id, T0 + 25 * 3_600_000),
      paraphrase: await solve('改写', altPrompt, quote, source.id, T0 + 25 * 3_600_000),
      newCondition: await solve('新条件', otherPrompt, otherQuote, other.id, T0 + 25 * 3_600_000),
    }
    for (const [name, variant] of Object.entries(variants)) {
      const result = await assess(`引文边界 ${name}`, variant)
      if (name === 'newCondition') {
        assert.equal(result.state, 'demonstrated', `a new condition still demonstrates (${name})`)
        assert.ok(result.pair)
        assert.equal(result.pair.context_changed, true)
        assert.equal(result.pair.family_changed, true)
        assert.ok(result.transfer >= 1)
        assert.notEqual(result.contexts[0], result.contexts[1])
      } else {
        assert.notEqual(result.state, 'demonstrated', `${name} must not demonstrate`)
        assert.equal(result.pair, null)
        assert.equal(result.transfer, 0, `${name} is consolidation, not transfer`)
        assert.ok(result.held.some(reason => /原文|巩固|条件/.test(reason)), `the hold explains consolidation: ${JSON.stringify(result.held)}`)
        assert.ok(result.contexts[0] && result.contexts[0] === result.contexts[1], `${name} shares one situation basis`)
        assert.ok(result.concepts.every(context => context === result.contexts[0]), `${name} concepts read the same situation basis`)
      }
    }
  } finally {
    db?.close()
    try { await provider.close() } finally { await app.cleanup() }
  }
})
