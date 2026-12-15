import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { once } from 'node:events'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { startCore, mockProvider } from './fixtures.mjs'

async function waitForJob(request, job) {
  for (let tries = 0; tries < 200 && ['queued', 'running'].includes(job.status); tries++) {
    await delay(25)
    job = await request('GET', `/api/jobs/${job.id}`)
  }
  assert.equal(job.status, 'completed', job.error)
  return job
}

const searchPath = '/api/search'
const key = hit => `${hit.kind}:${hit.id}`

async function waitUntilIndexed(db, expected) {
  for (let i = 0; i < 400; i++) {
    const { pending, documents } = db.prepare(`SELECT
      (SELECT count(*) FROM lexical_dirty) pending,
      (SELECT count(*) FROM lexical_documents) documents`).get()
    if (pending === 0 && documents === expected) return
    await delay(50)
  }
  assert.fail('background indexing did not finish without a search request')
}

test('large lexical searches answer from the live scope while background work is pending', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const selected = await request('POST', '/api/notebooks', { name: 'Selected' })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec("CREATE TRIGGER block_background BEFORE INSERT ON lexical_terms BEGIN SELECT RAISE(ABORT,'hold'); END;")
    const pages = Array.from({ length: 640 }, (_, i) => ({ page: i + 1, text: `station_${i} 压力测量` }))
    const source = await request('POST', '/api/sources', { notebook_id: selected.id, title: 'Station', kind: 'pdf', pages })
    await request('POST', '/api/sources', { title: 'Outside', content: 'station_639' })
    const search = (mode = 'text') => request('POST', searchPath, { query: 'station_639', notebook_ids: [selected.id], mode, explain: true })
    const first = await search()
    assert.equal(first.receipt.lexical.path, 'scan')
    assert.equal(first.receipt.lexical.fallback, 'background_build')
    assert.equal(first.receipt.rows_read.maintenance, 0)
    assert.equal(first.receipt.rows_read.chunks, 640)
    assert.deepEqual(first.results.map(r => [r.id, r.page]), [[source.id, 640]])
    assert.deepEqual((await search('hybrid')).results, first.results)
    db.exec('DROP TRIGGER block_background')
    const retry = await request('POST', searchPath, { query: 'station_639', explain: true })
    assert.equal(retry.total_count, 2)
    await waitUntilIndexed(db, 641)
    const indexed = await search()
    assert.equal(indexed.receipt.lexical.path, 'postings')
    assert.equal(indexed.receipt.rows_read.chunks, 1)
    assert.deepEqual(indexed.results, first.results)
    const grouped = db.prepare('SELECT count(*) groups_count, sum(json_array_length(docs)) postings FROM lexical_terms').get()
    assert.ok(grouped.groups_count < grouped.postings / 2, JSON.stringify(grouped))
    await request('DELETE', `/api/notebooks/${selected.id}/sources/${source.id}`)
    assert.equal((await search()).total_count, 0)
  } finally { db.close() }
})

test('large imports and reopen prebuild the lexical index without a query', { timeout: 45_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const pages = Array.from({ length: 550 }, (_, i) => ({ page: i + 1, text: `shared plant_${i}` }))
  await app.core.request('POST', '/api/sources', { title: 'Prebuild', kind: 'pdf', pages })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    await waitUntilIndexed(db, pages.length)
    await app.core.stop()
    db.exec("DELETE FROM lexical_terms WHERE term='shared'")
    assert.equal(db.prepare('SELECT count(*) n FROM lexical_dirty').get().n, pages.length)
    const restarted = await startCore(app.dataDir)
    try {
      await waitUntilIndexed(db, pages.length)
      const result = await restarted.core.request('POST', searchPath, { query: 'plant_549', explain: true })
      // A common word hits every page. Avoid probing thousands of random
      // chunk UUIDs, but preserve exhaustive ranking and grouping exactly.
      const common = { query: 'shared', explain: true, limit: 1 }
      const dense = await restarted.core.request('POST', searchPath, common)
      const oracle = await restarted.core.request('POST', searchPath, { ...common, mode: 'hybrid' })
      assert.equal(dense.receipt.lexical.path, 'scope_scan')
      assert.deepEqual(dense.results, oracle.results)
      assert.equal(dense.total_count, oracle.total_count)
      assert.equal(dense.next_offset, oracle.next_offset)
      assert.equal(result.results[0].page, 550)
      assert.equal(result.receipt.lexical.path, 'postings')
      assert.equal(result.receipt.rows_read.maintenance, 0)
    } finally { await restarted.cleanup() }
  } finally { db.close() }
})

test('lexical refresh commits short batches and falls back after a later batch fails', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const pages = Array.from({ length: 257 }, (_, i) => ({ page: i + 1, text: `marker_${i}` }))
  const source = await request('POST', '/api/sources', { title: 'Batches', kind: 'pdf', pages })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const generation = db.prepare('SELECT generation FROM lexical_meta').get().generation
    db.exec(`CREATE TRIGGER reject_second_batch BEFORE INSERT ON lexical_terms
      WHEN (SELECT generation FROM lexical_meta) > ${generation}
      BEGIN SELECT RAISE(ABORT,'second batch blocked'); END;`)
    const search = () => request('POST', searchPath, { query: 'marker_256', explain: true })
    const failed = await search()
    assert.equal(failed.receipt.lexical.path, 'scan')
    assert.equal(failed.receipt.lexical.committed_batches, 1)
    assert.equal(failed.receipt.rows_read.maintenance, 256, 'both batches were tokenized before the second posting group rolled back')
    assert.equal(failed.receipt.rows_read.chunks, 257)
    assert.equal(failed.results[0].id, source.id)
    assert.equal(failed.results[0].page, 257)
    assert.equal(db.prepare('SELECT count(*) AS n FROM lexical_dirty').get().n, 129)
    db.exec('DROP TRIGGER reject_second_batch')
    const resumed = await search()
    assert.equal(resumed.receipt.lexical.path, 'postings')
    assert.equal(resumed.receipt.lexical.committed_batches, 2)
    assert.equal(resumed.receipt.rows_read.maintenance, 129)
    assert.equal(resumed.receipt.rows_read.chunks, 1)
    assert.deepEqual(resumed.results, failed.results)
    assert.equal((await search()).receipt.rows_read.maintenance, 0)
  } finally { db.close() }
})

test('lexical BM25 matches the exhaustive scorer across tokenization, scopes, pages and rebuild failure', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'Rank' })
  const notebook_id = book.id
  const add = (title, content) => request('POST', '/api/sources', { notebook_id, kind: 'text', title, content })
  const first = await add('QX_42', '校准。 Calibration 台站 calibrate_7')
  await add('Calibration', '校准。 QX_42 QX_42')
  await add('ignored', 'background '.repeat(170))
  await add('的', '是')
  await request('POST', '/api/sources', { kind: 'text', title: 'Out', content: 'Calibration QX_42 QX_42 QX_42' })
  await request('POST', '/api/notes', { notebook_id, title: '长笔记', content: `${'background '.repeat(220)}校准。 calibration` })
  await request('POST', `/api/sources/${first.id}/imported-insights`, { title: '校准', content: 'QX_42 QX_42' })
  const search = (query, fields) => request('POST', searchPath, { query, mode: 'text', explain: true, ...fields })
  // No embedding provider exists. Hybrid's unchanged text fallback scores
  // every passage, independently of the persistent candidate selection.
  for (const query of ['校准 QX_42', 'Calibration', '的', 'the', 'calibrate_7', 'unknown']) {
    for (const fields of [{}, { notebook_ids: [notebook_id], limit: 2, offset: 1 }, { kinds: ['source'] }]) {
      const sparse = await search(query, fields)
      const full = await search(query, { ...fields, mode: 'hybrid' })
      assert.equal(sparse.receipt.lexical.path, 'postings')
      assert.equal(full.mode, 'text_fallback_no_embedding_model')
      for (const field of ['results', 'total_count', 'next_offset']) assert.deepEqual(sparse[field], full[field], `${query} · ${field}`)
    }
  }
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const before = db.prepare('SELECT generation FROM lexical_meta').get().generation
    db.exec("CREATE TRIGGER reject_posting BEFORE INSERT ON lexical_terms BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")
    await request('PATCH', `/api/sources/${first.id}`, { title: 'fresh_marker' })
    const fallback = await search('fresh_marker')
    assert.equal(fallback.receipt.lexical.path, 'scan')
    assert.deepEqual(fallback.results.map(hit => hit.id), [first.id])
    assert.equal(db.prepare('SELECT generation FROM lexical_meta').get().generation, before)
    db.exec('DROP TRIGGER reject_posting')
    const repaired = await search('fresh_marker')
    assert.equal(repaired.receipt.lexical.path, 'postings')
    assert.deepEqual(repaired.results, fallback.results)
    assert.ok(repaired.receipt.lexical.generation > before)
    db.exec('DROP TABLE lexical_terms')
    const recreated = await search('fresh_marker')
    assert.equal(recreated.receipt.lexical.path, 'postings')
    assert.deepEqual(recreated.results, fallback.results)
  } finally { db.close() }
})

test('persisted lexical candidates read only matching bodies in scope and repair stale postings', { timeout: 30_000 }, async t => {
  const initial = await startCore()
  let app = initial
  t.after(async () => { if (app !== initial) await app.cleanup(); await initial.cleanup() })
  const request = (...args) => app.core.request(...args)
  const makeBook = name => request('POST', '/api/notebooks', { name })
  const a = await makeBook('Measurement')
  const b = await makeBook('Other')
  const add = (book, title, content) => request('POST', '/api/sources', { notebook_id: book.id, title, content, kind: 'text' })
  const source = await add(a, '实验记录', 'The 标定过程 uses QX_42 and 石英。')
  await add(b, 'Forbidden QX_42', 'QX_42 out of scope')
  const note = await request('POST', '/api/notes', { notebook_id: a.id, title: 'QX_42', content: '' })
  const insight = await request('POST', `/api/sources/${source.id}/imported-insights`, { title: 'Insight', content: 'QX_42' })
  for (let i = 0; i < 24; i++) await add(a, `unrelated ${i}`, `background ${i} ${'unrelated '.repeat(40)}`)
  const search = (query = 'qx_42', fields = {}) =>
    request('POST', searchPath, { query, notebook_ids: [a.id], mode: 'text', explain: true, ...fields })
  const cold = await search()
  assert.deepEqual(cold.results.map(hit => hit.id).sort(), [source.id, note.id, insight.id].sort())
  const warm = await search()
  assert.deepEqual(warm.results, cold.results)
  assert.equal(warm.receipt.rows_read.chunks, 1, '24 irrelevant source bodies must stay in SQLite')
  assert.equal(warm.receipt.rows_read.notes, 1)
  assert.equal(warm.receipt.rows_read.insights, 1)
  assert.equal(warm.receipt.lexical.path, 'postings')
  assert.equal(warm.receipt.lexical.maintenance_rows, 0)
  assert.equal(warm.receipt.lexical.corpus_passages, 27)
  assert.equal(cold.receipt.lexical.maintenance_rows, 27, 'only selected records are indexed')
  assert.deepEqual((await search('石英')).results.map(hit => hit.id), [source.id])
  assert.equal((await search('what is the')).receipt.rows_read.read_total, 0)
  assert.deepEqual((await search('qx_42', { limit: 1, offset: 1 })).results, warm.results.slice(1, 2))

  await initial.core.stop()
  app = await startCore(initial.dataDir)
  const reopened = await search()
  assert.deepEqual(reopened.results, warm.results)
  assert.equal(reopened.receipt.lexical.generation, warm.receipt.lexical.generation)
  assert.equal(reopened.receipt.lexical.maintenance_rows, 0)
  const db = new DatabaseSync(path.join(initial.dataDir, 'notebook.sqlite3'))
  try {
    assert.ok(db.prepare("DELETE FROM lexical_terms WHERE term='qx_42'").run().changes > 0)
  } finally { db.close() }
  const repaired = await search()
  assert.deepEqual(repaired.results, warm.results)
  assert.ok(repaired.receipt.lexical.generation > warm.receipt.lexical.generation)
  await request('PATCH', `/api/notes/${note.id}`, { title: 'Renamed', content: 'updated_note' })
  assert.deepEqual((await search('updated_note')).results.map(hit => hit.id), [note.id])
  await request('PATCH', `/api/sources/${source.id}`, { title: 'new_title_match' })
  assert.deepEqual((await search('new_title_match')).results.map(hit => hit.id), [source.id])
  assert.equal((await search('实验记录')).total_count, 0)
  await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}/insights/${insight.id}`)
  assert.deepEqual((await search()).results.map(hit => hit.id), [source.id])
  await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
  assert.equal((await search()).total_count, 0)
  await request('POST', `/api/notebooks/${a.id}/sources/${source.id}`, {})
  assert.deepEqual((await search()).results.map(hit => hit.id), [source.id])
  await request('DELETE', `/api/sources/${source.id}`)
  assert.equal((await search()).total_count, 0)
})

test('library search scopes parent records before relevance ranking and exact pagination', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(() => app.cleanup())
  const query = 'quartz'
  const provider = await mockProvider({ reply: () => `Context paragraph. ${'background '.repeat(170)}\n\nquartz at the end of the analysis.` })
  t.after(() => provider.close())
  const request = app.core.request.bind(app.core)
  const search = (fields = {}) => request('POST', searchPath, { query, ...fields })
  const unauthorized = await fetch(`http://127.0.0.1:${app.core.port}${searchPath}`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) })
  assert.equal(unauthorized.status, 401)
  const book = name => request('POST', '/api/notebooks', { name })
  const [a, b, c] = await Promise.all([book('A'), book('B'), book('Excluded C')])
  await request('PATCH', `/api/notebooks/${c.id}`, { archived: true })
  await request('POST', '/api/providers', { name: 'Deterministic local service', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture', is_default: true })
  const addSource = (title, notebook, content = query) => request('POST', '/api/sources', { title, kind: 'text', content, ...(notebook && { notebook_id: notebook.id }) })
  const shared = await request('POST', '/api/sources', { title: 'Shared field survey', kind: 'pdf', notebook_id: a.id,
    pages: [{ page: 1, text: `${'unrelated '.repeat(90)} quartz` }, { page: 2, text: 'quartz quartz quartz' }] })
  await request('POST', `/api/notebooks/${b.id}/sources/${shared.id}`, {})
  const onlyB = await addSource('Quartz', b, 'title-only match')
  const foreign = await addSource('Foreign source', c, 'quartz quartz quartz quartz quartz quartz')
  const unlinked = await addSource('Unlinked source')
  const noteA = await request('POST', '/api/notes', { notebook_id: a.id, title: 'Quartz note', content: '' })
  const noteB = await request('POST', '/api/notes', { notebook_id: b.id, title: 'Note B', content: `${'unrelated '.repeat(140)} quartz at the end.` })
  const template = await request('POST', '/api/transformations', { name: 'Reviewed analysis', prompt: 'Review the field record.' })
  const insightUrl = `/api/notebooks/${a.id}/sources/${shared.id}/insights`
  await waitForJob(request, await request('POST', insightUrl, { transformation_id: template.id }))
  const [insight] = await request('GET', insightUrl)
  const orphanInsightUrl = `/api/notebooks/${a.id}/sources/${unlinked.id}/insights`
  await request('POST', `/api/notebooks/${a.id}/sources/${unlinked.id}`, {})
  await waitForJob(request, await request('POST', orphanInsightUrl, { transformation_id: template.id }))
  const [orphanInsight] = await request('GET', orphanInsightUrl)
  await request('DELETE', `/api/notebooks/${a.id}/sources/${unlinked.id}`)
  const calls = provider.calls.length

  const scope = { notebook_ids: [a.id, b.id, a.id] }
  const all = await search(scope)
  const expected = [`source:${shared.id}`, `source:${onlyB.id}`, `note:${noteA.id}`, `note:${noteB.id}`, `insight:${insight.id}`]
  assert.deepEqual(all.results.map(key).sort(), expected.sort())
  assert.equal(all.total_count, expected.length)
  assert.equal(all.next_offset, null)
  assert.equal(all.results.find(hit => hit.id === shared.id).page, 2)
  assert.match(all.results.find(hit => hit.id === noteB.id).content, /quartz at the end/)
  assert.match(all.results.find(hit => hit.id === insight.id).content, /quartz at the end/)
  assert(all.results.every((hit, i) => i === 0 || all.results[i - 1].score >= hit.score))
  const pageOne = await search({ ...scope, limit: 2 })
  const pageTwo = await search({ ...scope, limit: 2, offset: pageOne.next_offset })
  const pageThree = await search({ ...scope, limit: 2, offset: pageTwo.next_offset })
  assert.deepEqual([pageOne.next_offset, pageTwo.next_offset, pageThree.next_offset], [2, 4, null])
  assert.deepEqual([...pageOne.results, ...pageTwo.results, ...pageThree.results], all.results)
  for (const offset of [5, 900]) {
    assert.deepEqual(await search({ ...scope, offset }), { results: [], mode: 'text', total_count: 5, next_offset: null })
  }
  assert.deepEqual(await search({ ...scope, notebook_ids: [b.id, a.id] }), all)
  for (const kind of ['source', 'note', 'insight']) {
    const filtered = await search({ ...scope, kinds: [kind] })
    assert.deepEqual(filtered.results.map(key).sort(), expected.filter(value => value.startsWith(`${kind}:`)).sort())
    assert.equal(filtered.total_count, filtered.results.length)
  }
  assert.deepEqual(await search({ ...scope, kinds: [] }), { results: [], mode: 'text', total_count: 0, next_offset: null })
  const global = await search()
  assert.deepEqual(global.results.map(key).sort(), [...expected, `source:${foreign.id}`, `source:${unlinked.id}`, `insight:${orphanInsight.id}`].sort())
  const noteTarget = global.results.find(hit => hit.id === noteB.id)
  assert.equal(noteTarget.notebook_id, b.id)
  assert.deepEqual(await request('GET', `/api/notes/${noteTarget.id}`), noteB)
  await assert.rejects(request('GET', '/api/notes/nonexistent'), err => err.status === 404)
  const insightTarget = global.results.find(hit => hit.id === orphanInsight.id)
  assert.deepEqual(await request('GET', `/api/sources/${insightTarget.source_id}/insights/${insightTarget.id}`), orphanInsight)
  await assert.rejects(request('GET', `/api/sources/${shared.id}/insights/${orphanInsight.id}`), err => err.status === 404)
  assert.deepEqual(await search({ notebook_ids: [] }), global)
  assert.deepEqual(await search({ notebook_id: a.id, notebook_ids: [b.id] }), all)
  assert.deepEqual((await search({ notebook_ids: [c.id] })).results.map(key), [`source:${foreign.id}`])
  assert.deepEqual(await search({ notebook_id: a.id, source_ids: [], include_insights: true }), { results: [], mode: 'text' })
  assert.equal(provider.calls.length, calls, 'text search never sends notebook data or query to a provider')

  const invalid = [
    [{ notebook_ids: [a.id, 'unknown-notebook'] }, 404], [{ notebook_ids: [null] }, 400],
    [{ notebook_ids: [''] }, 400], [{ notebook_ids: [b.id + ' '] }, 400],
    [{ notebook_ids: Array(51).fill(a.id) }, 400], [{ notebook_ids: 'all' }, 400],
    [{ notebook_ids: [a.id], source_ids: [] }, 400], [{ source_ids: [] }, 400],
    [{ notebookIds: [a.id] }, 400], [{ type: 'vector' }, 400], [{ search_sources: false }, 400],
    [{ notebook_id: '', notebook_ids: [] }, 400], [{ kinds: ['other'] }, 400],
    [{ limit: 0 }, 400], [{ limit: 51 }, 400], [{ offset: -1 }, 400], [{ offset: 1.5 }, 400],
  ]
  for (const [fields, status] of invalid) {
    await assert.rejects(search(fields), err => err.status === status, JSON.stringify(fields))
  }
  await request('DELETE', `/api/notebooks/${b.id}/sources/${shared.id}`)
  assert.deepEqual((await search({ notebook_ids: [b.id] })).results.map(key).sort(), [`note:${noteB.id}`, `source:${onlyB.id}`].sort())
  assert.equal((await search({ notebook_ids: [a.id] })).results.filter(hit => hit.id === shared.id).length, 1)
})

test('vector pages use only current in-scope indexed sources and send only the query', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(() => app.cleanup())
  const query = 'binding'
  let pause, fail = false
  const provider = await mockProvider({ beforeEmbed: async body => {
    if (body.input.length !== 1 || body.input[0] !== query) return
    if (fail) throw new Error('fixture embedding failed')
    pause?.arrived.resolve()
    await pause?.finish.promise
  } })
  t.after(() => provider.close())
  const request = app.core.request.bind(app.core)
  const [a, b, excluded] = await Promise.all(['A', 'B', 'Excluded'].map(name => request('POST', '/api/notebooks', { name })))
  const search = (data = {}) => request('POST', searchPath, { query, mode: 'vector', notebook_ids: [a.id, b.id], ...data })
  const source = (book, content, title = content) => request('POST', '/api/sources', { notebook_id: book.id, title, kind: 'text', content })
  const connect = (fields = {}) => request('POST', '/api/providers', { name: 'Fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture', embedding_model: 'embed-a', is_default: true, ...fields })
  const first = await request('POST', '/api/sources', { title: 'Shared fixture', notebook_id: a.id, kind: 'pdf', pages: [
    { page: 1, text: 'weak record, no strong keyword' }, { page: 2, text: '抗体 field strong' },
  ] })
  await request('POST', `/api/notebooks/${b.id}/sources/${first.id}`, {})
  const peer = await source(b, 'field lab with weak matching')
  const foreign = await source(excluded, '抗体 outside the chosen notebooks')
  const textOnly = await source(b, 'binding text without a vector')
  const embed = async (item, book) => waitForJob(request, await request('POST', `/api/sources/${item.id}/embed`, { notebook_id: book.id }))

  const fallback = await search()
  assert.equal(fallback.mode, 'text_fallback_no_embedding_model')
  assert.deepEqual(fallback.results.map(key), [`source:${textOnly.id}`])
  const connection = await connect({ api_key: 'p08-fixture-key-not-for-storage' })
  assert.equal((await search()).mode, 'text_fallback_no_index')
  assert.equal(provider.calls.length, 0)
  await Promise.all([embed(first, a), embed(peer, b), embed(foreign, excluded)])
  const calls = provider.calls.length
  await assert.rejects(search({ notebook_ids: [a.id, 'unknown'] }), error => error.status === 404)
  assert.equal((await search({ kinds: ['note'] })).mode, 'text_fallback_no_index')
  assert.equal((await search({ kinds: [] })).total_count, 0)
  assert.equal(provider.calls.length, calls)
  const firstPage = await search({ limit: 1 })
  assert.equal(firstPage.mode, 'vector')
  assert.equal(firstPage.total_count, 2)
  assert.equal(firstPage.next_offset, 1)
  assert.deepEqual(firstPage.results.map(hit => [key(hit), hit.page]), [[`source:${first.id}`, 2]])
  assert.match(firstPage.ranking_id, /^[0-9a-f]{64}$/)
  const secondPage = await search({ offset: 1, limit: 1 })
  assert.deepEqual(secondPage.results.map(key), [`source:${peer.id}`])
  assert.equal(secondPage.ranking_id, firstPage.ranking_id)
  assert.deepEqual(await search({ offset: 2 }), { results: [], mode: 'vector', total_count: 2, next_offset: null, ranking_id: firstPage.ranking_id })
  assert(provider.calls.slice(calls).every(call => call.path === '/v1/embeddings' && call.body.model === 'embed-a' &&
    JSON.stringify(call.body.input) === JSON.stringify([query])))
  const differentQuery = await search({ query: '抗体实验' })
  assert.equal(differentQuery.mode, 'vector')
  assert.notEqual(differentQuery.ranking_id, firstPage.ranking_id)

  fail = true
  assert.equal((await search()).mode, 'text_fallback_embedding_error')
  fail = false
  pause = { arrived: Promise.withResolvers(), finish: Promise.withResolvers() }
  const pending = search({ notebook_ids: [a.id] })
  try {
    await Promise.race([pause.arrived.promise, pending.then(() => assert.fail('vector search returned without embedding'))])
    await request('DELETE', `/api/notebooks/${a.id}/sources/${first.id}`)
  } finally { pause.finish.resolve() }
  assert.deepEqual(await pending, { results: [], mode: 'text_fallback_no_index', total_count: 0, next_offset: null })
  pause = undefined
  await connect({ id: connection.id, embedding_model: 'embed-b' })
  const beforeNewModel = provider.calls.length
  assert.equal((await search()).mode, 'text_fallback_no_index')
  assert.equal(provider.calls.length, beforeNewModel)
  const sqlite = (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))
  assert(sqlite.includes('notebook.sqlite3'))
  for (const file of sqlite) {
    assert(!(await readFile(path.join(app.dataDir, file))).includes(Buffer.from('p08-fixture-key-not-for-storage')))
  }
})

test('equal scores have stable identities across pages past legacy candidate limits and after reopening', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'Many matching records' })
  const ids = []
  for (const batch of [30, 30, 30, 16]) {
    const notes = await Promise.all(Array.from({ length: batch }, () => request('POST', '/api/notes', { notebook_id: book.id,
      title: 'Basalt field study', content: 'Basalt layers and quartz deposits.' })))
    ids.push(...notes.map(note => note.id))
  }
  const query = { notebook_ids: [book.id], query: 'basalt quartz', kinds: ['note'], limit: 50 }
  const pages = []
  let offset = 0
  do {
    const page = await request('POST', searchPath, { ...query, offset })
    assert.equal(page.total_count, ids.length)
    pages.push(page)
    offset = page.next_offset
  } while (offset !== null && pages.length < 5)
  assert.deepEqual(pages.map(page => page.next_offset), [50, 100, null])
  const results = pages.flatMap(page => page.results)
  assert.deepEqual(results.map(hit => hit.id), ids.sort())
  assert.equal(new Set(results.map(hit => hit.score)).size, 1)
  await app.core.stop()
  const restarted = await startCore(app.dataDir)
  try {
    assert.deepEqual(await restarted.core.request('POST', searchPath, { ...query, offset: 100 }), pages[2])
  } finally { await restarted.cleanup() }
})

test('staged and failed batch imports cannot enter search before atomic publication', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const marker = 'P08_ONLY_STAGED_HIT'
  const [a, b] = await Promise.all(['First', 'Second'].map(name => request('POST', '/api/notebooks', { name })))
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  let fail = true
  const provider = await mockProvider({ reply: () => `${marker} appears in generated notes`, beforeEmbed: async () => {
    if (!fail) return
    arrived.resolve()
    await release.promise
    throw new Error('fixture failed after creating in-memory insights')
  } })
  t.after(async () => { release.resolve(); await provider.close() })
  await request('POST', '/api/providers', { name: 'Fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture', embedding_model: 'fixture-embed', is_default: true })
  const template = await request('POST', '/api/transformations', { name: 'Prepared analysis', prompt: 'Summarize.' })
  const [job] = await request('POST', '/api/source-imports', { items: [{ kind: 'text', title: 'Prepared source', content: `${marker} raw text` }],
    notebook_ids: [a.id, b.id], transformation_ids: [template.id], embed: true })
  const find = notebook_ids => request('POST', searchPath, { query: marker, notebook_ids })
  const absent = { results: [], mode: 'text', total_count: 0, next_offset: null }
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('staged import did not reach its embedding phase'))])
    assert.equal((await request('GET', `/api/jobs/${job.id}`)).status, 'running')
    assert.deepEqual(await find([]), absent)
    assert.deepEqual(await find([a.id, b.id]), absent)
  } finally { release.resolve() }
  let failed = job
  for (let tries = 0; tries < 200 && ['queued', 'running'].includes(failed.status); tries++) {
    await delay(25)
    failed = await request('GET', `/api/jobs/${job.id}`)
  }
  assert.equal(failed.status, 'failed')
  assert.deepEqual(await find([]), absent)
  fail = false
  const completed = await waitForJob(request, await request('POST', `/api/jobs/${job.id}/retry`, {}))
  const published = await find([a.id, b.id])
  assert.equal(published.total_count, 2)
  assert.deepEqual(published.results.map(hit => hit.kind).sort(), ['insight', 'source'])
  assert(published.results.every(hit => (hit.source_id ?? hit.id) === completed.result.source_id))
  assert.deepEqual(await find([]), published)
})

// R3-T12 phase 2. The lexical index is a disposable cache: every maintenance
// outcome must be observable from GET /api/search/index and a cancelled or
// failed pass must never make the previously published state unqueryable.
const panel = request => request('GET', '/api/search/index')
const pageCount = (db, table = 'lexical_documents') => db.prepare(`SELECT count(*) n FROM ${table}`).get().n
const heavyPages = (count, repeats, marker) => Array.from({ length: count }, (_, i) => ({
  page: i + 1, text: `${'泵站流量测量 '.repeat(repeats)}page_${i}${i === count - 1 ? ` ${marker}` : ''}`,
}))

test('lexical maintenance applies edits incrementally and keeps the last published index intact while a batch fails', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const [a, b] = await Promise.all(['增量甲', '增量乙'].map(name => request('POST', '/api/notebooks', { name })))
  const renamed = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '基准标题', content: 'baseline_marker 稳定记录。' })
  const crossbook = await request('POST', '/api/sources', { notebook_id: b.id, kind: 'text', title: '跨本资料', content: 'crossbook_marker 范围记录。' })
  const reparsed = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '将重解析', content: 'reparse_before_marker 旧文本。' })
  const removed = await request('POST', '/api/notes', { notebook_id: a.id, title: '将删除', content: 'delete_me_marker' })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const search = (query, fields = {}) => request('POST', searchPath, { query, mode: 'text', explain: true, ...fields })
    const original = await search('baseline_marker')
    await waitUntilIndexed(db, 4)
    assert.equal(original.receipt.lexical.path, 'postings')
    const untouched = db.prepare('SELECT doc,record_id FROM lexical_documents WHERE owner_id=? ORDER BY doc LIMIT 1').get(crossbook.id)
    const generation = db.prepare('SELECT generation FROM lexical_meta').get().generation
    db.exec(`CREATE TRIGGER hold_lexical_batches BEFORE INSERT ON lexical_terms
      WHEN (SELECT generation FROM lexical_meta) >= ${generation}
      BEGIN SELECT RAISE(ABORT,'hold for incremental assertion'); END;`)
    await request('PATCH', `/api/sources/${renamed.id}`, { title: 'renamed_marker_title' })
    const added = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '新增资料', content: 'added_marker 新增文本。' })
    await request('POST', `/api/notebooks/${a.id}/sources/${crossbook.id}`, {})
    await request('DELETE', `/api/notes/${removed.id}`)
    // Re-parse replaces the source's chunk rows; the delete/insert triggers
    // must dirty exactly that source without touching any other document.
    db.prepare('DELETE FROM chunks WHERE source_id=?').run(reparsed.id)
    db.prepare('INSERT INTO chunks(id,source_id,content,page,ordinal,start_char,end_char,content_hash) VALUES(?,?,?,?,?,?,?,?)')
      .run(`reparsed-${reparsed.id}`, reparsed.id, 'reparse_after_marker 新文本。', 1, 0, 0, 11, 'reparse-hash-after')
    const during = await search('added_marker reparse_after_marker renamed_marker_title')
    assert.equal(during.receipt.lexical.path, 'scan', 'a failed batch must not publish a partial index')
    assert.equal(during.receipt.lexical.fallback, 'maintenance_failed')
    assert.deepEqual(during.results.map(key).sort(), [`source:${renamed.id}`, `source:${reparsed.id}`, `source:${added.id}`].sort())
    assert.ok(db.prepare('SELECT count(*) n FROM lexical_dirty').get().n > 0, 'failed work stays pending')
    assert.ok(db.prepare("SELECT count(*) n FROM lexical_terms WHERE term='baseline_marker'").get().n > 0, 'the old published postings survive')
    assert.ok(db.prepare("SELECT count(*) n FROM lexical_terms WHERE term='crossbook_marker'").get().n > 0, 'unrelated postings survive')
    assert.equal(db.prepare('SELECT doc FROM lexical_documents WHERE owner_id=? ORDER BY doc LIMIT 1').get(crossbook.id).doc, untouched.doc, 'unrelated documents are never re-tokenized')
    db.exec('DROP TRIGGER hold_lexical_batches')
    const after = await search('baseline_marker')
    assert.equal(after.receipt.lexical.path, 'postings')
    assert.ok(after.receipt.lexical.generation > generation)
    assert.deepEqual((await search('added_marker reparse_after_marker renamed_marker_title')).results.map(key).sort(), [`source:${renamed.id}`, `source:${reparsed.id}`, `source:${added.id}`].sort())
    assert.equal((await search('reparse_before_marker')).total_count, 0)
    assert.equal((await search('delete_me_marker')).total_count, 0)
    assert.deepEqual((await search('crossbook_marker', { notebook_ids: [a.id] })).results.map(key), [`source:${crossbook.id}`])
    assert.equal((await search('reparse_after_marker', { notebook_ids: [b.id] })).total_count, 0)
    assert.equal(db.prepare('SELECT doc FROM lexical_documents WHERE owner_id=? ORDER BY doc LIMIT 1').get(crossbook.id).doc, untouched.doc)
  } finally { db.close() }
})

test('an interrupted background build resumes from its checkpoint and never serves a half-built index', { timeout: 45_000 }, async t => {
  const app = await startCore()
  let reopened
  t.after(async () => { if (reopened) await reopened.cleanup(); await app.cleanup() })
  const request = app.core.request.bind(app.core)
  const marker = 'interrupt_last_page_marker'
  const source = await request('POST', '/api/sources', { title: 'Interrupted build', kind: 'pdf', pages: heavyPages(600, 350, marker) })
  const file = path.join(app.dataDir, 'notebook.sqlite3')
  const db = new DatabaseSync(file)
  const total = db.prepare('SELECT count(*) n FROM chunks').get().n
  let committed = []
  try {
    const started = Date.now()
    for (;;) {
      const documents = pageCount(db)
      if (documents >= 128) break
      assert.ok(Date.now() - started < 20_000, 'background build never started')
      await delay(20)
    }
    committed = db.prepare('SELECT doc,record_id FROM lexical_documents ORDER BY doc').all()
    assert.ok(committed.length < total, `build finished before it could be interrupted (${committed.length})`)
    const killed = once(app.core.child, 'exit')
    assert(app.core.child.kill('SIGKILL'))
    await killed
  } finally { db.close() }
  reopened = await startCore(app.dataDir)
  const read = reopened.core.request.bind(reopened.core)
  const check = new DatabaseSync(file)
  try {
    const survived = check.prepare('SELECT doc,record_id FROM lexical_documents ORDER BY doc').all()
    assert.ok(survived.length >= committed.length, 'committed rows survive the interruption')
    for (const row of committed) assert.ok(survived.some(item => item.record_id === row.record_id && item.doc === row.doc), `committed row ${row.record_id} was not preserved`)
    assert.ok(pageCount(check, 'lexical_dirty') > 0, 'the checkpoint keeps the remaining rows')
    const first = await read('POST', searchPath, { query: marker, mode: 'text', explain: true })
    assert.equal(first.receipt.lexical.path, 'scan', 'the first query must not wait for the resumed build')
    assert.equal(first.receipt.lexical.fallback, 'background_build')
    assert.equal(first.receipt.rows_read.maintenance, 0)
    assert.deepEqual(first.results.map(hit => [key(hit), hit.page]), [[`source:${source.id}`, 600]])
    await waitUntilIndexed(check, total)
    const indexed = await read('POST', searchPath, { query: marker, mode: 'text', explain: true })
    assert.equal(indexed.receipt.lexical.path, 'postings')
    assert.deepEqual(indexed.results, first.results)
    const finished = check.prepare('SELECT doc,record_id FROM lexical_documents ORDER BY doc').all()
    for (const row of committed) assert.ok(finished.some(item => item.record_id === row.record_id && item.doc === row.doc), `resume re-tokenized an already completed row ${row.record_id}`)
  } finally { check.close() }
})

test('a failed background maintenance batch stays pending and observable until a retry completes it', { timeout: 45_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const source = await request('POST', '/api/sources', { title: '失败重试', kind: 'pdf', pages: heavyPages(1200, 60, 'retry_last_page_marker') })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const total = db.prepare('SELECT count(*) n FROM chunks').get().n
  try {
    const generation = db.prepare('SELECT generation FROM lexical_meta').get().generation
    db.exec(`CREATE TRIGGER reject_third_lexical_batch BEFORE INSERT ON lexical_terms
      WHEN (SELECT generation FROM lexical_meta) > ${generation + 1}
      BEGIN SELECT RAISE(ABORT,'injected batch failure'); END;`)
    let status
    for (let i = 0; i < 400; i++) {
      status = (await panel(request)).lexical
      if (status.phase === 'failed' && !status.building) break
      await delay(25)
    }
    assert.equal(status.phase, 'failed')
    assert.match(status.reason, /维护失败/)
    assert.equal(status.index_ready, false, 'a failed pass must not claim readiness')
    assert.equal(status.maintenance, true)
    assert.equal(status.building, false)
    assert.ok(status.pending > 512)
    assert.ok(pageCount(db, 'lexical_dirty') > 512)
    assert.equal(pageCount(db), 256)
    const search = () => request('POST', searchPath, { query: 'retry_last_page_marker', mode: 'text', explain: true })
    const during = await search()
    assert.equal(during.receipt.lexical.path, 'scan')
    assert.deepEqual(during.results.map(key), [`source:${source.id}`])
    db.exec('DROP TRIGGER reject_third_lexical_batch')
    await search()
    await waitUntilIndexed(db, total)
    let ready
    for (let i = 0; i < 400; i++) {
      ready = (await panel(request)).lexical
      if (ready.index_ready) break
      await delay(25)
    }
    assert.equal(ready.index_ready, true)
    assert.equal(ready.maintenance, false)
    assert.equal(ready.reason, null)
    assert.equal(ready.phase, 'idle')
    const repaired = await search()
    assert.equal(repaired.receipt.lexical.path, 'postings')
    assert.deepEqual(repaired.results, during.results)
  } finally { db.close() }
})

test('cancelling lexical maintenance stops the work, keeps the previous state queryable and reports why', { timeout: 60_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const source = await request('POST', '/api/sources', { title: '取消维护', kind: 'pdf', pages: heavyPages(600, 200, 'cancel_first_page_marker') })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const chunks = () => db.prepare('SELECT count(*) n FROM chunks').get().n
  try {
    const firstSize = chunks()
    const cancelled = await request('POST', '/api/search/index', { lexical: 'cancel' })
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.lexical.phase, 'cancelled')
    assert.match(cancelled.lexical.reason, /取消/)
    assert.equal(cancelled.lexical.index_ready, false)
    assert.equal(cancelled.lexical.maintenance, true)
    assert.ok(cancelled.lexical.pending > 0)
    await delay(1500)
    assert.equal(pageCount(db), 0, 'the automatic pass after an import must respect the cancellation')
    const stopped = await panel(request)
    assert.equal(stopped.lexical.phase, 'cancelled')
    assert.equal(stopped.lexical.index_ready, false)
    const search = () => request('POST', searchPath, { query: 'page_599', mode: 'text', explain: true })
    const during = await search()
    assert.equal(during.receipt.lexical.path, 'scan')
    assert.deepEqual(during.results.map(key), [`source:${source.id}`])
    await waitUntilIndexed(db, firstSize)
    const after = await panel(request)
    assert.equal(after.lexical.phase, 'idle')
    assert.equal(after.lexical.index_ready, true)
    assert.equal(after.lexical.maintenance, false)
    assert.equal(after.lexical.reason, null)
    const done = await search()
    assert.equal(done.receipt.lexical.path, 'postings')
    assert.deepEqual(done.results, during.results)

    // A second, heaviest source is cancelled while its background pass is
    // already committing batches: the worker must stop, not finish the pass.
    const second = await request('POST', '/api/sources', { title: '取消中途', kind: 'pdf', pages: heavyPages(600, 600, 'cancel_midway_page_marker') })
    const totalSize = chunks()
    const started = Date.now()
    for (;;) {
      const documents = pageCount(db)
      if (documents >= firstSize + 128 * 2) break
      assert.ok(Date.now() - started < 30_000, 'the second background build never reached two batches')
      await delay(20)
    }
    const midway = await request('POST', '/api/search/index', { lexical: 'cancel' })
    assert.equal(midway.lexical.phase, 'cancelled')
    assert.match(midway.lexical.reason, /取消/)
    await delay(1500)
    assert.ok(pageCount(db) < totalSize, 'a cancelled pass must stop before completing')
    const midwayStatus = await panel(request)
    assert.equal(midwayStatus.lexical.phase, 'cancelled')
    assert.equal(midwayStatus.lexical.index_ready, false)
    const midwaySearch = await request('POST', searchPath, { query: 'cancel_midway_page_marker', mode: 'text', explain: true })
    assert.equal(midwaySearch.receipt.lexical.path, 'scan')
    assert.deepEqual(midwaySearch.results.map(key), [`source:${second.id}`])
    await request('POST', searchPath, { query: 'page_0', mode: 'text', explain: true })
    await waitUntilIndexed(db, totalSize)
    const resumed = await request('POST', searchPath, { query: 'cancel_midway_page_marker', mode: 'text', explain: true })
    assert.equal(resumed.receipt.lexical.path, 'postings')
    assert.deepEqual(resumed.results, midwaySearch.results)
  } finally { db.close() }
})
