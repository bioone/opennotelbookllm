// R3-T20: flashcards from one chapter range. The model receives only the
// selected slice, a citation outside it cannot become a sourced card, and the
// per-card review log keeps the revision it scored so edits never rewrite
// history. Retries with the same request id are idempotent.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const outsideStart = 'START-OUTSIDE'
const middle = 'MIDDLE-MARKER-7'
const outsideEnd = 'END-OUTSIDE'
const prefix = `${outsideStart} ${'甲'.repeat(300)} `
const chapter = `${middle} ${'乙'.repeat(300)} `
const content = prefix + chapter + outsideEnd
const start = Array.from(prefix).length
const end = start + Array.from(chapter).length

const cardsBase = book => `/api/notebooks/${book.id}/learning-decks`
const eventsBase = card => `/api/learning-cards/${card.id}/review-events`

async function setup(t, reply) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Flashcard fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'flashcard-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '学习卡本' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '章节资料', kind: 'text', content })
  return { app, request, provider, connection, book, source }
}

test('R3-T20: chapter generation sends only the slice and rejects citations outside it', { timeout: 35_000 }, async t => {
  let mode = 'ok'
  const reply = body => {
    assert(String(body.messages[0].content).startsWith('你是学习卡编辑'))
    const cards = mode === 'bad'
      ? [
          { prompt: 'a', answer: 'a', citation: outsideStart },
          { prompt: 'b', answer: 'b', citation: 'b' },
          { prompt: 'c', answer: 'c', citation: 'c' },
        ]
      : [
          { prompt: '标记是什么？', answer: middle, citation: middle },
          { prompt: '章节开头写了什么？', answer: '乙组文本', citation: '乙'.repeat(12) },
          { prompt: '章节结尾写了什么？', answer: '乙组结尾', citation: '乙'.repeat(24) },
        ]
    return JSON.stringify({ cards })
  }
  const { request, provider, connection, book, source } = await setup(t, reply)
  const deck = await request('POST', cardsBase(book), {
    title: '章节自动出卡',
    generate: { source_id: source.id, start_char: start, end_char: end },
    provider_id: connection.id,
  })
  assert.equal(deck.cards.length, 3)
  assert.ok(deck.cards.every(card => card.source_version_id && card.revision === 1 && card.mastery === 'new'))
  const generation = provider.calls.find(call => String(call.body.messages[0].content).startsWith('你是学习卡编辑'))
  const sent = JSON.stringify(generation.body)
  assert.match(sent, new RegExp(middle))
  assert.doesNotMatch(sent, new RegExp(outsideStart))
  assert.doesNotMatch(sent, new RegExp(outsideEnd))
  // The stored citations really live inside the selected range.
  for (const card of deck.cards) assert.ok(chapter.includes(card.citation))

  // A citation outside the slice fails the whole generation; nothing is saved.
  mode = 'bad'
  await assert.rejects(request('POST', cardsBase(book), {
    title: '越界出卡',
    generate: { source_id: source.id, start_char: start, end_char: end },
  }), /不在所选章节/)
  const listed = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(listed.decks.length, 1, 'the rejected generation wrote no deck')
})

test('R3-T20: review events keep their card revision, retries are idempotent and the session resumes', { timeout: 35_000 }, async t => {
  const { app, request, book, source } = await setup(t, () => '{}')
  const cards = [
    { prompt: '如何判断结合？', answer: '需要实验测定', citation: 'MIDDLE-MARKER-7', source_id: source.id },
    { prompt: '浓度是多少？', answer: '42 mM', citation: '乙'.repeat(10), source_id: source.id },
    { prompt: '能否只靠预测？', answer: '不能', citation: '乙'.repeat(20), source_id: source.id },
  ]
  const deck = await request('POST', cardsBase(book), { title: '手工三张', cards })
  const card = deck.cards[0]

  const first = await request('POST', eventsBase(card), { grade: 'known', request_id: 'req-1' })
  assert.equal(first.idempotent, false)
  assert.equal(first.event.card_revision, 1)
  assert.equal(first.mastery, 'known')
  const retry = await request('POST', eventsBase(card), { grade: 'known', request_id: 'req-1' })
  assert.equal(retry.idempotent, true)
  assert.equal(retry.event.id, first.event.id)
  const second = await request('POST', eventsBase(card), { grade: 'again', request_id: 'req-2' })
  assert.equal(second.event.id !== first.event.id, true)
  assert.equal(second.mastery, 'review')

  // Editing a card moves to revision 2; the earlier events still name revision 1.
  await request('PATCH', `/api/learning-decks/${deck.id}/cards/${card.id}`, { answer: '需要实验测定（重测）' })
  const history = await request('GET', eventsBase(card))
  assert.equal(history.current_revision, 2)
  assert.deepEqual(history.events.map(event => event.card_revision), [1, 1])
  assert.equal(history.events[0].id, first.event.id)

  // Interruption: grade and advance, then restart and resume at the next card.
  await request('PATCH', `/api/learning-decks/${deck.id}`, { position: 2 })
  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const resumed = await read('GET', `/api/learning-decks/${deck.id}`)
    assert.equal(resumed.position, 2)
    assert.equal(resumed.cards[0].mastery, 'review')
    const persisted = await read('GET', eventsBase(card))
    assert.deepEqual(persisted.events.map(event => event.grade), ['known', 'again'])
    assert.equal(persisted.events.every(event => event.card_revision === 1), true)
  } finally {
    await reopened.cleanup()
  }
})

test('R3-T20: review events are CAS on the card revision and request ids are content-addressed', { timeout: 35_000 }, async t => {
  const { request, book, source } = await setup(t, () => '{}')
  const deck = await request('POST', cardsBase(book), {
    title: '修订 CAS',
    cards: [
      { prompt: 'CAS 是什么？', answer: '比较并交换', citation: 'MIDDLE-MARKER-7', source_id: source.id },
      { prompt: '标记在哪里？', answer: '章节中间', citation: '乙'.repeat(8), source_id: source.id },
      { prompt: '修订后旧事件呢？', answer: '保留原修订', citation: '乙'.repeat(16), source_id: source.id },
    ],
  })
  const card = deck.cards[0]
  assert.equal(card.revision, 1)
  const events = eventsBase(card)

  const first = await request('POST', events, { grade: 'known', request_id: 'view-one', card_revision: 1 })
  assert.equal(first.event.card_revision, 1)
  const retry = await request('POST', events, { grade: 'known', request_id: 'view-one', card_revision: 1 })
  assert.equal(retry.idempotent, true)
  assert.equal(retry.event.id, first.event.id)
  const conflicting = await request('POST', events, { grade: 'again', request_id: 'view-one', card_revision: 1 })
    .then(() => null, caught => caught)
  assert.equal(conflicting?.status, 409, 'the same request id with a different grade must conflict')

  await request('PATCH', `/api/learning-decks/${deck.id}/cards/${card.id}`, { answer: '比较并交换（修订）' })
  const stale = await request('POST', events, { grade: 'again', request_id: 'delayed', card_revision: 1 })
    .then(() => null, caught => caught)
  assert.equal(stale?.status, 409, 'a stale revision must not grade the new revision')
  const after = await request('GET', events)
  assert.equal(after.current_revision, 2)
  assert.equal(after.events.length, 1, 'a refused event writes nothing')
  assert.equal(after.mastery, 'known', 'a refused event never changes mastery')

  const current = await request('POST', events, { grade: 'again', request_id: 'delayed', card_revision: 2 })
  assert.equal(current.event.card_revision, 2)
  assert.equal(current.mastery, 'review')
  const legacy = await request('POST', events, { grade: 'known', request_id: 'legacy-no-revision' })
  assert.equal(legacy.event.card_revision, 2, 'clients that send no revision keep grading the current revision')
})
