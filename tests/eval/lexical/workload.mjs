import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { elapsed, summary, exhaustiveParity } from './metrics.mjs'

// Keep the original generator, source order and marker spacing. Scale inputs
// hash identically to the first T12 benchmark regardless of the index format.
export const sources = 100
export const narrow = 5
const cases = 12
const marker = index => `zqxplant${String(index).padStart(8, '0')}`

export async function seed(core, size) {
  const pages = size / sources
  const started = performance.now()
  const input = createHash('sha256')
  const books = []
  for (const name of ['Selected', 'Other']) books.push(await core.request('POST', '/api/notebooks', { name }))
  const ids = []
  for (let s = 0; s < sources; s++) {
    const payload = {
      title: `Calibration ${String(s).padStart(3, '0')}`,
      kind: 'pdf',
      pages: Array.from({ length: pages }, (_, i) => ({
        page: i + 1,
        text: `${marker(s * pages + i)} calibration drift continuous cell cultures photosynthesis reactor sampling 定期校准记录。`,
      })),
    }
    const index = s < narrow ? 0 : 1
    input.update(JSON.stringify([index, payload])).update('\n')
    const source = await core.request('POST', '/api/sources', { notebook_id: books[index].id, ...payload })
    ids.push(source.id)
  }
  return { size, pages, importedAt: performance.now(), ids, scope: { notebook_ids: [books[0].id] }, input_sha256: input.digest('hex'), import_ms: elapsed(started) }
}

export async function measure(core, corpus, index, selected, cold = false) {
  const { pages, size } = corpus
  const count = selected ? narrow * pages : size
  const query = marker(index)
  const body = { query, mode: 'text', limit: 12, explain: true, ...(selected ? corpus.scope : {}) }
  const start = performance.now()
  const page = await core.request('POST', '/api/search', body)
  const http_ms = elapsed(start)
  const { lexical, rows_read, sql, elapsed_us } = page.receipt
  const expectedCount = selected && index >= narrow * pages ? 0 : 1
  if (cold && lexical.path === 'scan') {
    assert.equal(lexical.fallback, 'background_build')
    assert.equal(lexical.maintenance_rows, 0)
    assert.equal(rows_read.chunks, count)
  } else {
    assert.equal(lexical.path, 'postings')
    assert.equal(lexical.corpus_passages, count)
    assert.equal(rows_read.chunks, expectedCount)
    if (!cold) assert.equal(lexical.maintenance_rows, 0)
  }
  assert.equal(page.total_count, expectedCount)
  assert.equal(rows_read.maintenance, lexical.maintenance_rows)
  assert.equal(rows_read.read_total, rows_read.chunks + lexical.maintenance_rows)
  assert.equal(page.results.length, expectedCount)
  if (expectedCount) {
    const [hit] = page.results
    assert.equal(hit.id, corpus.ids[Math.floor(index / pages)])
    assert.equal(hit.page, index % pages + 1)
    assert.equal(hit.content.split(' ')[0], query)
  }
  return { marker: query, http_ms, hits: page.total_count, rows_read, lexical, sql, elapsed_us }
}

export async function warmSearches(core, corpus, confirmed) {
  const warm = {}
  for (const selected of [false, true]) {
    const rows = []
    const count = selected ? narrow * corpus.pages : corpus.size
    for (let i = 0; i < cases; i++) {
      const index = Math.floor(i * (count - 1) / (cases - 1))
      rows.push(!selected && i === 0 ? confirmed : await measure(core, corpus, index, selected))
    }
    warm[selected ? 'selected' : 'global'] = {
      passages: count, markers: rows.length, top1_exact: rows.reduce((n, r) => n + r.hits, 0),
      ...summary(rows), samples: rows,
    }
  }
  return warm
}

// Keep common terms separate from exact markers: every passage matches.
// Compare the contents, ordering, scores and pagination to exhaustive BM25.
export async function frequentSearches(core, corpus) {
  const frequent = {}
  for (const selected of [true, false]) {
    const rows = []
    const scopeIds = new Set(corpus.ids.slice(0, selected ? narrow : sources))
    for (const query of ['校准 calibration', 'sampling', '定期']) {
      const body = { ...(selected ? corpus.scope : {}), query, mode: 'text', limit: 3, offset: 1, explain: true }
      const start = performance.now()
      const page = await core.request('POST', '/api/search', body)
      const http_ms = elapsed(start)
      assert.equal(page.total_count, scopeIds.size)
      assert.equal(page.results.length, body.limit)
      assert.ok(page.results.every(hit => scopeIds.has(hit.id)))
      const { lexical, rows_read, sql, elapsed_us } = page.receipt
      assert.equal(lexical.maintenance_rows, 0)
      // Every record matches these terms. A large corpus must use the
      // broad-match plan, while rare marker lookups above must use postings.
      assert.equal(lexical.path, scopeIds.size * corpus.pages >= 512 ? 'scope_scan' : 'postings')
      assert.equal(lexical.corpus_passages, scopeIds.size * corpus.pages)
      const exhaustive = await exhaustiveParity(core, body, page)
      rows.push({ query, http_ms, hits: page.total_count, rows_read, lexical, sql, elapsed_us, exhaustive })
    }
    frequent[selected ? 'selected' : 'global'] = {
      passages: scopeIds.size * corpus.pages, ...summary(rows), samples: rows,
    }
  }
  return frequent
}
