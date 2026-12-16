// R4-T10 (joint R3-T12 / R3-T31 / R3-T11): a broad high-frequency query must
// rank from the precomputed postings first and fetch only the page bodies, a
// single unrelated note must not disable that path, an owner-scoped query must
// de-duplicate a source shared by two notebooks, and an index that is not
// ready must degrade explicitly while still answering from the live scope.
//
// Every assertion is made on the real HTTP path. The exhaustive reference is
// `mode: hybrid` with no embedding provider configured: in this product that
// is the documented text fallback, which ranks every scoped candidate body
// with the same BM25 definition, so `results`, `total_count` and
// `next_offset` must match the indexed path exactly.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { startCore } from './fixtures.mjs'

const searchPath = '/api/search'
const panelPath = '/api/search/index'
const key = hit => `${hit.kind}:${hit.id}`

async function waitReady(request, documents) {
  for (let tries = 0; tries < 600; tries++) {
    const { lexical } = await request('GET', panelPath)
    if (lexical.index_ready && lexical.documents >= documents) return lexical
    await delay(25)
  }
  assert.fail(`lexical index did not become ready for ${documents} documents`)
}

async function waitUntilIndexed(db, documents) {
  for (let tries = 0; tries < 600; tries++) {
    const { pending, documents: have } = db.prepare(`SELECT
      (SELECT count(*) FROM lexical_dirty) pending,
      (SELECT count(*) FROM lexical_documents) documents`).get()
    if (pending === 0 && have >= documents) return
    await delay(25)
  }
  assert.fail(`lexical index did not finish for ${documents} documents`)
}

// One corpus where a single term appears in every passage. ≥512 passages makes
// the historical implementation take the broad-match plan, which is exactly
// the case that used to read every candidate body.
async function broadCorpus(request, name = 'Broad') {
  const book = await request('POST', '/api/notebooks', { name })
  const sources = 20
  const pages = 30
  for (let s = 0; s < sources; s++) {
    await request('POST', '/api/sources', {
      notebook_id: book.id, title: `Volume ${s}`, kind: 'pdf',
      pages: Array.from({ length: pages }, (_, i) => ({
        page: i + 1,
        text: `drift calibration station_${s}_${i} 校准记录 drift ${'measurement phrase '.repeat(8)}`,
      })),
    })
  }
  return { book, passages: sources * pages }
}

// The exhaustive reference for the same body. No provider is configured, so a
// hybrid request documents itself as the text fallback and ranks every body.
async function exhaustive(request, body) {
  const oracle = await request('POST', searchPath, { ...body, mode: 'hybrid' })
  assert.equal(oracle.mode, 'text_fallback_no_embedding_model', 'the reference runs the exhaustive text fallback')
  return oracle
}

test('R4-T10: a broad high-frequency query ranks first and fetches only the page bodies', { timeout: 90_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const { passages } = await broadCorpus(request)
  await waitReady(request, passages)
  const body = { query: 'drift', mode: 'text', explain: true, limit: 10 }
  const indexed = await request('POST', searchPath, body)
  const oracle = await exhaustive(request, body)
  assert.equal(indexed.receipt.lexical.path, 'scope_scan', 'a broad match keeps the historical plan name')
  assert.equal(indexed.receipt.lexical.scored_from_index, true, 'a ready index must rank from the postings')
  assert.ok(indexed.receipt.rows_read.chunks <= body.limit,
    `only the page bodies may be read, got ${indexed.receipt.rows_read.chunks} of ${passages}`)
  assert.equal(indexed.total_count, oracle.total_count)
  assert.deepEqual(indexed.results, oracle.results, 'identical hits, order and scores')
  assert.deepEqual(indexed.next_offset, oracle.next_offset)

  // A page outside the ranked records needs no body at all.
  const far = await request('POST', searchPath, { ...body, offset: 100_000 })
  assert.equal(far.receipt.rows_read.chunks, 0, 'an empty page must not read every body')
  assert.equal(far.receipt.rows_read.read_total, 0)
  assert.equal(far.total_count, oracle.total_count)
  assert.deepEqual(far.results, [])
  assert.equal(far.next_offset, null)

  // The second page still matches the exhaustive ranking and reads only its own bodies.
  const second = await request('POST', searchPath, { ...body, limit: 5, offset: 5 })
  const secondOracle = await exhaustive(request, { ...body, limit: 5, offset: 5 })
  assert.ok(second.receipt.rows_read.chunks <= 5)
  assert.deepEqual(second.results, secondOracle.results)
})

test('R4-T10: one unrelated note neither disables indexed ranking nor multiplies body reads', { timeout: 90_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const { book, passages } = await broadCorpus(request, 'Note mix')
  await waitReady(request, passages)
  const body = { query: 'drift', mode: 'text', explain: true, limit: 10 }
  const before = await request('POST', searchPath, body)
  assert.equal(before.receipt.lexical.scored_from_index, true)
  const rowsBefore = before.receipt.rows_read.chunks
  await request('POST', '/api/notes', { notebook_id: book.id, title: 'Unrelated note', content: 'no matching term in this note' })
  const after = await request('POST', searchPath, body)
  assert.equal(after.receipt.lexical.scored_from_index, true, 'a note in scope must not disable indexed ranking')
  assert.equal(after.receipt.lexical.index_state, 'ready')
  assert.equal(after.receipt.rows_read.chunks, rowsBefore, 'the note must not change how many bodies are read')
  assert.ok(after.receipt.rows_read.chunks <= body.limit, `page bodies only, got ${after.receipt.rows_read.chunks}`)
  assert.equal(after.receipt.rows_read.notes, 0, 'an unmatched note is never read back')
  // The note is part of the scope, so the corpus size (and every absolute
  // score) shifts; the hit set and its order must not.
  const order = hits => hits.map(hit => [hit.kind, hit.id, hit.chunk_id ?? null, hit.page ?? null])
  assert.deepEqual(order(after.results), order(before.results), 'the same records rank in the same order')
  assert.deepEqual(after.results, (await exhaustive(request, body)).results)
  // The note is indexed, not re-scanned on every query.
  const clean = await request('POST', searchPath, body)
  assert.equal(clean.receipt.lexical.maintenance_rows, 0)
  assert.equal(clean.receipt.lexical.index_state, 'ready')
})

test('R4-T10: owner-scoped stats de-duplicate a source shared by two notebooks', { timeout: 60_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const a = await request('POST', '/api/notebooks', { name: 'Scope A' })
  const b = await request('POST', '/api/notebooks', { name: 'Scope B' })
  const shared = await request('POST', '/api/sources', {
    notebook_id: a.id, title: 'Shared field survey', kind: 'pdf',
    pages: [{ page: 1, text: 'quartz quartz quartz shared field record' }],
  })
  await request('POST', `/api/notebooks/${b.id}/sources/${shared.id}`, {})
  for (let i = 0; i < 6; i++) {
    await request('POST', '/api/sources', { notebook_id: a.id, title: `A ${i}`, kind: 'text', content: `quartz${' quartz'.repeat(i)} alpha` })
  }
  for (let i = 0; i < 4; i++) {
    await request('POST', '/api/sources', { notebook_id: b.id, title: `B ${i}`, kind: 'text', content: `quartz${' quartz'.repeat(i + 1)} beta` })
  }
  const documents = 1 + 6 + 4
  // Small scopes build on the first search instead of the background worker.
  await request('POST', searchPath, { query: 'quartz', mode: 'text', explain: true, limit: 1 })
  await waitReady(request, documents)
  const cases = [
    { name: 'global', scope: {}, records: documents },
    { name: 'A only', scope: { notebook_ids: [a.id] }, records: 7 },
    { name: 'B only', scope: { notebook_ids: [b.id] }, records: 5 },
    { name: 'A and B once each', scope: { notebook_ids: [b.id, a.id, a.id] }, records: documents },
  ]
  for (const item of cases) {
    const body = { query: 'quartz', mode: 'text', explain: true, kinds: ['source'], limit: 20, ...item.scope }
    const indexed = await request('POST', searchPath, body)
    assert.equal(indexed.receipt.lexical.scored_from_index, true, `${item.name}: indexed ranking`)
    assert.equal(indexed.total_count, item.records, `${item.name}: distinct records`)
    assert.equal(indexed.receipt.lexical.corpus_passages, item.records,
      `${item.name}: a source shared by two notebooks must be counted once`)
    const oracle = await exhaustive(request, body)
    assert.deepEqual(indexed.results, oracle.results, `${item.name}: identical ranking`)
    assert.deepEqual(indexed.next_offset, oracle.next_offset, `${item.name}: identical pagination`)
  }
  const scopedA = await request('POST', searchPath, { query: 'quartz', mode: 'text', explain: true, kinds: ['source'], limit: 20, notebook_ids: [a.id] })
  assert.equal(scopedA.results.filter(hit => hit.id === shared.id).length, 1, 'the shared source appears once per scope')
})

test('R4-T10: an index that is not ready degrades explicitly and still returns the full ranking', { timeout: 90_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const marker = 'R410_NOT_READY_MARKER'
  const source = await request('POST', '/api/sources', {
    title: 'Pending index', kind: 'pdf',
    pages: Array.from({ length: 600 }, (_, i) => ({ page: i + 1, text: `station_${i} 压力测量 ${i === 599 ? marker : ''}` })),
  })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec("CREATE TRIGGER hold_r410 BEFORE INSERT ON lexical_terms BEGIN SELECT RAISE(ABORT,'hold'); END;")
    const body = { query: marker, mode: 'text', explain: true }
    const during = await request('POST', searchPath, body)
    assert.equal(during.receipt.lexical.path, 'scan', 'a query with an unready index reads the live scope')
    assert.equal(typeof during.receipt.lexical.fallback, 'string')
    assert.equal(during.receipt.lexical.scored_from_index, false)
    assert.equal(typeof during.receipt.lexical.index_state, 'string')
    assert.notEqual(during.receipt.lexical.index_state, 'ready')
    assert.deepEqual(during.results.map(hit => [key(hit), hit.page]), [[`source:${source.id}`, 600]])
    assert.deepEqual(during.results, (await exhaustive(request, body)).results, 'degraded results stay exhaustive and correct')
    db.exec('DROP TRIGGER hold_r410')
    await waitUntilIndexed(db, 600)
    const after = await request('POST', searchPath, body)
    assert.equal(after.receipt.lexical.index_state, 'ready')
    assert.equal(after.receipt.lexical.scored_from_index, true)
    assert.equal(after.receipt.rows_read.chunks, 1, 'only the matching body is read once the index is ready')
    assert.deepEqual(after.results, during.results, 'the indexed and degraded rankings agree')
  } finally { db.close() }
})
