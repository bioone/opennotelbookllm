import test from 'node:test'
import assert from 'node:assert/strict'
import { startCore } from './fixtures.mjs'

function recording(hits, extraQuery) {
  const queries = [{ q: '传感器响应时间', hits }]
  if (extraQuery) queries.push(extraQuery)
  return { id: 'sensor-search-v1', queries }
}

function hit(url, title, text, readable = true) {
  return { url, title, excerpt: `${title} 的摘要`, readable, text: readable ? text : '' }
}

const three = [
  hit('https://example.org/dry', '干燥条件', '20 °C 干燥条件下中位响应时间 80 ms。'),
  hit('https://example.org/wet', '湿润条件', '35 °C 湿润条件下中位响应时间 0.12 s。'),
  hit('https://example.org/voltage', '电压', '原文没有工作电压。'),
]

async function openRun(request, book, body) {
  return request('POST', `/api/notebooks/${book.id}/research-runs`, {
    query: '传感器响应时间', mode: 'fast', budget: 1, recording: recording(three), ...body,
  })
}

test('T11-A: only the read and approved candidate is imported', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: 'Research notebook' })
    const first = await openRun(request, book)
    const replay = await openRun(request, book)
    assert.equal(replay.id, first.id)
    assert.equal(first.counts.candidates, 3)
    assert.deepEqual(first.candidates.map(item => item.state), ['discovered', 'discovered', 'discovered'])

    const [chosen, ...rest] = first.candidates
    await assert.rejects(request('POST', `/api/research-runs/${first.id}/decide`, {
      approved: [chosen.id], rejected: rest.map(item => item.id),
    }), /已经读过/)
    await request('POST', `/api/research-runs/${first.id}/candidates/${chosen.id}/read`)
    const decided = await request('POST', `/api/research-runs/${first.id}/decide`, {
      approved: [chosen.id], rejected: rest.map(item => item.id),
    })
    assert.equal(decided.status, 'decided')
    assert.deepEqual(decided.counts, { candidates: 3, approved: 1, imported: 1 })
    assert.deepEqual(decided.candidates.map(item => item.state), ['imported', 'rejected', 'rejected'])
    const sourceId = decided.candidates[0].source_id
    const source = await request('GET', `/api/sources/${sourceId}`)
    assert.equal(source.source.kind, 'web')
    assert.match(source.content, /80 ms/)
    const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
    assert.deepEqual(workspace.sources.map(item => item.id), [sourceId])
    const again = await request('POST', `/api/research-runs/${first.id}/decide`, {
      approved: [chosen.id], rejected: rest.map(item => item.id),
    })
    assert.equal(again.candidates[0].source_id, sourceId)
    await assert.rejects(request('POST', `/api/research-runs/${first.id}/decide`, {
      approved: [rest[0].id], rejected: [chosen.id, rest[1].id],
    }), /不同的审阅决定/)

    await app.core.stop()
    const reopened = await startCore(app.dataDir)
    try {
      const read = reopened.core.request.bind(reopened.core)
      const stored = await read('GET', `/api/research-runs/${first.id}`)
      assert.deepEqual(stored.counts, { candidates: 3, approved: 1, imported: 1 })
      assert.equal(stored.candidates[0].excerpt, '干燥条件 的摘要')
    } finally { await reopened.cleanup() }
  } finally { await app.cleanup() }
})

test('T11-A: duplicates collapse, a broken link cannot be imported, and the budget stops the next query', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: 'Bounded research' })
    const duplicated = await request('POST', `/api/notebooks/${book.id}/research-runs`, {
      query: '重复地址', mode: 'fast', budget: 1,
      recording: recording([
        hit('https://example.org/same', '第一份', '同一地址的正文。'),
        hit('https://EXAMPLE.org/same#section', '重复', '不会成为第二条。'),
        hit('https://example.org/broken', '打不开', '', false),
      ]),
    })
    assert.equal(duplicated.counts.candidates, 2)
    const broken = duplicated.candidates.find(item => item.state === 'unreadable')
    await assert.rejects(request('POST', `/api/research-runs/${duplicated.id}/candidates/${broken.id}/read`), /无法阅读/)

    const deep = await request('POST', `/api/notebooks/${book.id}/research-runs`, {
      query: '继续检索', mode: 'deep', budget: 1,
      recording: recording(
        [hit('https://example.org/first', '第一问', '第一问的证据。')],
        { q: '第二问', hits: [hit('https://example.org/second', '第二问', '预算之外。')] },
      ),
    })
    assert.equal(deep.status, 'stopped_budget')
    assert.equal(deep.queries_used, 1)
    assert.equal(deep.queries_available, 2)
    assert.deepEqual(deep.candidates.map(item => item.title), ['第一问'])

    const empty = await request('POST', `/api/notebooks/${book.id}/research-runs`, {
      query: '没有结果', mode: 'fast', budget: 1, recording: recording([]),
    })
    assert.equal(empty.status, 'partial')
    assert.deepEqual(empty.counts, { candidates: 0, approved: 0, imported: 0 })
  } finally { await app.cleanup() }
})
