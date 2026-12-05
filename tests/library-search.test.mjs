import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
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
  await assert.rejects(search({ kinds: ['note'] }), error => error.status === 400)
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
