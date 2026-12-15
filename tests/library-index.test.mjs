import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { startCore, mockProvider, removeV39Chapters, removeV10Index, removeV11Identity, removeV12NoteOrigins, removeV13WebProvenance, removeV14SourceVersions, removeV15MediaKind, removeV48Connectors, removeV47Explainer, removeV46ResearchReports, removeV45MediaNote, removeV16PageGeometry, removeV17JobSteps, removeV18Artifacts, removeV19Research, removeV20SourceCells, removeV21PodcastLines, removeV22Slides, removeV23Videos, removeV24Learning, removeV25Playback } from './fixtures.mjs'

const url = '/api/search/index'
async function terminal(request, job) {
  for (let tries = 0; tries < 200 && ['queued', 'running'].includes(job.status); tries++) {
    await delay(25)
    job = await request('GET', `/api/jobs/${job.id}`)
  }
  return job
}
const keys = result => result.results.map(hit => `${hit.kind}:${hit.id}`).sort()
const semanticVector = text => text.includes('抗体') || text === 'binding' ? [1, 0, 0] : [0, 1, 0]
async function setup(t, options) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ embedding: semanticVector, ...options })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = name => request('POST', '/api/notebooks', { name })
  const note = (book, title, content) => request('POST', '/api/notes', { notebook_id: book.id, title, content })
  const source = (title, content) => request('POST', '/api/sources', { title, content, kind: 'text' })
  const configure = (fields = {}) => request('POST', '/api/providers', {
    name: 'P09 fixture', kind: 'openai', is_default: true, base_url: provider.base_url,
    chat_model: 'fixture-chat', embedding_model: 'p09-embed-a', ...fields,
  })
  const search = (fields = {}) => request('POST', '/api/search', { query: 'binding', mode: 'vector', ...fields })
  return { app, provider, request, book, note, source, configure, search }
}

// These Chinese bodies intentionally do not contain the English query token. A
// text search or successful job receipt alone cannot pass this acceptance case.
test('full rebuild indexes every eligible kind; semantic results use current scope and invalidation', { timeout: 30_000 }, async t => {
  const f = await setup(t, { reply: () => '抗体识别与独立的实验记录。' })
  const { request, provider, book, note, source, configure, search } = f
  const [a, b, c] = await Promise.all(['A', 'B', 'Outside'].map(book))
  const n = await note(a, 'Observed research', '抗体样本记录。')
  await note(a, 'Nonmatching control', 'Weather records and temperatures.')
  const other = await note(c, 'Private notebook fixture', '抗体其他数据。')
  const blank = await note(b, 'binding draft only', '')
  const item = await source('Shared field record', '抗体资料。')
  const orphan = await source('Unlinked record', '抗体未关联。')
  const membership = notebook => `/api/notebooks/${notebook.id}/sources/${item.id}`
  await request('POST', membership(a), {})
  await request('POST', membership(b), {})
  const scope = { notebook_ids: [a.id, b.id, a.id] }
  assert.equal((await search({ ...scope, kinds: ['note'] })).mode, 'text_fallback_no_embedding_model')
  assert.equal((await request('GET', url)).job, null)
  await assert.rejects(request('POST', url, {}), error => error.status === 400)
  const config = await configure()
  const insights = `${membership(a)}/insights`
  const template = await request('POST', '/api/transformations', { name: 'P09 analysis', prompt: 'Review this document.' })
  assert.equal((await terminal(request, await request('POST', insights, { transformation_id: template.id }))).status, 'completed')
  const [insight] = await request('GET', insights)
  assert.equal((await search({ ...scope, kinds: ['insight'] })).mode, 'text_fallback_no_index')
  await assert.rejects(request('POST', url, { provider_id: config.id }), error => error.status === 400)
  const done = await terminal(request, await request('POST', url, {}))
  assert.equal(done.status, 'completed', done.error)
  assert.deepEqual(done.progress, { done: 6, total: 6 })
  assert.deepEqual(done.result, { sources: 2, notes: 3, insights: 1, skipped: 0, failed: 0 })
  assert.deepEqual((await request('GET', url)).job, done)
  const callCount = provider.calls.length
  const all = await search(scope)
  assert.equal(all.mode, 'vector')
  assert.deepEqual(keys(all), [`insight:${insight.id}`, `note:${n.id}`, `source:${item.id}`].sort())
  assert.equal(all.results.find(hit => hit.id === n.id).notebook_id, a.id)
  assert.equal(all.results.find(hit => hit.id === insight.id).source_id, item.id)
  assert.deepEqual(keys(await search()), [...keys(all), `note:${other.id}`, `source:${orphan.id}`].sort())
  assert.deepEqual(keys(await search({ notebook_ids: [b.id], kinds: ['insight'] })), [`insight:${insight.id}`])
  assert(provider.calls.slice(callCount).every(call => call.path === '/v1/embeddings' && JSON.stringify(call.body.input) === '["binding"]'))
  assert(!(await search({ kinds: ['note'] })).results.some(hit => hit.id === blank.id))
  await request('DELETE', membership(b))
  assert.deepEqual(keys(await search({ notebook_ids: [b.id], kinds: ['insight'] })), [])
  await request('PATCH', `/api/notes/${n.id}`, { content: 'binding edited text' })
  const changed = await search({ ...scope, kinds: ['note'] })
  assert.equal(changed.mode, 'vector', 'an orthogonal indexed peer remains in the selection')
  assert.deepEqual(keys(changed), [])
  const onlyChanged = await search({ ...scope, kinds: ['note'], mode: 'text' })
  assert(onlyChanged.results.some(hit => hit.id === n.id && hit.content === 'binding edited text'))
  await request('PATCH', `/api/notes/${n.id}`, { content: n.content })
  assert.deepEqual(keys(await search({ ...scope, kinds: ['note'] })), [], 'reverting text must not revive a deleted embedding')
  await request('DELETE', `${insights}/${insight.id}`)
  await request('DELETE', `/api/notes/${other.id}`)
  assert.deepEqual(keys(await search()), [`source:${item.id}`, `source:${orphan.id}`].sort())
  await configure({ id: config.id, embedding_model: 'p09-embed-b' })
  const before = provider.calls.length
  assert.equal((await search()).mode, 'text_fallback_no_index')
  assert.equal(provider.calls.length, before)
  await configure({ id: config.id })
  assert.equal((await search()).mode, 'vector')
})

test('records edited during rebuild are skipped and retries keep the admitted model and pending records', { timeout: 30_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  let fail = true
  const { app, request, provider, book, note, source, configure, search } = await setup(t, { beforeEmbed: async body => {
    if (body.input.some(text => text.includes('REWRITE_ME'))) { arrived.resolve(); await release.promise }
    if (fail && body.input.some(text => text.includes('RETRY_ONLY'))) throw new Error('deterministic invalid response')
  } })
  const config = await configure({ api_key: 'p09-test-key-keep-in-memory' })
  const a = await book('Revision guard')
  const n = await note(a, 'Will change during provider await', '抗体 REWRITE_ME')
  const good = await source('Already successful', '抗体 COMMITTED')
  const bad = await source('Retry just this record', '抗体 RETRY_ONLY')
  const running = await request('POST', url, {})
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('fixture never got note input'))])
    assert.equal((await request('GET', url)).job.status, 'running')
    await assert.rejects(request('POST', url, {}), error => error.status === 409)
    await request('PATCH', `/api/notes/${n.id}`, { content: 'new text while old request in flight' })
    await request('PATCH', `/api/notes/${n.id}`, { content: n.content })
    await configure({ id: config.id, embedding_model: 'p09-embed-b' })
  } finally { release.resolve() }
  const failed = await terminal(request, running)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.progress, { done: 3, total: 3 })
  assert.deepEqual(failed.result, { sources: 1, notes: 0, insights: 0, skipped: 1, failed: 1 })
  assert(provider.calls.every(call => call.body.model === 'p09-embed-a'))
  assert.equal((await search()).mode, 'text_fallback_no_index')
  const retry = () => request('POST', `/api/jobs/${failed.id}/retry`, {})
  await assert.rejects(retry(), error => error.status === 409)
  await configure({ id: config.id })
  assert.deepEqual(keys(await search()), [`source:${good.id}`])
  const before = provider.calls.length
  fail = false
  const [retried, duplicate] = await Promise.all([retry(), retry()])
  assert.equal(duplicate.id, retried.id)
  const done = await terminal(request, retried)
  assert.equal(done.status, 'completed', done.error)
  assert.deepEqual(done.progress, { done: 1, total: 1 })
  assert.equal(done.retry_of, running.id)
  assert.deepEqual(provider.calls.slice(before).flatMap(call => call.body.input), ['抗体 RETRY_ONLY'])
  assert.deepEqual(keys(await search()), [`source:${good.id}`, `source:${bad.id}`].sort())
  for (const file of (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))) {
    assert(!(await readFile(path.join(app.dataDir, file))).includes(Buffer.from('p09-test-key-keep-in-memory')))
  }
})

test('termination leaves the committed index usable and does not replay paid rebuild requests', { timeout: 30_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  let attempted = 0, pause = true
  const { app, request, provider, book, note, configure } = await setup(t, { beforeEmbed: async body => {
    if (!body.input.some(text => text.includes('INTERRUPTION_NOTE'))) return
    if (++attempted === 2 && pause) { arrived.resolve(); await release.promise }
  } })
  await configure()
  const a = await book('Interrupted rebuild')
  await note(a, 'One', '抗体 INTERRUPTION_NOTE one')
  await note(a, 'Two', '抗体 INTERRUPTION_NOTE two')
  const started = await request('POST', url, {})
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('fixture never reached second note'))])
    assert.deepEqual((await request('GET', url)).job.progress, { done: 1, total: 2 })
    const child = app.core.child
    const killed = once(child, 'exit')
    assert(child.kill('SIGKILL'))
    await killed
  } finally { release.resolve(); pause = false }
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const failed = (await read('GET', url)).job
    assert.equal(failed.id, started.id)
    assert.equal(failed.status, 'failed')
    assert.match(failed.error, /未自动重试/)
    assert.deepEqual(failed.progress, { done: 1, total: 2 })
    assert.equal(provider.calls.length, 2)
    const query = { query: 'binding', mode: 'vector', kinds: ['note'] }
    const before = await read('POST', '/api/search', query)
    assert.equal(before.total_count, 1)
    const retry = await terminal(read, await read('POST', `/api/jobs/${started.id}/retry`, {}))
    assert.equal(retry.status, 'completed', retry.error)
    assert.deepEqual(retry.progress, { done: 1, total: 1 })
    const after = await read('POST', '/api/search', query)
    assert.equal(after.total_count, 2)
    assert.notEqual(before.ranking_id, after.ranking_id)
    assert.equal(attempted, 3)
  } finally { await reopened.cleanup() }
})

test('retry rejects a changed vector dimension without replacing a valid index', { timeout: 30_000 }, async t => {
  let fail = true, expand = false
  const { request, source, configure, search } = await setup(t, {
    beforeEmbed: body => { if (fail && body.input.some(text => text.endsWith('DIMENSION_RETRY'))) throw new Error('fixture') },
    embedding: text => {
      const vector = semanticVector(text)
      return expand ? [...vector, 0] : vector
    },
  })
  await configure()
  const good = await source('Valid index', '抗体 healthy')
  const bad = await source('Pending index', '抗体 DIMENSION_RETRY')
  const failed = await terminal(request, await request('POST', url, {}))
  assert.equal(failed.status, 'failed')
  assert.deepEqual(keys(await search()), [`source:${good.id}`])
  fail = false
  expand = true
  const wrong = await terminal(request, await request('POST', `/api/jobs/${failed.id}/retry`, {}))
  assert.equal(wrong.status, 'failed')
  assert.match(wrong.error, /不同向量维度/)
  assert.equal((await search()).mode, 'text_fallback_index_dimension_mismatch')
  expand = false
  assert.deepEqual(keys(await search()), [`source:${good.id}`])
  const restored = await terminal(request, await request('POST', `/api/jobs/${wrong.id}/retry`, {}))
  assert.equal(restored.status, 'completed', restored.error)
  assert.deepEqual(keys(await search()), [`source:${good.id}`, `source:${bad.id}`].sort())
})

test('cancelling a rebuild keeps completed records and discards its late reply', { timeout: 30_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  let count = 0
  const { app, provider, request, book, note, configure, search } = await setup(t, {
    beforeEmbed: async body => {
      if (!body.input.some(text => text.includes('CANCEL_REBUILD'))) return
      if (++count === 2) { arrived.resolve(); await release.promise }
    },
  })
  await configure()
  const a = await book('Cancelled rebuild')
  const records = []
  for (const i of [1, 2, 3]) records.push(await note(a, `Note ${i}`, `抗体 CANCEL_REBUILD ${i}`))
  const started = await request('POST', url, {})
  let cancelled
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('fixture never reached second note'))])
    const running = (await request('GET', url)).job
    assert.deepEqual(running.progress, { done: 1, total: 3 })
    assert.equal(running.result.notes, 1)
    cancelled = await request('POST', `/api/jobs/${started.id}/cancel`, {})
    assert.equal(cancelled.status, 'cancelled')
  } finally { release.resolve() }
  // Allow the fixture's released HTTP reply to reach the worker before reading state.
  await delay(150)
  assert.deepEqual((await request('GET', url)).job, cancelled)
  assert.equal(count, 2)
  const committed = records.find(record => provider.calls[0].body.input[0] === record.content)
  assert(committed)
  assert.deepEqual(keys(await search({ kinds: ['note'] })), [`note:${committed.id}`])
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM index_work WHERE job_id=?').get(started.id).n, 0) }
  finally { db.close() }
})

test('lexical index status is reported next to the semantic rebuild job and cancellation is explicit', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const fresh = await request('GET', url)
  assert.equal(fresh.job, null)
  assert.deepEqual(fresh.lexical, {
    format: 2, phase: 'idle', building: false, maintenance: false, index_ready: true,
    readable: true, lexical_searchable: true, pending: 0, documents: 0, generation: 0, reason: null,
  })
  await assert.rejects(request('POST', url, { lexical: 'cancel' }), error => error.status === 409)
  await assert.rejects(request('POST', url, { lexical: 'unknown' }), error => error.status === 400)
  // A maintained index reports its own phases, independent of the vector job.
  const book = await request('POST', '/api/notebooks', { name: '词法状态' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '状态资料', content: 'status_route_marker' })
  const indexed = await request('POST', '/api/search', { query: 'status_route_marker', mode: 'text', explain: true })
  assert.equal(indexed.receipt.lexical.path, 'postings')
  const ready = await request('GET', url)
  assert.equal(ready.job, null)
  assert.equal(ready.lexical.index_ready, true)
  assert.equal(ready.lexical.documents, 1)
  assert.ok(ready.lexical.generation > fresh.lexical.generation)
})

test('v9 workspaces retain source vectors and note/insight data through the v10 migration', { timeout: 30_000 }, async t => {
  const { app, request, book, note, source, configure } = await setup(t, { reply: () => '抗体相关洞见' })
  await configure()
  const a = await book('v9 stored notebook')
  const stored = await note(a, 'Legacy note', '抗体旧笔记')
  const s = await source('Legacy source', '抗体旧资料')
  await request('PATCH', `/api/sources/${s.id}`, { topics: ['v6 backup fixture'] })
  await request('POST', `/api/notebooks/${a.id}/sources/${s.id}`, {})
  const pathToInsight = `/api/notebooks/${a.id}/sources/${s.id}/insights`
  const template = await request('POST', '/api/transformations', { name: 'Legacy analysis', prompt: 'Analyze this record.' })
  assert.equal((await terminal(request, await request('POST', pathToInsight, { transformation_id: template.id }))).status, 'completed')
  const [insight] = await request('GET', pathToInsight)
  const embed = await terminal(request, await request('POST', `/api/sources/${s.id}/embed`, { notebook_id: a.id }))
  assert.equal(embed.status, 'completed', embed.error)
  await app.core.stop()
  const file = path.join(app.dataDir, 'notebook.sqlite3')
  const v9 = new DatabaseSync(file)
  try { v9.exec(`BEGIN; ${removeV39Chapters} ${removeV10Index} ${removeV11Identity} ${removeV12NoteOrigins} ${removeV13WebProvenance} ${removeV14SourceVersions} ${removeV15MediaKind} ${removeV48Connectors} ${removeV47Explainer} ${removeV46ResearchReports} ${removeV45MediaNote} ${removeV16PageGeometry} ${removeV17JobSteps} ${removeV18Artifacts} ${removeV19Research} ${removeV20SourceCells} ${removeV21PodcastLines} ${removeV25Playback} ${removeV24Learning} ${removeV23Videos} ${removeV22Slides} UPDATE schema_meta SET version=9; COMMIT;`) }
  finally { v9.close() }
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const query = { query: 'binding', mode: 'vector', notebook_ids: [a.id] }
    assert.deepEqual(keys(await read('POST', '/api/search', query)), [`source:${s.id}`])
    assert.deepEqual(await read('GET', `/api/notes/${stored.id}`), stored)
    assert.deepEqual(await read('GET', `${pathToInsight}/${insight.id}`), insight)
    assert.deepEqual(await read('GET', `/api/jobs/${embed.id}`), embed)
    const done = await terminal(read, await read('POST', url, {}))
    assert.equal(done.status, 'completed', done.error)
    assert.deepEqual(keys(await read('POST', '/api/search', query)), [`note:${stored.id}`, `source:${s.id}`, `insight:${insight.id}`].sort())
    const native = await read('GET', `/api/notebooks/${a.id}/export`)
    assert.equal(native.version, 6)
    assert.doesNotMatch(JSON.stringify(native), /index_revision|fingerprint|index_rebuild/)
    const migrated = new DatabaseSync(file)
    try {
      assert.equal(migrated.prepare('SELECT version FROM schema_meta').get().version, 53)
      // There is no insight-edit UI in this product. Exercise the actual storage
      // invariant too, so a future writer cannot bypass index invalidation.
      migrated.prepare('UPDATE source_insights SET content=? WHERE id=?').run('binding updated insight', insight.id)
      const fallback = await read('POST', '/api/search', { ...query, kinds: ['insight'] })
      assert.equal(fallback.mode, 'text_fallback_no_index')
      assert.deepEqual(keys(fallback), [`insight:${insight.id}`])
      await read('DELETE', `/api/notebooks/${a.id}`)
      assert.equal(migrated.prepare('SELECT count(*) AS n FROM record_embeddings WHERE record_id=?').get(stored.id).n, 0)
      assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), [])
    } finally { migrated.close() }
  } finally { await reopened.cleanup() }
})
