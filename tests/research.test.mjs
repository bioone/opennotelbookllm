import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import os from 'node:os'
import { startCore } from './fixtures.mjs'

// T11-B. A live run has to come from a real HTTP search, so the fixtures below
// are real HTTP servers: a MediaWiki-shaped endpoint on this host, reached over
// loopback for the happy path and over the machine's non-loopback address when
// the point is that the default policy must not reach it. Every request is
// counted, so "no request was sent" is an observation, not a claim.
function nonLoopbackAddress() {
  const addresses = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address)
    }
  }
  return addresses[0]
}

// The answers keep the shape the real action API uses, including addresses that
// are already percent-encoded, and the leads of a Chinese wiki.
const page = (index, title, extract) => ({
  pageid: 10 + index, index, title, extract,
  fullurl: `https://zh.wikipedia.org/wiki/${encodeURIComponent(title)}`,
})
const pagesFor = () => [
  page(2, '湿润条件', '35 °C 湿润条件下中位响应时间 0.12 s。'),
  page(1, '干燥条件', '20 °C 干燥条件下中位响应时间 80 ms。'),
  // The endpoint found this page but had no readable text for it, which must
  // stay visible as a candidate nobody can import.
  page(3, '工作电压', ''),
]

async function searchFixture(bind) {
  const hits = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://placeholder')
    hits.push({ path: url.pathname, query: url.searchParams.get('gsrsearch') })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ batchcomplete: true, query: { pages: pagesFor() } }))
  })
  server.listen(0, bind)
  await once(server, 'listening')
  return {
    hits,
    base_url: `http://${bind === '0.0.0.0' ? nonLoopbackAddress() : bind}:${server.address().port}`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

// The typed `code` is only observable on a response the core answers with the
// error itself, which is why this bypasses the renderer request helper.
async function raw(app, method, route, body) {
  const response = await fetch(`http://127.0.0.1:${app.core.port}${route}`, {
    method,
    headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, payload: await response.json() }
}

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

test('T11-B: a live run searches the configured endpoint over HTTP and imports only the approved candidate', { timeout: 30_000 }, async t => {
  const fixture = await searchFixture('127.0.0.1')
  const app = await startCore()
  t.after(async () => { await app.cleanup(); await fixture.close() })
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'Real search' })

  const run = await request('POST', `/api/notebooks/${book.id}/research-runs`, {
    query: '传感器响应时间', mode: 'fast', budget: 1, search_base_url: fixture.base_url,
  })
  assert.equal(run.origin, 'live')
  assert.equal(run.provider, 'mediawiki')
  assert.equal(run.status, 'review')
  assert.deepEqual(run.counts, { candidates: 3, approved: 0, imported: 0 })
  // The candidate list is what the endpoint answered, in the endpoint's own
  // relevance order, and none of it came from the request body.
  assert.deepEqual(run.candidates.map(item => item.title), ['干燥条件', '湿润条件', '工作电压'])
  assert.deepEqual(run.candidates.map(item => item.state), ['discovered', 'discovered', 'unreadable'])
  assert.equal(run.candidates[0].url, `https://zh.wikipedia.org/wiki/${encodeURIComponent('干燥条件')}`)
  assert.match(run.candidates[0].excerpt, /80 ms/)
  assert.equal(fixture.hits.length, 1, 'exactly one search request must have been sent')
  assert.deepEqual(fixture.hits[0], { path: '/w/api.php', query: '传感器响应时间' })

  const [chosen, ...rest] = run.candidates
  await assert.rejects(
    request('POST', `/api/research-runs/${run.id}/candidates/${run.candidates[2].id}/read`), /无法阅读/,
  )
  await request('POST', `/api/research-runs/${run.id}/candidates/${chosen.id}/read`)
  const decided = await request('POST', `/api/research-runs/${run.id}/decide`, {
    approved: [chosen.id], rejected: rest.map(item => item.id),
  })
  assert.deepEqual(decided.counts, { candidates: 3, approved: 1, imported: 1 })
  const source = await request('GET', `/api/sources/${decided.candidates[0].source_id}`)
  assert.equal(source.source.kind, 'web')
  assert.equal(source.source.url, `https://zh.wikipedia.org/wiki/${encodeURIComponent('干燥条件')}`)
  // The imported body is the text the endpoint returned, not a placeholder.
  assert.match(source.content, /80 ms/)

  // A recorded run replays; it must not search, even with an endpoint configured.
  const replayed = await request('POST', `/api/notebooks/${book.id}/research-runs`, {
    query: '录制回放', mode: 'fast', budget: 1, search_base_url: fixture.base_url, recording: recording(three),
  })
  assert.equal(replayed.origin, 'replay')
  assert.equal(replayed.provider, 'recording')
  assert.equal(fixture.hits.length, 1, 'a recorded run must not send a search request')
})

test('T11-B: the default local-only policy keeps a live search off a remote endpoint', { timeout: 30_000 }, async t => {
  const address = nonLoopbackAddress()
  assert.ok(address, 'this machine needs a non-loopback address to simulate a remote destination')
  const fixture = await searchFixture('0.0.0.0')
  const app = await startCore()
  t.after(async () => { await app.cleanup(); await fixture.close() })
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'Blocked search' })
  const question = '传感器响应时间'
  const start = () => raw(app, 'POST', `/api/notebooks/${book.id}/research-runs`, {
    query: question, mode: 'fast', budget: 1, search_base_url: fixture.base_url,
  })

  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const refused = await start()
  assert.equal(refused.status, 400)
  assert.equal(refused.payload.code, 'egress_blocked', 'the refusal must be a typed error, not a string')
  assert.match(refused.payload.error, /仅本机/)
  assert.equal(fixture.hits.length, 0, 'a local-only policy must send no search request to a remote endpoint')

  assert.deepEqual(await request('PATCH', '/api/egress-policy', { audio_egress_policy: 'allow_remote' }), {
    audio_egress_policy: 'allow_remote',
  })
  const allowed = await start()
  assert.equal(allowed.status, 200, JSON.stringify(allowed.payload))
  assert.equal(fixture.hits.length, 1, 'an explicit allow must send exactly one search request')
  assert.deepEqual(fixture.hits[0], { path: '/w/api.php', query: question })
  assert.equal(allowed.payload.origin, 'live')
  assert.equal(allowed.payload.counts.candidates, 3)
})
