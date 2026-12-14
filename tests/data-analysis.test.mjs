// R3-T24: only registered analysis operations run over a selected table
// revision. A saved analysis replays identically against the same revision,
// formula-looking cells stay data, and no arbitrary code entry exists.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { startCore, waitForJob } from './fixtures.mjs'

const cells = [
  { sheet: 'S', coordinate: 'A1', raw: '名称', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B1', raw: '类别', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C1', raw: '数值', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A2', raw: '甲', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B2', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C2', raw: '1', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A3', raw: '乙', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B3', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C3', raw: '2', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A4', raw: '丙', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B4', raw: 'Y', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C4', raw: '=1+1', unit: null, missing: false },
]

test('R3-T24: registered analysis replays identically and never runs code', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '分析本' })
  const other = await request('POST', '/api/notebooks', { name: '别的本' })
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), 'staged grid bytes')
  const [job] = await request('POST', '/api/source-imports', { notebook_ids: [book.id], items: [{ kind: 'file', name: 'grid.xlsx', asset }], embed: false })
  const accepted = await request('POST', `/api/source-imports/${job.id}/file`, { pages: [{ page: null, text: '名称 类别 数值' }], cells })
  const done = await waitForJob(request, accepted)
  assert.equal(done.status, 'completed', done.error)

  const table = await request('POST', `/api/notebooks/${book.id}/data-tables`, {
    title: '网格', ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:C4' }],
  })
  const tableId = table.table.id
  const revisionId = table.revision.id
  const base = `/api/notebooks/${book.id}/data-table-analyses`

  const result = await request('POST', base, { table_id: tableId, steps: [
    { op: 'filter', column: '类别', operator: 'eq', value: 'X' },
    { op: 'group_by', column: '类别' },
    { op: 'aggregate', column: '数值', function: 'mean' },
    { op: 'chart', kind: 'bar' },
  ] })
  assert.equal(result.revision_id, revisionId)
  assert.equal(result.result.rows.length, 1)
  assert.equal(result.result.rows[0][0], 'X')
  assert.equal(Number(result.result.rows[0][1]), 1.5)
  assert.equal(result.result.chart.kind, 'bar')
  assert.deepEqual(result.result.chart.labels, ['X'])
  assert.equal(result.result.chart.values[0], 1.5)
  assert.ok(result.input_digest)

  const replay = await request('POST', `/api/data-table-analyses/${result.id}/replay`, {})
  assert.equal(replay.identical, true)
  assert.deepEqual(replay.result, result.result)

  const revision = await request('GET', `/api/notebooks/${book.id}/data-tables/${tableId}/revisions/${revisionId}`)
  assert.equal(revision.rows.length, 4)
  assert.equal(revision.rows[3].at(-1).value, '=1+1')

  const formula = await request('POST', base, { table_id: tableId, steps: [
    { op: 'filter', column: '数值', operator: 'contains', value: '=' },
    { op: 'aggregate', column: '数值', function: 'sum' },
  ] })
  assert.equal(Math.abs(Number(formula.result.rows[0][1])), 0)
  assert.equal(formula.result.skipped_non_numeric, 1)

  await assert.rejects(request('POST', base, { table_id: tableId, steps: Array.from({ length: 9 }, () => ({ op: 'filter', column: '类别', value: 'X' })) }), /1 到 8/)
  await assert.rejects(request('POST', base, { table_id: tableId, steps: [{ op: 'filter', column: '不存在', value: 'X' }] }), /不存在的列/)
  await assert.rejects(request('POST', base, { table_id: tableId, steps: [{ op: 'exec', code: 'return 1' }] }), /不支持的分析操作/)
  await assert.rejects(request('POST', `/api/notebooks/${book.id}/code`, { code: 'return 1' }), error => error.status === 404)
  await assert.rejects(request('POST', `/api/notebooks/${other.id}/data-table-analyses`, { table_id: tableId, steps: [{ op: 'filter', column: '类别', value: 'X' }] }), error => error.status === 404)
})
