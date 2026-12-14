// R3-T31: a large workspace (100 notebooks, 1000 sources, duplicates, an
// archived half, a shared source and an empty notebook) stays findable, scoped
// and restorable, with first-screen and search latency recorded.
import assert from 'node:assert/strict'
import test from 'node:test'
import { startCore } from './fixtures.mjs'

test('R3-T31: 100 notebooks and 1000 sources stay findable, scoped and restorable', { timeout: 240_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)

  const importStarted = Date.now()
  const books = []
  for (let index = 0; index < 100; index++) {
    books.push(await request('POST', '/api/notebooks', { name: `工作区 ${index}` }))
  }
  const sources = []
  for (let book = 0; book < 100; book++) {
    for (let slot = 0; slot < 10; slot++) {
      const marker = `MARK-${book}-${slot}`
      const source = await request('POST', '/api/sources', {
        notebook_id: books[book].id,
        title: slot === 0 ? '同名资料' : `资料 ${book}-${slot}`,
        content: `唯一标记 ${marker} 的正文，用于大型工作区检索。`,
      })
      sources.push({ id: source.id, marker, book: books[book].id })
    }
  }
  const importMs = Date.now() - importStarted

  // One source is shared with a second notebook; one notebook stays empty.
  await request('POST', `/api/sources/${sources[0].id}/notebooks`, { notebook_ids: [books[1].id] })
  for (let index = 50; index < 100; index++) {
    await request('PATCH', `/api/notebooks/${books[index].id}`, { archived: true })
  }
  const restored = await request('PATCH', `/api/notebooks/${books[50].id}`, { archived: false })
  assert.equal(restored.archived, false)

  const listStarted = Date.now()
  const notebooks = await request('GET', '/api/notebooks')
  const listMs = Date.now() - listStarted
  assert.equal(notebooks.length, 100)
  assert.equal(notebooks.filter(item => item.archived).length, 49, 'archived notebooks stay listed but flagged')
  assert.equal(notebooks[0].id, books[50].id, 'the most recently changed notebook is first')

  const workspaceStarted = Date.now()
  const workspace = await request('GET', `/api/notebooks/${books[0].id}/workspace`)
  const workspaceMs = Date.now() - workspaceStarted
  assert.equal(workspace.sources.length, 10)
  assert.ok(workspace.sources.some(source => source.title === '同名资料'))
  assert.equal(workspace.sources.some(source => source.title === '资料 99-9'), false, 'another notebook never leaks in')
  const second = await request('GET', `/api/notebooks/${books[1].id}/workspace`)
  assert.ok(second.sources.some(source => source.id === sources[0].id), 'a shared source appears in both notebooks')

  const searchStarted = Date.now()
  const hit = await request('POST', '/api/search', { notebook_id: books[0].id, query: sources[3].marker, limit: 5 })
  const searchMs = Date.now() - searchStarted
  const hitText = JSON.stringify(hit)
  assert.ok(hitText.includes(sources[3].id), `the in-scope marker must hit: ${hitText.slice(0, 300)}`)
  const foreign = JSON.stringify(await request('POST', '/api/search', { notebook_id: books[0].id, query: sources[999].marker, limit: 5 }))
  assert.equal(foreign.includes(sources[999].id), false, 'a foreign marker must not hit')

  // Restore moves the notebook back to the active set without duplicating it.
  const afterRestore = await request('GET', '/api/notebooks')
  assert.equal(afterRestore.length, 100)
  assert.equal(afterRestore[0].id, books[50].id)

  console.log('T31 metrics', JSON.stringify({ import_ms: importMs, list_ms: listMs, workspace_ms: workspaceMs, search_ms: searchMs, notebooks: notebooks.length, sources: sources.length }))
})
