// R3-T15: the shipped cross-source comparison entry. The linked source version
// is the authority: the server parses the original value and unit (locator
// first), applies only the registered rules (mM↔µM and ms↔s, both ×1000),
// refuses a client claim that contradicts that computation, dedupes repeated
// locators into one observation, and only compares when two distinct
// independent observations carry values. Different conditions are never ranked
// together, conflicting values under one condition are both kept, a missing
// value is Unknown, and a source that is not linked to the notebook (or is at
// another version) is refused before any result.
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
  const sourceD = await textSource(request, app.dataDir, book.id, '干燥组乙.txt', '干燥条件：复核响应时间 42 ms')
  const sourceC = await textSource(request, app.dataDir, other.id, '外部组.txt', '外部条件：响应时间 61 ms')
  assert.notEqual(sourceD, sourceA, 'an independent second observation needs its own source')
  const versionA = (await request('GET', `/api/sources/${sourceA}`)).source.version_id
  const versionB = (await request('GET', `/api/sources/${sourceB}`)).source.version_id
  const versionD = (await request('GET', `/api/sources/${sourceD}`)).source.version_id
  const versionC = (await request('GET', `/api/sources/${sourceC}`)).source.version_id
  for (const version of [versionA, versionB, versionD, versionC]) assert.ok(version, 'a ready source names its parse version')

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

  // Rule 2: the registered ms↔s and mM↔µM rules reconcile units on the
  // server. 0.058 s is 58 ms, so the pair is a value conflict under one
  // condition rather than a mismatched pair, and both normalized items and
  // their source originals stay visible.
  const normalized = await compare(request, book.id, [
    item(sourceA, versionA, { value: 42, unit: 'ms' }),
    item(sourceB, versionB, { value: 0.058, unit: 's' }),
  ])
  assert.equal(normalized.comparisons[0].verdict, 'conflict')
  assert.equal(normalized.comparisons[0].reason, 'value conflict')
  assert.deepEqual(normalized.comparisons[0].items.map(entry => [entry.value, entry.unit]), [
    [42, 'ms'], [58, 'ms'],
  ])
  assert.deepEqual(normalized.comparisons[0].items.map(entry => [entry.original_value, entry.original_unit]), [
    [42, 'ms'], [58, 'ms'],
  ])

  // Two independent 42 ms measurements asked for in seconds still compare: the
  // server verifies each against its own source, normalizes to its canonical
  // unit and reports the rule it applied, not the client's conversion path.
  const converted = await compare(request, book.id, [
    item(sourceA, versionA, {
      value: 0.042, unit: 's', conversion_path: 'ms -> s: /1000', original_value: 42,
    }),
    item(sourceD, versionD, { value: 0.042, unit: 's' }),
  ])
  assert.equal(converted.comparisons[0].verdict, 'comparable')
  assert.equal(converted.comparisons[0].reason, null)
  assert.deepEqual(converted.comparisons[0].items.map(entry => [entry.value, entry.unit]), [
    [42, 'ms'], [42, 'ms'],
  ])
  assert.equal(converted.comparisons[0].items[0].conversion_path, null)
  assert.equal(converted.comparisons[0].items[0].original_value, 42)
  assert.equal(converted.comparisons[0].items[0].original_unit, 'ms')
  assert.deepEqual(converted.comparisons[0].items.map(entry => entry.source_version_id), [versionA, versionD])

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

  // The comparison entry cites the real source cell. The server reads 测量!E4
  // itself (42 mM) and only accepts the registered mM→µM rule, so a client
  // that hands it the manually edited 9 µM cannot pass that off as the
  // automatic conversion: 42,000 µM is what the rule computes.
  const originalValue = Number(cellAt(original, '数据', 'B1').raw)
  const originalUnit = evidenceAt(original, originalRow, 'D').raw
  const currentValue = Number(cellAt(current, '数据', 'B1').raw)
  const currentUnit = evidenceAt(current, currentRow, 'D').raw
  const locator = { sheet: '测量', cell: 'E4' }
  const sourceE = await textSource(request, app.dataDir, book.id, '换算对照.txt', '常温条件，浓度为 42000 µM。')
  const versionE = (await request('GET', `/api/sources/${sourceE}`)).source.version_id
  assert.ok(versionE, 'a ready source names its parse version')
  const itemFrom = overrides => ({
    metric: '浓度', condition: '测量', value: originalValue, unit: originalUnit,
    source_id: sourceId, source_version_id: versionId, locator, ...overrides,
  })
  const observationFrom = overrides => ({
    metric: '浓度', condition: '测量', value: 42000, unit: 'µM',
    source_id: sourceE, source_version_id: versionE, ...overrides,
  })

  await assert.rejects(
    compare(request, book.id, [
      itemFrom({ value: currentValue, unit: currentUnit }),
      observationFrom(),
    ]),
    error => [400, 422].includes(error.status),
    'the manually edited 9 µM cannot pass as the automatic conversion of 42 mM',
  )

  // The workbook cell and the second source are two independent observations of
  // the same measurement; the server records the rule and keeps 42 mM visible.
  const converted = await compare(request, book.id, [itemFrom(), observationFrom()])
  assert.equal(converted.comparisons[0].verdict, 'comparable')
  assert.equal(converted.comparisons[0].reason, null)
  const [recorded, observed] = converted.comparisons[0].items
  assert.equal(recorded.value, 42000)
  assert.equal(recorded.unit, 'µM')
  assert.equal(recorded.original_value, originalValue, 'original_value echoes the unpacked original cell')
  assert.equal(recorded.original_unit, originalUnit)
  assert.equal(recorded.conversion_path, `${originalUnit} -> µM: *1000`)
  assert.deepEqual(recorded.locator, locator)
  assert.equal(
    `${recorded.original_value} ${evidenceAt(original, originalRow, 'G').raw}`,
    evidenceAt(original, originalRow, 'F').raw,
    'the item original is checkable against the unpacked raw text',
  )
  assert.equal(observed.value, 42000)
  assert.equal(observed.unit, 'µM')
  assert.equal(observed.original_value, 42000)
  assert.equal(observed.conversion_path, null)
  assert.deepEqual(converted.comparisons[0].items.map(entry => [entry.source_id, entry.source_version_id]), [
    [sourceId, versionId], [sourceE, versionE],
  ], 'every item echoes its imported source and parse version')

  // The same cell edited to 9 µM can be submitted as an explicit manual
  // override: it stays marked with its reason and keeps the 42 mM original,
  // while the automatic 42,000 µM observation is not erased.
  const manual = await compare(request, book.id, [
    itemFrom({
      value: currentValue, unit: currentUnit,
      manual: { value: currentValue, reason: '人工复核修正' },
    }),
    observationFrom(),
  ])
  assert.equal(manual.comparisons[0].verdict, 'conflict')
  const [manualItem] = manual.comparisons[0].items
  assert.deepEqual(manualItem.manual, { value: currentValue, reason: '人工复核修正' })
  assert.equal(manualItem.value, currentValue)
  assert.equal(manualItem.unit, currentUnit)
  assert.equal(manualItem.conversion_path, null, 'a manual value is not automatic conversion evidence')
  assert.equal(manualItem.original_value, originalValue)
  assert.equal(manualItem.original_unit, originalUnit)
  assert.deepEqual(manualItem.locator, locator)
})

// The linked source is the authority for value and unit. The server parses the
// original measurement (locator first), applies only the registered rules
// (mM↔µM ×1000, ms↔s ×1000), refuses a client claim that disagrees with that
// computation, dedupes repeated locators so one observation cannot stack, and
// only calls a group comparable when two distinct independent observations
// carry values. A manual override is marked with its reason and never becomes
// automatic conversion evidence.
test('R3-T15: the server recomputes values from the source and refuses unsupported comparisons', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '换算核对本' })
  const sourceA = await textSource(request, app.dataDir, book.id, 'A.txt', '常温条件，浓度为 42 mM。')
  const sourceB = await textSource(request, app.dataDir, book.id, 'B.txt', '常温条件，浓度为 9 µM。')
  const sourceB2 = await textSource(request, app.dataDir, book.id, 'B2.txt', '常温条件，浓度为 42000 µM。')
  const sourceC = await textSource(request, app.dataDir, book.id, 'C.txt', '常温条件，浓度未测。')
  const version = async id => {
    const value = (await request('GET', `/api/sources/${id}`)).source.version_id
    assert.ok(value, 'a ready source names its parse version')
    return value
  }
  const versionA = await version(sourceA)
  const versionB = await version(sourceB)
  const versionB2 = await version(sourceB2)
  const versionC = await version(sourceC)
  const molar = (sourceId, sourceVersionId, overrides = {}) => ({
    metric: '浓度', condition: '常温', value: 42, unit: 'mM',
    source_id: sourceId, source_version_id: sourceVersionId, ...overrides,
  })

  // A client conversion claiming the 42 mM original became 9 µM is refused:
  // the registered mM→µM rule computes 42,000 µM, so the claim disagrees.
  await assert.rejects(
    compare(request, book.id, [
      molar(sourceA, versionA, {
        value: 9, unit: 'µM', conversion_path: 'mM -> µM: *1000', original_value: 42,
      }),
      molar(sourceB, versionB, { value: 9, unit: 'µM' }),
    ]),
    error => [400, 422].includes(error.status),
    'a claimed value that contradicts the registered conversion must be refused',
  )

  // A correct pair still compares, and the server reports the original value,
  // its unit, the registered rule and the normalized value it grouped.
  const converted = await compare(request, book.id, [
    molar(sourceA, versionA, { value: 42, unit: 'mM' }),
    molar(sourceB2, versionB2, { value: 42000, unit: 'µM' }),
  ])
  assert.equal(converted.comparisons.length, 1)
  assert.equal(converted.comparisons[0].verdict, 'comparable')
  assert.deepEqual(converted.comparisons[0].items.map(entry => [entry.value, entry.unit]), [
    [42000, 'µM'], [42000, 'µM'],
  ])
  const [authored, observed] = converted.comparisons[0].items
  assert.equal(authored.original_value, 42)
  assert.equal(authored.original_unit, 'mM')
  assert.equal(authored.conversion_path, 'mM -> µM: *1000')
  assert.equal(observed.original_value, 42000)
  assert.equal(observed.original_unit, 'µM')
  assert.equal(observed.conversion_path, null)
  assert.deepEqual(authored.locator, { start: 9, end: 14 })
  assert.deepEqual(converted.comparisons[0].items.map(entry => entry.source_version_id), [versionA, versionB2])

  // The same observation sent twice is one observation, so there is nothing
  // to compare against: not comparable, never comparable.
  const duplicate = await compare(request, book.id, [
    molar(sourceB, versionB, { value: 9, unit: 'µM' }),
    molar(sourceB, versionB, { value: 9, unit: 'µM' }),
  ])
  assert.equal(duplicate.comparisons.length, 1)
  assert.equal(duplicate.comparisons[0].items.length, 1, 'the repeated locator collapses to one observation')
  assert.equal(duplicate.comparisons[0].verdict, 'not_comparable')

  // One measured source plus one explicitly missing source is one-sided: it
  // stays not comparable and the missing value stays null.
  const oneSided = await compare(request, book.id, [
    molar(sourceB, versionB, { value: 9, unit: 'µM' }),
    molar(sourceC, versionC, { value: null }),
  ])
  assert.equal(oneSided.comparisons.length, 1)
  assert.equal(oneSided.comparisons[0].verdict, 'not_comparable')
  assert.deepEqual(oneSided.comparisons[0].items.map(entry => entry.value), [9, null])

  // A manual override keeps its own value and reason, and the 42 mM original it
  // was edited away from. It does not carry a conversion rule, and it does not
  // erase the automatic observation: the two stay side by side as a conflict.
  const manual = await compare(request, book.id, [
    molar(sourceA, versionA, { value: 9, unit: 'µM', manual: { value: 9, reason: '人工复核修正' } }),
    molar(sourceB2, versionB2, { value: 42000, unit: 'µM' }),
  ])
  assert.equal(manual.comparisons[0].verdict, 'conflict')
  const [edited, automatic] = manual.comparisons[0].items
  assert.deepEqual(edited.manual, { value: 9, reason: '人工复核修正' })
  assert.equal(edited.value, 9)
  assert.equal(edited.unit, 'µM')
  assert.equal(edited.conversion_path, null, 'a manual value is not automatic conversion evidence')
  assert.equal(edited.original_value, 42)
  assert.equal(edited.original_unit, 'mM')
  assert.equal(automatic.value, 42000)
  assert.equal(automatic.original_unit, 'µM')
  assert.equal(automatic.conversion_path, null, 'an already-canonical source needs no rule')

  // Registered rules are the only conversions that make units comparable.
  // Two different unregistered units under one condition stay a mismatch.
  const sourceRpm = await textSource(request, app.dataDir, book.id, '转速.txt', '干燥条件：转速 42 rpm。')
  const sourceHz = await textSource(request, app.dataDir, book.id, '频率.txt', '干燥条件：转速 0.7 Hz。')
  const unregistered = await compare(request, book.id, [
    { metric: '转速', condition: '干燥', value: 42, unit: 'rpm',
      source_id: sourceRpm, source_version_id: await version(sourceRpm) },
    { metric: '转速', condition: '干燥', value: 0.7, unit: 'Hz',
      source_id: sourceHz, source_version_id: await version(sourceHz) },
  ])
  assert.equal(unregistered.comparisons[0].verdict, 'not_comparable')
  assert.equal(unregistered.comparisons[0].reason, 'unit mismatch')
})

// The scanner reads numbers whole. A locator that starts inside a longer number
// is refused instead of returning the suffix; error bars, ranges, inequality
// signs and exponent notation are recognized as structures and never verified
// as a single observed value; plain negative, leading-decimal, grouped and
// subscript-labelled measurements keep working, and two same-unit measurements
// on one page resolve to the one the claim actually names.
test('R3-T15: a partial locator or a non-point structure is not a single observation', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '误差区间核对本' })
  const importText = (name, text) => textSource(request, app.dataDir, book.id, name, text)
  const versionOf = async sourceId => {
    const value = (await request('GET', `/api/sources/${sourceId}`)).source.version_id
    assert.ok(value, 'a ready source names its parse version')
    return value
  }
  const delay = (sourceId, sourceVersionId, overrides = {}) => ({
    metric: '延时', condition: '常温', value: 42, unit: 'ms',
    source_id: sourceId, source_version_id: sourceVersionId, ...overrides,
  })
  const refSource = await importText('常温基准.txt', '常温延时 42 ms')
  const ref = delay(refSource, await versionOf(refSource))

  // The whole 142 ms is a point and conflicts with 42 ms ...
  const longSource = await importText('三位数.txt', '142 ms')
  const longVersion = await versionOf(longSource)
  const whole = await compare(request, book.id, [delay(longSource, longVersion, { value: 142 }), ref])
  assert.equal(whole.comparisons[0].verdict, 'conflict')
  assert.equal(whole.comparisons[0].items[0].original_value, 142)
  assert.deepEqual(whole.comparisons[0].items[0].locator, { start: 0, end: 6 }, 'the full span is the observation')
  // ... but a locator starting mid-number cannot claim the suffix as 42 ms.
  await assert.rejects(
    compare(request, book.id, [
      delay(longSource, longVersion, { value: 42, locator: { start: 1, end: 6 } }), ref,
    ]),
    error => error.status === 400 && /截断|定位/.test(error.message),
    'a locator that cuts the number must ask for a redone locator',
  )

  const structures = [
    ['误差', '常温延时 180 ± 42 ms', 42],
    ['区间', '常温延时 30–42 ms', 42],
    ['不等号', '常温延时 <42 ms', 42],
    ['指数', '常温延时 1.2×10^3 ms', 1200],
  ]
  for (const [label, text, claim] of structures) {
    const source = await importText(`${label}.txt`, text)
    const version = await versionOf(source)
    await assert.rejects(
      compare(request, book.id, [delay(source, version, { value: claim }), ref]),
      error => error.status === 400 && /原文|核对|测量|区间/.test(error.message),
      `${label} must not verify as a single observation`,
    )
  }

  // Plain points stay supported: negative, leading decimal and grouped numbers.
  const negativeSource = await importText('负值.txt', '低温延时 -42 ms')
  const negative = await compare(request, book.id, [
    delay(negativeSource, await versionOf(negativeSource), { value: -42 }), ref,
  ])
  assert.equal(negative.comparisons[0].verdict, 'conflict')
  assert.equal(negative.comparisons[0].items[0].original_value, -42)

  const decimalSource = await importText('前导小数.txt', '常温延时 .042 s')
  const converted = await compare(request, book.id, [
    delay(decimalSource, await versionOf(decimalSource), { value: 42 }), ref,
  ])
  assert.equal(converted.comparisons[0].verdict, 'comparable', '.042 s converts to 42 ms')
  assert.equal(converted.comparisons[0].items[0].conversion_path, 's -> ms: *1000')

  const groupedSource = await importText('千分位.txt', '常温延时 1,234.5 ms')
  const grouped = await compare(request, book.id, [
    delay(groupedSource, await versionOf(groupedSource), { value: 1234.5 }), ref,
  ])
  assert.equal(grouped.comparisons[0].verdict, 'conflict')
  assert.equal(grouped.comparisons[0].items[0].original_value, 1234.5)

  // Two same-unit measurements on one page are ambiguous without an explicit
  // span: the entry refuses to guess and names both candidates so the reader
  // confirms which observation the value means.
  const twinsSource = await importText('两个测量.txt', '甲组 42 ms；乙组 58 ms')
  const twinsVersion = await versionOf(twinsSource)
  await assert.rejects(
    compare(request, book.id, [delay(twinsSource, twinsVersion, { value: 58 }), ref]),
    error => error.status === 400 && /同单位候选|跨度|确认/.test(error.message),
    'two same-unit candidates must not be silently resolved to one',
  )
  // With the explicit span the claim is verified against that observation and
  // the returned locator points at the confirmed one.
  const second = await compare(request, book.id, [
    delay(twinsSource, twinsVersion, { value: 58, locator: { start: 12, end: 17 } }), ref,
  ])
  assert.equal(second.comparisons[0].items[0].original_value, 58)
  assert.deepEqual(second.comparisons[0].items[0].locator, { start: 12, end: 17 })
  const first = await compare(request, book.id, [
    delay(twinsSource, twinsVersion, { value: 42, locator: { start: 3, end: 8 } }), ref,
  ])
  assert.equal(first.comparisons[0].items[0].original_value, 42)

  // A subscripted label keeps the point; a subscripted unit is not a plain ms
  // measurement; a figure number alone is never a measurement.
  const subscriptLabelSource = await importText('下标标签.txt', '样本₁延时 42 ms')
  const labelled = await compare(request, book.id, [
    delay(subscriptLabelSource, await versionOf(subscriptLabelSource)), ref,
  ])
  assert.equal(labelled.comparisons[0].verdict, 'comparable')

  const subscriptUnitSource = await importText('下标单位.txt', '读数 42 ms₂')
  await assert.rejects(
    compare(request, book.id, [
      delay(subscriptUnitSource, await versionOf(subscriptUnitSource), { value: 42 }),
    ]),
    error => error.status === 400,
    '42 ms₂ is not a plain ms measurement',
  )

  const labelSource = await importText('图号.txt', '图 2：条件见正文')
  await assert.rejects(
    compare(request, book.id, [delay(labelSource, await versionOf(labelSource), { value: 2 })]),
    error => error.status === 400,
    'a figure number is not a measurement',
  )
})

// R3-T15 hardening: an inequality is never a point, a locator that leaves the
// sign behind is refused, a compound unit is not its registered prefix, several
// same-unit candidates need an explicit span, and a saved result is versioned
// with the exact original phrase and span for precise jump-back.
test('R3-T15: inequalities, signs, compound units and ambiguous spans need confirmation', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '边界与保存本' })
  const importText = (name, text) => textSource(request, app.dataDir, book.id, name, text)
  const versionOf = async sourceId => {
    const value = (await request('GET', `/api/sources/${sourceId}`)).source.version_id
    assert.ok(value, 'a ready source names its parse version')
    return value
  }
  const delay = (sourceId, sourceVersionId, overrides = {}) => ({
    metric: '延时', condition: '常温', value: 42, unit: 'ms',
    source_id: sourceId, source_version_id: sourceVersionId, ...overrides,
  })
  const refSource = await importText('常温基准.txt', '常温延时 42 ms')
  const ref = delay(refSource, await versionOf(refSource))

  // ASCII and Unicode one-sided bounds take the same decision: both are a
  // structure the entry will not read as an exact value.
  for (const [label, text] of [
    ['Unicode 小于等于', '常温延时 ≤42 ms'],
    ['ASCII 小于等于', '常温延时 <=42 ms'],
    ['ASCII 大于等于', '常温延时 >=42 ms'],
  ]) {
    const source = await importText(`${label}.txt`, text)
    await assert.rejects(
      compare(request, book.id, [delay(source, await versionOf(source), { value: 42 }), ref]),
      error => error.status === 400 && /不等号|核对/.test(error.message),
      `${label} must not verify as a point`,
    )
  }

  // The minus belongs to the raw span. A locator that starts after it must not
  // return positive 42 as comparable; the whole span keeps -42 and conflicts.
  const signedSource = await importText('负号.txt', '低温延时 -42 ms')
  const signedVersion = await versionOf(signedSource)
  await assert.rejects(
    compare(request, book.id, [
      delay(signedSource, signedVersion, { value: 42, locator: { start: 6, end: 11 } }), ref,
    ]),
    error => error.status === 400 && /截断|定位|符号/.test(error.message),
    'a locator that drops the minus must be refused',
  )
  const whole = await compare(request, book.id, [
    delay(signedSource, signedVersion, { value: -42, locator: { start: 5, end: 11 } }), ref,
  ])
  assert.equal(whole.comparisons[0].verdict, 'conflict')
  assert.equal(whole.comparisons[0].items[0].original_value, -42)
  assert.deepEqual(whole.comparisons[0].items[0].locator, { start: 5, end: 11 })

  // A compound unit is not the registered prefix: `42 ms/s` must not read as
  // `42 ms`, so automatic verification is refused.
  const rateSource = await importText('变化率.txt', '变化速率 42 ms/s')
  await assert.rejects(
    compare(request, book.id, [delay(rateSource, await versionOf(rateSource), { value: 42 }), ref]),
    error => error.status === 400 && /复合单位|核对/.test(error.message),
    'a compound unit must not be truncated to its registered prefix',
  )

  // Several same-unit candidates: the entry lists the original contexts and
  // requires the reader to confirm the observed span instead of guessing.
  const mixedSource = await importText('两项指标.txt', '常温延时 96 ms，冷却时间 42 ms。')
  const mixedVersion = await versionOf(mixedSource)
  await assert.rejects(
    compare(request, book.id, [delay(mixedSource, mixedVersion, { value: 42 }), ref]),
    error => error.status === 400 &&
      /同单位候选/.test(error.message) && /96 ms/.test(error.message) && /42 ms/.test(error.message),
    'same-unit candidates must be presented for confirmation, not silently picked',
  )
  const confirmed = await compare(request, book.id, [
    delay(mixedSource, mixedVersion, { value: 42, locator: { start: 16, end: 21 } }), ref,
  ])
  assert.equal(confirmed.comparisons[0].verdict, 'comparable')
  assert.equal(confirmed.comparisons[0].items[0].original_value, 42)
  assert.deepEqual(confirmed.comparisons[0].items[0].locator, { start: 16, end: 21 })

  // Precise jump-back: each observation keeps the exact original characters and
  // their occurrence, so the reader is not limited to a page number.
  const firstItem = confirmed.comparisons[0].items[0]
  assert.equal(firstItem.original_text, '42 ms')
  assert.equal(typeof firstItem.original_occurrence, 'number')

  // Saving a comparison stores an immutable revision. Re-saving appends a new
  // revision under an optimistic base check, and the saved snapshot reads back
  // with the original phrase and span intact.
  const created = await request('POST', `/api/notebooks/${book.id}/comparisons`, {
    items: [delay(refSource, await versionOf(refSource)), ref],
    save: { title: '延时对比' },
  })
  assert.equal(created.saved.revision_number, 1)
  assert.equal(created.saved.title, '延时对比')
  const list = await request('GET', `/api/notebooks/${book.id}/comparisons`)
  assert.ok(list.saved.some(row => row.id === created.saved.id))
  assert.deepEqual(list.saved.find(row => row.id === created.saved.id).revision_number, 1)
  const detail = await request(
    'GET',
    `/api/notebooks/${book.id}/comparisons?comparison_id=${created.saved.id}`,
  )
  assert.equal(detail.revision.revision_number, 1)
  assert.equal(detail.comparisons[0].items[0].original_text, '42 ms')
  assert.deepEqual(detail.comparisons[0].items[0].locator, { start: 5, end: 10 })
  const revisionOne = await request(
    'GET',
    `/api/notebooks/${book.id}/comparisons?comparison_id=${created.saved.id}&revision_id=${created.saved.revision_id}`,
  )
  assert.equal(revisionOne.revision.revision_number, 1)

  const appended = await request('POST', `/api/notebooks/${book.id}/comparisons`, {
    items: [delay(refSource, await versionOf(refSource)), ref],
    save: {
      comparison_id: created.saved.id,
      base_revision_id: created.saved.revision_id,
      title: '延时对比（复核）',
    },
  })
  assert.equal(appended.saved.revision_number, 2)
  await assert.rejects(
    request('POST', `/api/notebooks/${book.id}/comparisons`, {
      items: [delay(refSource, await versionOf(refSource)), ref],
      save: { comparison_id: created.saved.id, base_revision_id: created.saved.revision_id },
    }),
    error => error.status === 409,
    'a stale base revision must not overwrite the saved comparison',
  )
  const afterStale = await request(
    'GET',
    `/api/notebooks/${book.id}/comparisons?comparison_id=${created.saved.id}`,
  )
  assert.equal(afterStale.revision.revision_number, 2)
  assert.equal(afterStale.revisions.length, 2)
})
