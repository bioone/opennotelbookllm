// T04 (first slice): block level structure and reading order for a native PDF
// text layer. The fixture page is deliberately not readable by a plain
// "left half first, then right half" sweep: it has a full-width title, two
// columns, and a full-width summary below them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { startCore } from './fixtures.mjs'
import { registerStructuredPdf } from './eval/document-gold/structured-pdf.mjs'
import { registerLayoutGold } from './eval/document-gold/layout.mjs'
import { twoColumnPdf, TWO_COLUMN_BLOCKS } from './doc-block-fixture.mjs'

async function finished(request, receipt) {
  for (let tries = 0; tries < 200; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`Import did not finish: ${receipt.id}`)
}

let extractor
// Stages the bytes exactly as the desktop main process does, runs the real
// PDF.js extractor over them and hands the result back to the core.
async function importFile(app, book, name, bytes) {
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const asset = `${randomUUID()}${path.extname(name)}`
  await writeFile(path.join(stage, asset), bytes)
  const request = app.core.request.bind(app.core)
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name, asset }], notebook_ids: [book.id], embed: false,
  })
  extractor ??= await import('../apps/desktop/electron/extract.mjs')
  const extracted = await extractor.extractFile(path.join(stage, asset))
  await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: extracted.pages.map(page => ({ page: page.page, text: page.text })),
    geometry: Object.fromEntries(extracted.pages.filter(page => page.geometry)
      .map(page => [String(page.page), page.geometry])),
  })
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  const sources = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources
  return { request, extracted, source: sources.find(item => item.title === name) }
}

registerStructuredPdf(importFile)
registerLayoutGold(importFile)

test('T04-B: a two column page is read band by band, not half by half', { timeout: 60_000 }, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'on-doc-blocks-'))
  const app = await startCore(dataDir)
  let reopened
  // Stop every core before deleting the workspace: a live core holds the WAL.
  t.after(async () => {
    if (reopened) await reopened.cleanup()
    await app.cleanup()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  })
  const book = await app.core.request('POST', '/api/notebooks', { name: '块结构' })
  const { request, extracted, source } = await importFile(app, book, 'two-column.pdf', twoColumnPdf())
  assert.ok(source, 'the fixture was not imported')

  // The extractor must really hand over one glyph box per drawn line, and the
  // title must really cross the gutter, otherwise the fixture proves nothing.
  const items = extracted.pages[0].geometry.items
  assert.equal(items.length, 6, 'one text item per drawn line')
  const title = items[0]
  const rightColumn = items[3]
  assert.ok(title.x + title.width > rightColumn.x,
    `the title must cross the gutter: ${title.x + title.width} <= ${rightColumn.x}`)

  const detail = await request('GET', `/api/sources/${source.id}`)
  assert.ok(Array.isArray(detail.blocks), 'GET /api/sources/:id must expose the block structure')
  const blocks = detail.blocks
  assert.deepEqual(blocks.map(block => block.text), TWO_COLUMN_BLOCKS)
  // A left-then-right sweep would place the full-width summary before the right
  // column; a single y-sorted sweep would interleave the two columns.
  assert.deepEqual(blocks.map(block => block.ordinal), [0, 1, 2, 3])
  assert.deepEqual(blocks.map(block => block.kind), ['title', 'paragraph', 'paragraph', 'paragraph'])
  assert.deepEqual(blocks.map(block => block.line_count), [1, 2, 2, 1])
  assert.deepEqual(blocks.map(block => block.page), [1, 1, 1, 1])
  // The column split is recorded, so the order can be explained afterwards.
  assert.deepEqual(blocks.map(block => [block.column, block.column_index]), [[0, -1], [1, 0], [1, 1], [0, -1]])
  for (const block of blocks) {
    assert.equal(block.quality, 'text_layer')
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(block[key] > 0 && block[key] < 1, `${key} is not normalized: ${block[key]}`)
    }
  }
  const [heading, left, right, summary] = blocks
  assert.ok(heading.y < left.y && heading.y < right.y, 'the title is above both columns')
  assert.ok(summary.y > left.y && summary.y > right.y, 'the summary is below both columns')
  assert.ok(left.x < right.x, 'the left column starts left of the right column')
  // The summary is one block that spans past the right column: it was not cut
  // into a left and a right half, and it was not merged into a column.
  assert.ok(summary.x + summary.width > right.x, 'the summary crosses the gutter')
  assert.ok(left.width < right.x - left.x, 'a column block stays inside its column')

  // A page whose text layer carries no boxes must report no blocks rather than
  // invent a box. This is the handoff a scanned page produces: the extractor
  // sends its OCR text and no geometry, which is the honest downgrade.
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.pdf`
  // Distinct bytes, so this is a source of its own instead of a dedup hit.
  await writeFile(path.join(stage, asset), Buffer.from('%PDF-1.4\n%% scanned: no text layer\n'))
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'no-geometry.pdf', asset }], notebook_ids: [book.id], embed: false,
  })
  await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: [{ page: 1, text: 'OCR text without any in-page boxes.' }],
  })
  assert.equal((await finished(request, receipt)).status, 'completed')
  const noGeometry = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources
    .find(item => item.title === 'no-geometry.pdf')
  assert.ok(noGeometry, 'the page without a text layer was not imported')
  assert.deepEqual((await request('GET', `/api/sources/${noGeometry.id}`)).blocks, [],
    'a page without a text layer has no blocks and must say so with an empty list')
  // A source that is not a PDF at all has no page grid to place blocks on.
  const text = await request('POST', '/api/sources', { title: 'plain', kind: 'text', content: 'Just text.' })
  assert.deepEqual((await request('GET', `/api/sources/${text.id}`)).blocks, [])

  // The upgrade path: a workspace that already holds glyph boxes gets its
  // blocks from the v26 migration instead of waiting for a re-import.
  await app.core.stop()
  const before = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    assert.equal(before.prepare('SELECT version FROM schema_meta').get().version, 52)
    assert.equal(before.prepare('SELECT count(*) AS n FROM doc_blocks WHERE source_id=?').get(source.id).n, 4)
    before.exec(`BEGIN;
      DROP TABLE doc_blocks;
      ALTER TABLE note_origins DROP COLUMN saved_body_hash;
      UPDATE schema_meta SET version=25;
      COMMIT;`)
  } finally { before.close() }
  reopened = await startCore(dataDir)
  const read = reopened.core.request.bind(reopened.core)
  const migrated = await read('GET', `/api/sources/${source.id}`)
  assert.deepEqual(migrated.blocks.map(block => block.text), blocks.map(block => block.text))
  assert.deepEqual(migrated.blocks.map(block => [block.column, block.column_index]),
    blocks.map(block => [block.column, block.column_index]))
  const after = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    assert.equal(after.prepare('SELECT version FROM schema_meta').get().version, 52)
    assert.deepEqual(after.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { after.close() }
})
