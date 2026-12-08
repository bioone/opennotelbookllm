import assert from 'node:assert/strict'
import test from 'node:test'
import { startCore } from './fixtures.mjs'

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
