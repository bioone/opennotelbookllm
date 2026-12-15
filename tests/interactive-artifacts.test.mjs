// R3-T25: a saved analysis becomes an offline interactive artifact. The page is
// escaped and scriptless with a strict CSP, the export is byte-identical, the
// data survives a restart with zero generation, and there is no publish route.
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
  { sheet: 'S', coordinate: 'A2', raw: '甲<script>alert(1)</script>', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B2', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C2', raw: '1', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A3', raw: '乙', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B3', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C3', raw: '2', unit: null, missing: false },
]

test('R3-T25: offline interactive artifact is scriptless, exportable and stable across restart', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '成果本' })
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
    title: '网格', ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:C3' }],
  })
  const analysis = await request('POST', `/api/notebooks/${book.id}/data-table-analyses`, {
    table_id: table.table.id,
    steps: [
      { op: 'group_by', column: '名称' },
      { op: 'aggregate', column: '数值', function: 'sum' },
      { op: 'chart', kind: 'bar' },
    ],
  })

  const artifact = await request('POST', `/api/notebooks/${book.id}/interactive-artifacts`, { title: '分组结果', analysis_id: analysis.id })
  const html = artifact.html
  assert.equal(artifact.template, 'chart_table_v1', 'the only registered template is the default')
  assert.deepEqual(artifact.data, analysis.result, 'the artifact carries the saved analysis result, not a recomputation')
  assert.match(html, /<details><summary>数据表<\/summary>/)
  assert.match(html, /<svg role="img" aria-label="分组数值图"/)
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1]
  assert.equal(csp, "default-src 'none'; style-src 'unsafe-inline'", 'the page carries the backend-defined CSP verbatim')
  assert.doesNotMatch(html, /<script/i)
  assert.doesNotMatch(html, /https?:\/\//i)
  assert.doesNotMatch(html, /fetch\(/i)
  assert.doesNotMatch(html, /<link|<iframe|<img/i)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, 'the cell text is escaped, not executed')
  assert.ok(artifact.input_digest)

  const exported = await request('GET', `/api/interactive-artifacts/${artifact.id}/export`)
  assert.equal(exported.media_type, 'text/html')
  assert.match(exported.filename, /\.html$/)
  assert.equal(Buffer.from(exported.base64, 'base64').toString('utf8'), html)
  assert.equal(exported.input_digest, artifact.input_digest)

  await assert.rejects(request('POST', `/api/notebooks/${book.id}/interactive-artifacts`, { title: '未知模板', analysis_id: analysis.id, template: 'eval_v1' }), /未知的成果模板/)
  await assert.rejects(request('POST', `/api/notebooks/${other.id}/interactive-artifacts`, { title: '外本', analysis_id: analysis.id }), error => error.status === 404)
  await assert.rejects(request('POST', `/api/interactive-artifacts/${artifact.id}/publish`, {}), error => error.status === 404)

  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const again = await read('GET', `/api/interactive-artifacts/${artifact.id}`)
    assert.equal(again.html, html)
    assert.equal(again.input_digest, artifact.input_digest)
    assert.deepEqual(again.data, artifact.data)
    assert.equal((await read('GET', `/api/notebooks/${book.id}/interactive-artifacts`)).length, 1)
  } finally {
    await reopened.cleanup()
  }
})
