import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const dryQuote = '干燥条件下，装置的稳定时间是 80 ms。'
const wetQuote = '湿润条件下，装置的稳定时间是 120 ms。'
const title = '稳定时间学习路线'
const focus = '比较两个实验条件和单位'
const base = book => `/api/notebooks/${book.id}/learning-overviews`
const detailPath = (book, guide) => `${base(book)}/${guide.id}`
const citationPath = (book, guide, chapter, label = 1) =>
  `${detailPath(book, guide)}/chapters/${chapter.id}/citations/${label}/resolve`

function evidenceFrom(body) {
  const input = JSON.parse(body.messages.at(-1).content)
  assert(!JSON.stringify(input).includes('UNSELECTED_OVERVIEW'))
  const dry = input.evidence.find(item => item.excerpt.includes(dryQuote))
  const wet = input.evidence.find(item => item.excerpt.includes(wetQuote))
  assert(dry && wet, 'the model receives excerpts from both selected records')
  return { input, dry: { ref: dry.ref, quote: dryQuote }, wet: { ref: wet.ref, quote: wetQuote } }
}

function overviewReply(body) {
  assert(body.messages[0].content.startsWith('Learning overview generation.'))
  const { input, dry, wet } = evidenceFrom(body)
  assert.equal(input.title, title)
  assert.equal(input.focus, focus)
  assert.equal(input.chapter_count, 2)
  return {
    chapters: [
      { title: '干燥实验', body: '先确认测量对象和单位。\n\n干燥组的稳定时间为 80 ms。',
        question: '干燥条件下的时间是在何处记录的？', citations: [dry],
        recommended: ['mind_map', 'flashcards'] },
      { title: '湿润实验', body: '湿润组的稳定时间为 120 ms。比较时先保持单位一致。',
        question: '湿润组与干燥组相差多少？', citations: [wet], recommended: ['quiz'] },
    ],
  }
}

async function setup(t, reply = body => JSON.stringify(overviewReply(body))) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Learning overview fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'learning-overview-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '稳定时间实验' })
  const other = await request('POST', '/api/notebooks', { name: '独立工作笔记本' })
  const create = (nb, sourceTitle, content) =>
    request('POST', '/api/sources', { notebook_id: nb.id, title: sourceTitle, kind: 'text', content })
  const dry = await create(book, '干燥记录', `🧪 ${dryQuote}各组使用同一装置。`)
  const wet = await create(book, '湿润记录', `${wetQuote}实验者保留了原始设置。`)
  await create(book, '未选记录', 'UNSELECTED_OVERVIEW 是已关联但未选的材料。')
  const foreign = await create(other, '外部记录', `${dryQuote}此文本属于另一本。`)
  const parameters = { title, focus, chapter_count: 2, provider_id: connection.id, source_ids: [dry.id, wet.id] }
  return { app, request, provider, book, other, dry, wet, foreign, parameters }
}

function change(request, book, overview, chapter, operation) {
  return request('PATCH', `${detailPath(book, overview)}/progress`, {
    base_version: overview.progress.version, chapter_id: chapter.id, ...operation,
  })
}

function studioReply(body) {
  if (body.messages[0].content.startsWith('Learning overview generation.')) return JSON.stringify(overviewReply(body))
  const { dry, wet } = evidenceFrom(body)
  if (body.messages[0].content.startsWith('Mind map generation.')) {
    return JSON.stringify({
      title: '稳定图', summary: '', citations: [], children: [
        { title: '读数', summary: '两种条件', citations: [dry, wet], children: [] },
      ],
    })
  }
  assert(body.messages[0].content.startsWith('Quiz generation.'))
  return JSON.stringify({
    questions: [
      { kind: 'single_choice', prompt: '湿润组的时间？', hint: '查记录中的数字。',
        options: ['80 ms', '120 ms'], correct_option_indexes: [1], explanation: '湿润记录给出 120 ms。', citations: [wet] },
      { kind: 'single_choice', prompt: '干燥组的时间？', hint: '确认实验条件。',
        options: ['80 ms', '120 ms'], correct_option_indexes: [0], explanation: '干燥记录给出 80 ms。', citations: [dry] },
      { kind: 'single_choice', prompt: '哪个数字来自湿润实验？', hint: '对照不同实验的记录。',
        options: ['120 ms', '80 ms'], correct_option_indexes: [0], explanation: '湿润实验为前一项。', citations: [wet] },
    ],
  })
}

function createDeck(request, book, source, citation) {
  return request('POST', `/api/notebooks/${book.id}/learning-decks`, {
    title: '稳定时间学习卡',
    cards: ['条件', '数值', '单位'].map(prompt => ({ prompt, answer: '80 ms', citation, source_id: source.id })),
  })
}

test('R3-T13/T29: a learning overview has one durable task and one dispatch', async t => {
  const { request, book, parameters, provider } = await setup(t)
  const overview = await publishedStudioJob(request, base(book), parameters, 'learning_overview')
  assert.equal(overview.chapters.length, 2)
  assert.equal(provider.calls.length, 1)
})

test('R3-T11: focus reaches the middle of a long source and reports only sent excerpts', { timeout: 35_000 }, async t => {
  const marker = '催化阈值为 731 kPa'
  const second = '样本活性为 61%'
  let captured
  let wrongQuote = false
  const { request, book, parameters, wet, provider: server } = await setup(t, body => {
    captured = body
    const { evidence } = JSON.parse(body.messages.at(-1).content)
    const chapters = evidence.slice(0, 2).map(({ ref, excerpt }, i) => ({
      title: i ? '检查' : '引入', body: '请对照实际送达的资料。', recommended: ['quiz'],
      citations: [{ ref, quote: !i && wrongQuote ? '第 10 章' :
        [marker, second, wetQuote].find(value => excerpt.includes(value)) ?? excerpt }],
    }))
    return JSON.stringify({ chapters })
  })
  const pages = Array.from({ length: 20 }, (_, i) => ({
    page: i + 1,
    text: `第 ${i + 1} 章 ${'实验记录。'.repeat(150)}${i === 9 ? marker : i === 14 ? second : '常规检查'}。记录 ${i + 1}`,
  }))
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '试验档案', kind: 'pdf', pages })
  for (const [window, page, text, goal] of [
    [4096, 10, marker, '解释第 10 章催化阈值'],
    [8192, 15, second, '分析样本活性'],
    [131072, 10, marker, '解释催化阈值'],
  ]) {
    const provider = await request('POST', '/api/providers', {
      name: `Studio ${window}`, kind: 'openai', base_url: server.base_url,
      chat_model: 'learning-overview-fixture', source_chat_context_tokens: window,
    })
    const payload = { ...parameters, focus: goal, source_ids: [source.id, wet.id], provider_id: provider.id }
    const overview = await request('POST', base(book), payload)
    const { evidence } = JSON.parse(captured.messages.at(-1).content)
    assert.equal(evidence[0].page, page, 'the requested page precedes positional samples')
    assert.ok(evidence[0].excerpt.includes(text), 'a hit beyond the first 500 characters must reach the model')
    assert.ok(evidence[1].excerpt.includes(wetQuote))
    const plan = overview.context_plan
    assert.equal(plan.focus, goal)
    assert.equal(plan.window, window)
    assert.ok(plan.output_reserve > 0 && plan.output_reserve + plan.request_estimate <= window)
    assert.equal(plan.request_estimate, captured.messages.reduce((n, m) => n + Buffer.byteLength(m.content) + 8, 0))
    assert.deepEqual(plan.sent.map(item => [item.ref, item.excerpt_hash, item.end_char - item.start_char]),
      evidence.map(item => [item.ref, createHash('sha256').update(item.excerpt).digest('hex'), [...item.excerpt].length]))
    assert.equal(plan.partial, true, 'seeing one excerpt per page is not the same as reading all the text')
    const [long, short] = plan.sources
    assert.equal(long.total_pages, 20)
    assert.equal(long.total_chunks, 20)
    const actual = evidence.filter(e => e.page != null).map(e => e.page).sort((a, b) => a - b)
    assert.deepEqual(long.sent_pages, actual)
    assert.equal(long.sent_chunks, actual.length)
    assert.equal(long.clipped_chunks, actual.length)
    assert.equal(short.sent_chunks, 1)
    assert.deepEqual(long.unread_page_ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)),
      pages.map(p => p.page).filter(number => !actual.includes(number)))
    assert.ok(window === 131072 ? actual.length === 20 : actual.length < 20)
    assert.ok(!JSON.stringify(plan).includes(marker), 'coverage metadata never echoes the body')
    const reopened = await request('GET', detailPath(book, overview))
    assert.deepEqual(reopened.context_plan, plan)
    const citation = overview.chapters[0].citations[0]
    assert.equal(citation.page, page)
    assert.equal(citation.excerpt_anchor.start_char, pages[page - 1].text.indexOf(text))
    assert.equal((await request('GET', citationPath(book, overview, overview.chapters[0]))).open_current, true)
    if (window === 4096) {
      assert.ok(pages[9].text.includes('第 10 章') && !evidence[0].excerpt.includes('第 10 章'))
      wrongQuote = true
      await assert.rejects(request('POST', base(book), payload), error => [400, 502].includes(error.status))
      wrongQuote = false
    }
  }
})

test('Studio learning overview resumes a cited chapter and keeps completion and activity links notebook-scoped', { timeout: 35_000 }, async t => {
  const { app, request, provider, book, other, dry, foreign, parameters } = await setup(t)
  const rejected = await request('POST', base(book), { ...parameters, source_ids: [dry.id, foreign.id] })
    .then(() => null, error => error)
  assert([400, 404].includes(rejected?.status))
  assert.equal(provider.calls.length, 0)

  const overview = await request('POST', base(book), parameters)
  const [first, second] = overview.chapters
  assert.notEqual(first.id, second.id)
  assert.equal(overview.chapter_count, 2)
  assert.equal(overview.completed_count, 0)
  assert.deepEqual(overview.progress, { version: 1, current_chapter_id: first.id, completed_chapter_ids: [], activities: [] })
  assert.deepEqual(first.recommended, ['mind_map', 'flashcards'])
  assert.equal(first.citations[0].content, dryQuote)
  const current = await request('GET', citationPath(book, overview, first))
  assert.equal(current.open_current, true)
  assert.equal(current.citation.source_id, dry.id)
  await assert.rejects(request('GET', citationPath(book, overview, first, 2)), error => error.status === 404)
  await assert.rejects(request('GET', citationPath(other, overview, first)), error => error.status === 404)
  await assert.rejects(request('GET', detailPath(other, overview)), error => error.status === 404)
  assert.deepEqual(await request('GET', base(other)), [])
  const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(workspace.learning_overviews[0].id, overview.id)

  const foreignDeck = await createDeck(request, other, foreign, dryQuote)
  await assert.rejects(change(request, book, overview, first, {
    action: 'attach', kind: 'flashcards', artifact_id: foreignDeck.id,
  }), error => [400, 404].includes(error.status))
  const deck = await createDeck(request, book, dry, dryQuote)
  await assert.rejects(change(request, book, overview, second, {
    action: 'attach', kind: 'flashcards', artifact_id: deck.id,
  }), error => error.status === 400)
  const attached = await change(request, book, overview, first, {
    action: 'attach', kind: 'flashcards', artifact_id: deck.id,
  })
  await assert.rejects(change(request, book, overview, first, {
    action: 'complete', completed: true,
  }), error => error.status === 409)
  const completed = await change(request, book, attached, first, { action: 'complete', completed: true })
  const moved = await change(request, book, completed, second, { action: 'visit' })
  assert.equal(moved.completed_count, 1)
  assert.deepEqual(moved.progress.completed_chapter_ids, [first.id])
  assert.deepEqual(moved.progress.activities, [{ chapter_id: first.id, kind: 'flashcards', artifact_id: deck.id }])
  assert.equal(moved.progress.current_chapter_id, second.id)

  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    assert.deepEqual(await read('GET', detailPath(book, overview)), moved)
    const secondCitation = await read('GET', citationPath(book, overview, second))
    assert.equal(secondCitation.citation.content, wetQuote)
    await read('DELETE', `/api/notebooks/${book.id}/sources/${dry.id}`)
    const archived = await read('GET', citationPath(book, overview, first))
    assert.equal(archived.open_current, false)
    assert.equal(archived.open_version, false)
    assert.equal(archived.citation.content, dryQuote)
    const detached = await change(read, book, moved, first, { action: 'detach', kind: 'flashcards' })
    assert.equal(detached.progress.activities.length, 0)
    assert.equal((await read('GET', `/api/learning-decks/${deck.id}`)).id, deck.id)
  } finally { await reopened.cleanup() }
})

test('v13 copies the overview, selected activities, original card revisions and study progress', { timeout: 35_000 }, async t => {
  const { request, book, dry, parameters } = await setup(t, studioReply)
  const overview = await request('POST', base(book), parameters)
  const [first, second] = overview.chapters
  const map = await request('POST', `/api/notebooks/${book.id}/mind-maps`, {
    title: '稳定图', source_ids: parameters.source_ids,
  })
  const deck = await createDeck(request, book, dry, dryQuote)
  await request('PATCH', `/api/learning-decks/${deck.id}/cards/${deck.cards[0].id}`, { answer: '干燥：80 ms', mastery: 'review' })
  await request('PATCH', `/api/learning-decks/${deck.id}`, { position: 2 })
  const quiz = await request('POST', `/api/notebooks/${book.id}/quizzes`, {
    title: '辨认原始读数', source_ids: parameters.source_ids, kinds: ['single_choice'], question_count: 3,
  })
  let updated = overview
  for (const [chapter, kind, artifact] of [[first, 'mind_map', map], [first, 'flashcards', deck], [second, 'quiz', quiz]]) {
    updated = await change(request, book, updated, chapter, { action: 'attach', kind, artifact_id: artifact.id })
  }
  updated = await change(request, book, updated, first, { action: 'complete', completed: true })
  updated = await change(request, book, updated, second, { action: 'visit' })
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 13)
  assert.equal(bundle.learning_overviews.length, 1)
  assert.equal(bundle.learning_decks.length, 1)

  const clean = await startCore()
  try {
    const restore = clean.core.request.bind(clean.core)
    const imported = await restore('POST', '/api/import', { bundle })
    const [summary] = await restore('GET', base(imported))
    assert.notEqual(summary.id, overview.id)
    const cloned = await restore('GET', detailPath(imported, summary))
    assert.equal(cloned.completed_count, 1)
    assert.equal(cloned.progress.current_chapter_id, cloned.chapters[1].id)
    assert.deepEqual(cloned.progress.completed_chapter_ids, [cloned.chapters[0].id])
    const linked = Object.fromEntries(cloned.progress.activities.map(item => [item.kind, item.artifact_id]))
    assert.deepEqual(Object.keys(linked).sort(), ['flashcards', 'mind_map', 'quiz'])
    assert.notEqual(linked.mind_map, map.id)
    assert.notEqual(linked.flashcards, deck.id)
    assert.notEqual(linked.quiz, quiz.id)
    assert.equal((await restore('GET', `/api/notebooks/${imported.id}/mind-maps/${linked.mind_map}`)).title, map.title)
    assert.equal((await restore('GET', `/api/notebooks/${imported.id}/quizzes/${linked.quiz}`)).title, quiz.title)

    const copiedDeck = await restore('GET', `/api/learning-decks/${linked.flashcards}`)
    assert.equal(copiedDeck.position, 2)
    assert.deepEqual([copiedDeck.cards[0].answer, copiedDeck.cards[0].mastery, copiedDeck.cards[0].revision],
      ['干燥：80 ms', 'review', 2])
    assert.notEqual(copiedDeck.cards[0].source_id, dry.id)
    assert(copiedDeck.cards[0].source_version_id)
    const past = await restore('GET', `/api/learning-cards/${copiedDeck.cards[0].id}/revisions/1`)
    assert.equal(past.answer, '80 ms')
    const citation = await restore('GET', citationPath(imported, cloned, cloned.chapters[0]))
    assert.equal(citation.open_current, true)
    assert.equal(citation.citation.content, dryQuote)
    assert.equal(citation.citation.source_id, copiedDeck.cards[0].source_id)

    const corrupt = structuredClone(bundle)
    const links = corrupt.learning_overviews[0].progress.activities
    links.find(item => item.kind === 'mind_map').artifact_id = deck.id
    await assert.rejects(restore('POST', '/api/import', { bundle: corrupt }), error => error.status === 400)
    assert.equal((await restore('GET', '/api/notebooks')).length, 1, 'artifact mismatch must roll back the whole notebook')
  } finally { await clean.cleanup() }
})

test('phase-3 relations and path leave the overview chapter binding and progress semantics byte-identical', { timeout: 35_000 }, async t => {
  const { app, request, book, dry, parameters } = await setup(t)
  const overview = await request('POST', base(book), parameters)
  const [first, second] = overview.chapters
  const completed = await change(request, book, overview, first, { action: 'complete', completed: true })
  const moved = await change(request, book, completed, second, { action: 'visit' })
  const before = await request('GET', detailPath(book, moved))

  // Knowledge points are the learning objectives; the graph and the path are a
  // read projection over them plus the mastery rows. None of this may touch the
  // immutable chapter definitions, their citations or the progress row.
  const continued = await request('GET', `/api/notebooks/${book.id}/learning-continue`)
  assert.equal(continued.position.kind, 'chapter')
  assert.equal(continued.next.action, 'continue_reading')
  assert.equal(continued.next.chapter_id, second.id)

  const a = await request('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: '概览先修' })
  const b = await request('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: '概览后续' })
  const added = await request('POST', `/api/notebooks/${book.id}/learning-objectives/relations`, {
    dependent_id: b.id, prerequisite_id: a.id,
  })
  assert.equal(added.created, 1)
  const studyPath = await request('GET', `/api/notebooks/${book.id}/learning-path`)
  assert.deepEqual(studyPath.steps.map(step => step.objective_id), [a.id, b.id])
  const afterObjectives = await request('GET', `/api/notebooks/${book.id}/learning-continue`)
  assert.equal(afterObjectives.position.kind, 'chapter', 'the recorded position does not move')
  assert.equal(afterObjectives.position.chapter_id, second.id)
  assert.equal(afterObjectives.next.action, 'independent_check', 'a weak objective now leads the path')

  const after = await request('GET', detailPath(book, moved))
  assert.equal(JSON.stringify(after.chapters), JSON.stringify(before.chapters), 'chapter definitions and citations are untouched')
  assert.equal(JSON.stringify(after.progress), JSON.stringify(before.progress), 'chapter progress semantics are untouched')
  assert.equal(after.chapters[0].citations[0].content, dryQuote)
  assert.equal(after.chapters[0].citations[0].source_id, dry.id)
  assert.equal(after.chapters[1].citations[0].content, wetQuote)

  // The relation document is the only new persisted state, and it lives in the
  // already-installed generic app_settings store: no second lesson table.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const raw = db.prepare('SELECT chapters_json FROM learning_overviews WHERE id=?').get(overview.id)
    assert.equal(raw.chapters_json, JSON.stringify(before.chapters), 'the stored chapter document is byte-identical')
    const keys = db.prepare("SELECT key FROM app_settings WHERE key GLOB 'learning.relations.v1:*'").all()
    assert.deepEqual(keys.map(row => row.key), [`learning.relations.v1:${book.id}`])
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%relation%'").all()
    assert.deepEqual(tables, [], 'relations never need a dedicated table')
  } finally { db.close() }
  console.log('PASS the path and relations read/write touch neither chapter citations nor progress, and add no lesson store')
})

test('learning overviews reject unsupported excerpts and a source detached and relinked mid-generation', { timeout: 20_000 }, async t => {
  let invalid = true
  const arrived = Promise.withResolvers()
  const continueReply = Promise.withResolvers()
  const { request, book, dry, parameters } = await setup(t, async body => {
    const output = overviewReply(body)
    if (invalid) output.chapters[0].citations[0].quote = 'UNSELECTED_OVERVIEW'
    else {
      arrived.resolve()
      await continueReply.promise
    }
    return JSON.stringify(output)
  })
  await assert.rejects(request('POST', base(book), parameters), error => [400, 502].includes(error.status))
  invalid = false
  const pending = request('POST', base(book), parameters).then(overview => ({ overview }), error => ({ error }))
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false })
      .then(() => assert.fail('the generation request never reached the configured model'))])
    const link = `/api/notebooks/${book.id}/sources/${dry.id}`
    await request('DELETE', link)
    await request('POST', link, {})
  } finally { continueReply.resolve() }
  const result = await pending
  assert([400, 409].includes(result.error?.status), JSON.stringify(result))
  assert.deepEqual(await request('GET', base(book)), [])
})
