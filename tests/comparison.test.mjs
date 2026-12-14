// R3-T15: the shipped cross-source comparison entry. Same metric under
// different conditions is never compared directly; different units without a
// recorded conversion are a unit mismatch; conflicting values under one
// condition are both kept; a missing value is Unknown. Every item echoes the
// source and the parse version it came from, and a source that is not linked to
// the notebook (or is at another version) is refused before any result.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { binary, root, startCore, waitForJob } from './fixtures.mjs'

async function textSource(request, dataDir, notebookId, name, text) {
  const stage = path.join(dataDir, 'import-staging')
  const asset = `${randomUUID()}.txt`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), text)
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [notebookId], items: [{ kind: 'file', name, asset }], embed: false,
  })
  const accepted = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text }],
  })
  const done = await waitForJob(request, accepted)
  assert.equal(done.status, 'completed', done.error)
  return done.source_id
}

// The workbook the Studio data-table acceptance test uses: 测量!E4 is "42 mM"
// and 测量!F4 is an explicit blank. The comparison test imports it through the
// same staging/import/table path as tests/data-tables.test.mjs, then unpacks an
// exported table with the same core binary call.
const measurements = path.join(root, 'tests/fixtures/document-import/office/t12-measurements.xlsx')

function extractWorkbook(bytes) {
  const result = spawnSync(binary, ['--extract-document', 'xlsx'], { input: bytes, maxBuffer: 16 * 1024 * 1024 })
  assert.equal(result.status, 0, result.stderr?.toString())
  const extracted = JSON.parse(result.stdout.toString())
  assert.ok(Array.isArray(extracted.cells), JSON.stringify(extracted))
  return extracted
}

async function workbookSource(app, request, notebook) {
  const bytes = await readFile(measurements)
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), bytes)
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [notebook.id],
    items: [{ kind: 'file', name: '测量记录.xlsx', asset }],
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

const cellAt = (cells, sheet, coordinate) =>
  cells.find(cell => cell.sheet === sheet && cell.coordinate === coordinate)

// The evidence sheet anchors each row with its data coordinate in column A.
function evidenceRow(cells, coordinate) {
  const anchor = cells.find(cell => cell.sheet === '证据' && /^A\d+$/.test(cell.coordinate) && cell.raw === coordinate)
  assert.ok(anchor, `证据 must describe ${coordinate}`)
  return anchor.coordinate.slice(1)
}

function item(sourceId, sourceVersionId, overrides = {}) {
  return {
    metric: '响应时间', condition: '干燥', value: 42, unit: 'ms',
    conversion_path: null, original_value: null,
    source_id: sourceId, source_version_id: sourceVersionId, ...overrides,
  }
}

const compare = (request, notebookId, items) =>
  request('POST', `/api/notebooks/${notebookId}/comparisons`, { items })

test('R3-T15: comparison keeps conditions, units, conflicts and evidence apart', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '比较本' })
  const other = await request('POST', '/api/notebooks', { name: '外部本' })

  const sourceA = await textSource(request, app.dataDir, book.id, '干燥组.txt', '干燥条件：响应时间 42 ms')
  const sourceB = await textSource(request, app.dataDir, book.id, '湿润组.txt', '湿润条件：响应时间 58 ms')
  const sourceC = await textSource(request, app.dataDir, other.id, '外部组.txt', '外部条件：响应时间 61 ms')
  const versionA = (await request('GET', `/api/sources/${sourceA}`)).source.version_id
  const versionB = (await request('GET', `/api/sources/${sourceB}`)).source.version_id
  const versionC = (await request('GET', `/api/sources/${sourceC}`)).source.version_id
  for (const version of [versionA, versionB, versionC]) assert.ok(version, 'a ready source names its parse version')

  // Rule 1: the same metric under different conditions is not compared
  // directly, and both measurements stay visible with their attribution.
  const conditions = await compare(request, book.id, [
    item(sourceA, versionA, { condition: '干燥', value: 42 }),
    item(sourceB, versionB, { condition: '湿润', value: 58 }),
  ])
  assert.equal(conditions.comparisons.length, 1)
  assert.equal(conditions.comparisons[0].metric, '响应时间')
  assert.equal(conditions.comparisons[0].verdict, 'not_comparable')
  assert.equal(conditions.comparisons[0].reason, 'condition mismatch')
  assert.deepEqual(conditions.comparisons[0].items.map(entry => [entry.condition, entry.value]), [
    ['干燥', 42], ['湿润', 58],
  ])
  assert.deepEqual(conditions.comparisons[0].items.map(entry => entry.source_id), [sourceA, sourceB])
  assert.deepEqual(conditions.comparisons[0].items.map(entry => entry.source_version_id), [versionA, versionB])

  // Rule 3: conflicting values under the same condition keep both items.
  const conflict = await compare(request, book.id, [
    item(sourceA, versionA, { condition: '干燥', value: 42 }),
    item(sourceB, versionB, { condition: '干燥', value: 58 }),
  ])
  assert.equal(conflict.comparisons[0].verdict, 'conflict')
  assert.equal(conflict.comparisons[0].reason, 'value conflict')
  assert.deepEqual(conflict.comparisons[0].items.map(entry => entry.value), [42, 58])

  // Rule 4: a missing value is Unknown, not zero.
  const missing = await compare(request, book.id, [item(sourceA, versionA, { value: null })])
  assert.equal(missing.comparisons[0].verdict, 'unknown')
  assert.equal(missing.comparisons[0].reason, 'missing value')
  assert.deepEqual(
    missing.comparisons[0].items.map(entry => [entry.value, entry.source_id, entry.source_version_id]),
    [[null, sourceA, versionA]],
  )

  // Rule 2: different units without a recorded conversion are a unit mismatch;
  // with the conversion recorded, the items are comparable and the original
  // value and path survive the round trip.
  const mismatch = await compare(request, book.id, [
    item(sourceA, versionA, { value: 42, unit: 'ms' }),
    item(sourceB, versionB, { value: 0.058, unit: 's' }),
  ])
  assert.equal(mismatch.comparisons[0].verdict, 'not_comparable')
  assert.equal(mismatch.comparisons[0].reason, 'unit mismatch')
  assert.equal(mismatch.comparisons[0].items.length, 2, 'both items survive the mismatch')

  const converted = await compare(request, book.id, [
    item(sourceA, versionA, {
      value: 0.042, unit: 's', conversion_path: 'ms -> s: /1000', original_value: 42,
    }),
    item(sourceB, versionB, { value: 0.042, unit: 's' }),
  ])
  assert.equal(converted.comparisons[0].verdict, 'comparable')
  assert.equal(converted.comparisons[0].reason, null)
  assert.deepEqual(converted.comparisons[0].items.map(entry => [entry.value, entry.unit]), [
    [0.042, 's'], [0.042, 's'],
  ])
  assert.equal(converted.comparisons[0].items[0].conversion_path, 'ms -> s: /1000')
  assert.equal(converted.comparisons[0].items[0].original_value, 42)
  assert.deepEqual(converted.comparisons[0].items.map(entry => entry.source_version_id), [versionA, versionB])

  // Rule 5: a source from another notebook, an unknown source and a stale
  // version are refused (404) even when a valid item travels with them.
  await assert.rejects(
    compare(request, book.id, [item(sourceA, versionA), item(sourceC, versionC)]),
    error => error.status === 404 && error.code === 'not_found',
  )
  await assert.rejects(compare(request, book.id, [item(sourceC, versionC)]), error => error.status === 404)
  await assert.rejects(compare(request, book.id, [item(sourceA, randomUUID())]), error => error.status === 404)
  await assert.rejects(compare(request, book.id, [item(randomUUID(), versionA)]), error => error.status === 404)

  // A malformed or empty comparison request is refused as a validation error.
  await assert.rejects(
    request('POST', `/api/notebooks/${book.id}/comparisons`, {}),
    error => error.status === 400,
  )
  await assert.rejects(compare(request, book.id, []), error => error.status === 400)
  await assert.rejects(
    compare(request, book.id, [{ condition: '干燥', unit: 'ms', source_id: sourceA, source_version_id: versionA }]),
    error => error.status === 400,
  )

  // The GET side is informational and refuses an unknown notebook.
  const info = await request('GET', `/api/notebooks/${book.id}/comparisons`)
  assert.equal(info.method, 'POST')
  await assert.rejects(
    request('GET', `/api/notebooks/${randomUUID()}/comparisons`),
    error => error.status === 404,
  )
})

test('R3-T15: the comparison entry is cross-checked against an independently unpacked exported table', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '导出核对本' })
  const sourceId = await workbookSource(app, request, book)
  const versionId = (await request('GET', `/api/sources/${sourceId}`)).source.version_id
  assert.ok(versionId, 'a ready workbook source names its parse version')

  // Select the real 测量!D4:F5 range of the workbook into a table: a
  // source-derived measurement with its unit ("42 mM"), a unit-less value, an
  // explicit blank and an absent coordinate.
  const ranges = [{ source_id: sourceId, sheet: '测量', range: 'D4:F5' }]
  const table = await request('POST', `/api/notebooks/${book.id}/data-tables`, { title: '导出核对表', ranges })
  const tablePath = `/api/notebooks/${book.id}/data-tables/${table.table.id}`
  assert.deepEqual(table.rows.map(row => row.map(cell => [cell.value, cell.unit])), [
    [['007', null], ['42', 'mM'], [null, null]],
    [['复核', null], [null, null], ['合格', null]],
  ])
  assert.equal(table.rows[0][1].citation.source_version_id, versionId)

  // Revision 1 is the generated snapshot. Export it and unpack it with the
  // core binary: the data sheet carries the values, the evidence sheet carries
  // the original text and unit.
  const exported = await request('GET', `${tablePath}/revisions/${table.revision.id}/xlsx`)
  assert.match(exported.file_name, /\.xlsx$/)
  assert.equal(exported.mime_type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const original = extractWorkbook(Buffer.from(exported.base64, 'base64')).cells
  assert.equal(cellAt(original, '数据', 'A1').raw, '007')
  assert.equal(cellAt(original, '数据', 'C1').missing, true, 'an explicit source blank keeps a cell record')
  assert.equal(cellAt(original, '数据', 'B2'), undefined, 'a coordinate absent from the source stays absent')
  const originalRow = evidenceRow(original, 'B1')
  const evidenceAt = (cells, row, column) => cellAt(cells, '证据', `${column}${row}`)
  assert.equal(evidenceAt(original, originalRow, 'C').raw, '42')
  assert.equal(evidenceAt(original, originalRow, 'D').raw, 'mM')
  assert.equal(evidenceAt(original, originalRow, 'F').raw, '42 mM')
  assert.equal(evidenceAt(original, originalRow, 'G').raw, 'mM')
  assert.equal(evidenceAt(original, originalRow, 'I').raw, sourceId)
  assert.equal(evidenceAt(original, originalRow, 'J').raw, versionId)
  assert.equal(
    `${cellAt(original, '数据', 'B1').raw} ${evidenceAt(original, originalRow, 'D').raw}`,
    evidenceAt(original, originalRow, 'F').raw,
    'the export still reconstructs the original text and its unit',
  )

  // A manual revision re-labels the same measurement. The data sheet follows
  // the current value; the evidence keeps the original text and unit, which is
  // what a comparison item must be able to cite.
  const edited = await request('PATCH', `${tablePath}/cells`, {
    base_revision_id: table.revision.id,
    edits: [{ row: 0, column: 1, value: '9', unit: 'µM' }],
  })
  assert.equal(edited.revision.revision_number, 2)
  const reexported = await request('GET', `${tablePath}/revisions/${edited.revision.id}/xlsx`)
  const current = extractWorkbook(Buffer.from(reexported.base64, 'base64')).cells
  assert.equal(cellAt(current, '数据', 'B1').raw, edited.rows[0][1].value)
  const currentRow = evidenceRow(current, 'B1')
  assert.equal(evidenceAt(current, currentRow, 'C').raw, '9')
  assert.equal(evidenceAt(current, currentRow, 'D').raw, 'µM')
  assert.equal(evidenceAt(current, currentRow, 'F').raw, '42 mM')
  assert.equal(evidenceAt(current, currentRow, 'G').raw, 'mM')
  assert.equal(edited.rows[0][1].citation.raw, evidenceAt(current, currentRow, 'F').raw)

  // The comparison entry is fed exactly what the unpacked export says: the
  // current value/unit of the table cell and the original value/unit its
  // evidence kept, plus the source identity the import assigned.
  const originalValue = Number(cellAt(original, '数据', 'B1').raw)
  const originalUnit = evidenceAt(original, originalRow, 'D').raw
  const currentValue = Number(cellAt(current, '数据', 'B1').raw)
  const currentUnit = evidenceAt(current, currentRow, 'D').raw
  const itemFrom = overrides => ({
    metric: '浓度', condition: '测量', value: originalValue, unit: originalUnit,
    conversion_path: null, original_value: null,
    source_id: sourceId, source_version_id: versionId, ...overrides,
  })

  const mismatch = await compare(request, book.id, [
    itemFrom(),
    itemFrom({ value: currentValue, unit: currentUnit }),
  ])
  assert.equal(mismatch.comparisons[0].verdict, 'not_comparable')
  assert.equal(mismatch.comparisons[0].reason, 'unit mismatch')
  assert.deepEqual(mismatch.comparisons[0].items.map(entry => [entry.value, entry.unit]), [
    [originalValue, originalUnit], [currentValue, currentUnit],
  ])

  const converted = await compare(request, book.id, [
    itemFrom({
      value: currentValue, unit: currentUnit,
      conversion_path: `${originalUnit} -> ${currentUnit}: *1000`, original_value: originalValue,
    }),
    itemFrom({ value: currentValue, unit: currentUnit }),
  ])
  assert.equal(converted.comparisons[0].verdict, 'comparable')
  assert.equal(converted.comparisons[0].reason, null)
  const [recorded, observed] = converted.comparisons[0].items
  assert.equal(recorded.original_value, originalValue, 'original_value echoes the unpacked original cell')
  assert.equal(recorded.conversion_path, `${originalUnit} -> ${currentUnit}: *1000`)
  assert.deepEqual(converted.comparisons[0].items.map(entry => [entry.value, entry.unit]), [
    [currentValue, currentUnit], [currentValue, currentUnit],
  ])
  assert.deepEqual(converted.comparisons[0].items.map(entry => [entry.source_id, entry.source_version_id]), [
    [sourceId, versionId], [sourceId, versionId],
  ], 'every item echoes the imported source and its parse version')
  assert.equal(
    `${recorded.original_value} ${evidenceAt(original, originalRow, 'G').raw}`,
    evidenceAt(original, originalRow, 'F').raw,
    'the item original is checkable against the unpacked raw text',
  )
  assert.equal(observed.value, Number(cellAt(current, '数据', 'B1').raw))
  assert.equal(observed.unit, evidenceAt(current, currentRow, 'D').raw)
})
