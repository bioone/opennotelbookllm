import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { binary, root, startCore, waitForJob } from './fixtures.mjs'

const ledger = path.join(root, 'tests/fixtures/document-import/office/modern-ledger.xlsx')
const collection = notebook => `/api/notebooks/${notebook.id}/data-tables`
const range = (sourceId, sheet, address) => ({ source_id: sourceId, sheet, range: address })
const resolveCell = (detail, revisionId, row, column) =>
  `${collection({ id: detail.table.notebook_id })}/${detail.table.id}/revisions/${revisionId}/cells/${row}/${column}/resolve`

function extractWorkbook(bytes) {
  const result = spawnSync(binary, ['--extract-document', 'xlsx'], { input: bytes, maxBuffer: 16 * 1024 * 1024 })
  assert.equal(result.status, 0, result.stderr?.toString())
  const extracted = JSON.parse(result.stdout.toString())
  assert.ok(Array.isArray(extracted.cells), JSON.stringify(extracted))
  return extracted
}

async function workbookSource(app, request, notebook) {
  const bytes = await readFile(ledger)
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), bytes)
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [notebook.id],
    items: [{ kind: 'file', name: '果园台账.xlsx', asset }],
    embed: false,
  })
  const { content, cells } = extractWorkbook(bytes)
  const accepted = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: content }], cells,
  })
  const done = await waitForJob(request, accepted)
  assert.equal(done.status, 'completed', done.error)
  return done.source_id
}

test('Studio table appends verified ranges, edits atomically, and keeps previous cell evidence', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '表格工作台' })
  const unrelated = await request('POST', '/api/notebooks', { name: '另一本' })
  const sourceId = await workbookSource(app, request, book)
  const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.deepEqual(workspace.sources.find(s => s.id === sourceId).table_sheets, ['Orchard', 'Second'])
  assert.deepEqual(workspace.data_tables, [])

  const selected = [range(sourceId, 'Orchard', 'A1:C2'), range(sourceId, 'Second', 'A1:C1')]
  const create = { title: '果园比较表', ranges: selected }
  await assert.rejects(request('POST', collection(unrelated), create), error => [400, 404].includes(error.status))
  await assert.rejects(request('POST', collection(book), {
    title: '列数不同', ranges: [selected[0], range(sourceId, 'Second', 'A1:B1')],
  }), error => error.status === 400)
  const first = await request('POST', collection(book), create)
  const tablePath = `${collection(book)}/${first.table.id}`
  const firstId = first.revision.id
  assert.equal(first.table.revision_number, 1)
  assert.equal(first.revision.origin, 'generated')
  assert.deepEqual(first.rows.map(row => row.map(cell => cell.value)), [
    ['Variety', null, 'Count'], ['秋梨', null, '3'], ['Modern warehouse notes', null, null],
  ])
  assert.deepEqual(first.rows[1][1], { value: null, unit: null, origin: 'missing', citation: null })
  const captured = first.rows[1][0].citation
  assert.deepEqual([captured.source_id, captured.sheet, captured.coordinate, captured.raw], [sourceId, 'Orchard', 'A2', '秋梨'])
  assert.match(captured.content_hash, /^[a-f0-9]{64}$/)
  const citationPath = resolveCell(first, firstId, 1, 0)
  assert.equal((await request('GET', citationPath)).open_current, true)
  await assert.rejects(request('GET', `${collection(unrelated)}/${first.table.id}`), error => error.status === 404)

  const edit = (baseRevision, edits) => request('PATCH', `${tablePath}/cells`, { base_revision_id: baseRevision, edits })
  const changes = [{ row: 1, column: 0, value: '007', unit: null }, { row: 1, column: 2, value: '=1+2', unit: '份' }]
  await assert.rejects(edit(firstId, [...changes, { row: 99, column: 0, value: '无效', unit: null }]), error => error.status === 400)
  assert.equal((await request('GET', tablePath)).table.current_revision_id, firstId)
  const second = await edit(firstId, changes)
  assert.equal(second.table.revision_number, 2)
  assert.equal(second.revision.origin, 'manual_edit')
  assert.deepEqual(second.rows[1][0], { value: '007', unit: null, origin: 'manual', citation: captured })
  assert.deepEqual(second.rows[0], first.rows[0])
  await assert.rejects(edit(firstId, changes), error => error.status === 409)
  const earlier = await request('GET', `${tablePath}/revisions/${firstId}`)
  assert.deepEqual(earlier.rows, first.rows)

  const exported = await request('GET', `${tablePath}/revisions/${second.revision.id}/xlsx`)
  assert.match(exported.file_name, /\.xlsx$/)
  assert.equal(exported.mime_type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const bytes = Buffer.from(exported.base64, 'base64')
  if (process.env.ON_STUDIO_TABLE_SAMPLE_XLSX) await writeFile(process.env.ON_STUDIO_TABLE_SAMPLE_XLSX, bytes)
  const extracted = extractWorkbook(bytes)
  assert.equal(extracted.cells.find(cell => cell.sheet === '数据' && cell.coordinate === 'A2').raw, '007')
  assert.equal(extracted.cells.find(cell => cell.sheet === '数据' && cell.coordinate === 'C2').raw, '=1+2')
  const evidence = extracted.cells.filter(cell => cell.sheet === '证据').map(cell => cell.raw)
  for (const expected of ['果园台账.xlsx', '秋梨', '份', captured.content_hash]) assert.ok(evidence.includes(expected), expected)

  // Cell sidecars can change without a new source version. The stored snapshot
  // must still read correctly, and the live-cell link must stop being offered.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare("UPDATE source_cells SET raw_value='新品种' WHERE source_id=? AND sheet='Orchard' AND coordinate='A2'").run(sourceId)
  } finally { db.close() }
  const stale = await request('GET', citationPath)
  assert.equal(stale.open_current, false)
  assert.deepEqual(stale.citation, captured)

  const restored = await request('POST', `${tablePath}/restore`, { base_revision_id: second.revision.id, revision_id: firstId })
  assert.equal(restored.revision.origin, 'restored')
  assert.equal(restored.revision.revision_number, 3)
  assert.deepEqual(restored.rows, first.rows)
  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const resumed = await reopened.core.request('GET', tablePath)
    assert.equal(resumed.table.current_revision_id, restored.revision.id)
    assert.deepEqual(resumed.rows, first.rows)
    assert.equal((await reopened.core.request('GET', citationPath)).open_current, false)
  } finally { await reopened.cleanup() }
})

test('portable notebook restores its workbook cells, edited table, and remapped citations', { timeout: 25_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '携带数据表' })
  const sourceId = await workbookSource(app, request, book)
  const table = await request('POST', collection(book), { title: '导出比较', ranges: [range(sourceId, 'Orchard', 'A1:C2')] })
  const pathToTable = `${collection(book)}/${table.table.id}`
  const edit = await request('PATCH', `${pathToTable}/cells`, {
    base_revision_id: table.revision.id, edits: [{ row: 1, column: 0, value: '复核值', unit: null }],
  })
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 10)
  assert.equal(bundle.data_tables.length, 1)
  assert.ok(bundle.sources.find(source => source.source.id === sourceId).cells.some(cell => cell.raw === '秋梨'))

  const clean = await startCore()
  try {
    const restore = clean.core.request.bind(clean.core)
    const importedBook = await restore('POST', '/api/import', { bundle })
    const workspace = await restore('GET', `/api/notebooks/${importedBook.id}/workspace`)
    const [summary] = workspace.data_tables
    const [newSource] = workspace.sources
    assert.notEqual(summary.id, table.table.id)
    assert.notEqual(newSource.id, sourceId)
    assert.deepEqual(newSource.table_sheets, ['Orchard', 'Second'])
    const imported = await restore('GET', `${collection(importedBook)}/${summary.id}`)
    assert.equal(imported.revision.revision_number, edit.revision.revision_number)
    assert.deepEqual([imported.rows[1][0].value, imported.rows[1][0].origin], ['复核值', 'manual'])
    assert.equal(imported.rows[1][0].citation.source_id, newSource.id)
    assert.equal(imported.rows[1][0].citation.raw, '秋梨')
    const live = await restore('GET', resolveCell(imported, imported.revision.id, 1, 0))
    assert.equal(live.open_current, true)
    const oldest = imported.revisions.find(revision => revision.revision_number === 1)
    const historical = await restore('GET', `${collection(importedBook)}/${summary.id}/revisions/${oldest.id}`)
    assert.equal(historical.rows[1][0].value, '秋梨')
  } finally { await clean.cleanup() }

  const changed = structuredClone(bundle)
  changed.sources.find(source => source.source.id === sourceId)
    .cells.find(cell => cell.sheet === 'Orchard' && cell.coordinate === 'A2').raw = '新记录'
  const current = await request('POST', '/api/import', { bundle: changed })
  assert.ok(current.id)
  const original = await request('GET', `/api/sources/${sourceId}/cells`)
  assert.equal(original.cells.find(cell => cell.sheet === 'Orchard' && cell.coordinate === 'A2').raw, '秋梨')

  const withChangedSource = await startCore()
  try {
    const restore = withChangedSource.core.request.bind(withChangedSource.core)
    const imported = await restore('POST', '/api/import', { bundle: changed })
    const ws = await restore('GET', `/api/notebooks/${imported.id}/workspace`)
    const detail = await restore('GET', `${collection(imported)}/${ws.data_tables[0].id}`)
    const detached = await restore('GET', resolveCell(detail, detail.revision.id, 1, 0))
    assert.equal(detached.open_current, false)
    assert.equal(detached.citation.source_id, null)
    assert.equal(detached.citation.source_version_id, null)
    assert.equal(detached.citation.raw, '秋梨')
    assert.equal(detail.rows[1][0].value, '复核值')
  } finally { await withChangedSource.cleanup() }
})
