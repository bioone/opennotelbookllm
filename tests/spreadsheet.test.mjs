import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startCore } from './fixtures.mjs'

const cells = [
  { sheet: '测量', coordinate: 'A1', raw: '浓度', unit: null, missing: false },
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]

test('T12-A: an imported sheet keeps the measurement unit and the empty cell address', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '表格' })
    const stage = path.join(app.dataDir, 'import-staging')
    const key = `${randomUUID()}.xlsx`
    await mkdir(stage)
    await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
    const [job] = await request('POST', '/api/source-imports', {
      notebook_ids: [book.id],
      items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '测量表' }],
      embed: false,
    })
    let done = await request('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: null, text: '测量\n浓度\t42 mM\n对照\t' }],
      cells,
    })
    for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
      await delay(20)
      done = await request('GET', `/api/jobs/${done.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
    const table = await request('GET', `/api/sources/${done.source_id}/cells`)
    const measurement = table.cells.find(cell => cell.coordinate === 'B1')
    const empty = table.cells.find(cell => cell.coordinate === 'B2')
    assert.equal(measurement.sheet, '测量')
    assert.equal(measurement.raw, '42 mM')
    assert.equal(measurement.unit, 'mM')
    assert.equal(measurement.missing, false)
    assert.equal(empty.raw, '')
    assert.equal(empty.unit, null)
    assert.equal(empty.missing, true)
  } finally { await app.cleanup() }
})
