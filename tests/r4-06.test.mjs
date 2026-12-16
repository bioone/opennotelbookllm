// R4-T06: chart, result table, statistics and the offline export must all be
// projections of one materialized, signed, nullable point series.
//
// Scenario: a table with a missing value and a negative number, drawn as a
// line chart. The missing cell must stay a missing break point (never zero,
// never another row's value), the negative value must stay negative, and an
// illegal or out-of-order pipeline must be refused with a located error
// instead of being silently coerced. The exported bytes must carry the same
// point list that the analysis returned.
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
  { sheet: 'S', coordinate: 'A2', raw: 'A', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B2', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C2', raw: '', unit: null, missing: true },
  { sheet: 'S', coordinate: 'A3', raw: 'B', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B3', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C3', raw: '-2', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A4', raw: 'C', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B4', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C4', raw: '3', unit: null, missing: false },
]

const group = { op: 'group_by', column: '名称' }
const mean = { op: 'aggregate', column: '数值', function: 'mean' }
const sum = { op: 'aggregate', column: '数值', function: 'sum' }
const line = { op: 'chart', kind: 'line' }
const bar = { op: 'chart', kind: 'bar' }

// The table cell for a nullable point: an empty cell means missing; anything
// else must parse back to the same number the series carries.
const cellValue = text => (text === '' || text === null || text === undefined ? null : Number(text))

function attrs(tag) {
  return Object.fromEntries([...tag.matchAll(/([a-zA-Z][a-zA-Z0-9-]*)="([^"]*)"/g)].map(match => [match[1], match[2]]))
}

function elements(html, name) {
  return (html.match(new RegExp(`<${name}[^>]*>`, 'g')) ?? []).map(attrs)
}

test('R4-T06: one materialized series feeds chart, table, statistics and export', { timeout: 120_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'R4T06 本' })
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), 'staged grid bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id], items: [{ kind: 'file', name: 'grid.xlsx', asset }], embed: false,
  })
  const accepted = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: '名称 类别 数值' }], cells,
  })
  const done = await waitForJob(request, accepted)
  assert.equal(done.status, 'completed', done.error)

  const table = await request('POST', `/api/notebooks/${book.id}/data-tables`, {
    title: '缺测网格', ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:C4' }],
  })
  const base = `/api/notebooks/${book.id}/data-table-analyses`
  const analyze = steps => request('POST', base, { table_id: table.table.id, steps })

  const analysis = await analyze([group, mean, line])
  let artifact
  let html

  await t.test('missing stays a break point, the negative stays negative', () => {
    const series = analysis.result.series_v2
    assert.ok(series, 'a charted analysis must materialize series_v2')
    assert.equal(series.version, 2)
    assert.equal(series.kind, 'line')
    assert.equal(series.x, '名称')
    assert.equal(series.aggregate, 'mean')
    assert.deepEqual(series.points, [
      { key: 'A', value: null, unit: null, missing: true },
      { key: 'B', value: -2, unit: null, missing: false },
      { key: 'C', value: 3, unit: null, missing: false },
    ], 'the point list is the single source: missing is null, signs are kept')
    assert.deepEqual(analysis.result.chart.labels, ['A', 'B', 'C'])
    assert.deepEqual(analysis.result.chart.values, [null, -2, 3], 'the chart values keep the missing break and the sign')
    assert.equal(analysis.result.chart.kind, 'line')
    assert.ok(analysis.result.chart.values[1] < 0)
  })

  await t.test('table, chart and statistics read the same seven key fields', () => {
    const series = analysis.result.series_v2
    assert.deepEqual(analysis.result.columns, ['名称', 'value'])
    assert.equal(analysis.result.rows.length, series.points.length, 'one table row per series point')
    series.points.forEach((point, index) => {
      assert.equal(analysis.result.rows[index][0], point.key, `row ${index} key matches point`)
      assert.equal(cellValue(analysis.result.rows[index][1]), point.value, `row ${index} value matches point`)
      assert.equal(analysis.result.chart.labels[index], point.key)
      assert.equal(analysis.result.chart.values[index], point.value)
    })
    assert.equal(series.valid_count, 2)
    assert.equal(series.missing_count, 1)
    assert.equal(series.valid_count + series.missing_count, series.points.length)
    assert.equal(analysis.result.skipped_non_numeric, 0)
  })

  await t.test('the export is byte-identical and point-identical to the chart', async () => {
    artifact = await request('POST', `/api/notebooks/${book.id}/interactive-artifacts`, {
      title: '缺测折线', analysis_id: analysis.id,
    })
    assert.deepEqual(artifact.data.series_v2, analysis.result.series_v2, 'the stored page keeps the one series')
    html = artifact.html
    assert.match(html, /<svg role="img" aria-label="分组数值图"/)

    const zero = elements(html, 'line').find(item => item['data-zero-axis'] === 'true')
    assert.ok(zero, 'the chart declares a zero axis')
    const zeroY = Number(zero.y1)
    assert.equal(Number(zero.y1), Number(zero.y2), 'the zero axis is horizontal')

    const segments = elements(html, 'line')
      .filter(item => item.class === 'series-segment')
      .map(item => [Number(item['data-from']), Number(item['data-to'])])
    assert.deepEqual(segments, [[1, 2]], 'the missing point breaks the line: no segment touches point 0')

    const markers = elements(html, 'circle')
    assert.equal(markers.length, 3, 'one marker per series point')
    markers.forEach((marker, index) => {
      const point = analysis.result.series_v2.points[index]
      assert.equal(Number(marker['data-point']), index)
      assert.equal(marker['data-point-key'], point.key)
      assert.equal(marker['data-missing'], String(point.missing))
      if (point.missing) assert.equal(marker['data-value'], undefined, 'a missing point carries no value')
      else assert.equal(Number(marker['data-value']), point.value)
      assert.ok(Number.isFinite(Number(marker.cx)))
      assert.ok(Number.isFinite(Number(marker.cy)))
    })
    const missing = markers[0]
    const negative = markers[1]
    const positive = markers[2]
    assert.ok(Number(negative.cy) > zeroY, 'the negative point sits below the zero axis')
    assert.ok(Number(positive.cy) < zeroY, 'the positive point sits above the zero axis')
    assert.equal(missing['data-missing'], 'true')

    const caption = elements(html, 'p').find(item => item.class === 'chart-caption')
    assert.ok(caption, 'the page declares the aggregate and the valid/missing counts')
    assert.equal(caption['data-chart-kind'], 'line')
    assert.equal(caption['data-aggregate'], 'mean')
    assert.equal(Number(caption['data-valid-count']), 2)
    assert.equal(Number(caption['data-missing-count']), 1)

    const exported = await request('GET', `/api/interactive-artifacts/${artifact.id}/export`)
    assert.equal(Buffer.from(exported.base64, 'base64').toString('utf8'), html, 'export bytes equal the stored page')
    assert.equal(exported.input_digest, artifact.input_digest)
  })

  await t.test('desktop geometry and export geometry are the same test vector', async () => {
    const { chartGeometry, readSeriesV2, rowsMatchSeries, seriesTableRows } = await import('../apps/desktop/src/data-tables/series.ts')
    const series = readSeriesV2(analysis.result.series_v2)
    assert.ok(series, 'the desktop reads the materialized series')
    assert.equal(rowsMatchSeries(analysis.result.columns, analysis.result.rows, series), true)
    assert.deepEqual(seriesTableRows(series), [['A', ''], ['B', '-2'], ['C', '3']])

    const geometry = chartGeometry(series)
    assert.ok(geometry)
    assert.equal(geometry.kind, 'line')
    assert.equal(geometry.zeroY, Number(elements(html, 'line').find(item => item['data-zero-axis'] === 'true').y1))
    for (const point of geometry.points) {
      const marker = elements(html, 'circle').find(item => Number(item['data-point']) === point.index)
      assert.ok(marker, `export marker ${point.index} exists`)
      assert.ok(Math.abs(Number(marker.cx) - point.x) <= 0.11, `x of point ${point.index}`)
      assert.ok(Math.abs(Number(marker.cy) - point.y) <= 0.11, `y of point ${point.index}`)
    }
    assert.deepEqual(geometry.segments.map(item => [item.from, item.to]), [[1, 2]])

    assert.equal(readSeriesV2({ version: 2, kind: 'line', x: '名称', points: [{ key: 'A', value: null, missing: false }] }), null,
      'inconsistent point flags are refused')
    assert.ok(readSeriesV2({ version: 2, kind: 'line', x: '名称', points: [{ key: 'A', value: null, missing: true }] }),
      'a consistent legacy-shaped series is still readable')
    assert.equal(readSeriesV2({ columns: ['名称', 'value'], rows: [['A', '']], chart: { kind: 'bar' } }), null,
      'an old result without series_v2 is not interpreted as a graph')
  })

  await t.test('unknown or out-of-order steps are refused with a located error', async () => {
    const check = (steps, pattern) => assert.rejects(
      request('POST', base, { table_id: table.table.id, steps }),
      error => {
        assert.equal(error.status, 400, `status for ${pattern}`)
        assert.match(error.message, pattern)
        return true
      },
    )
    await check([{ op: 'exec', code: 'return 1' }], /第 1 步（exec）[\s\S]*不支持的分析操作/)
    await check([{ op: 'filter', column: '类别', operator: 'invalid', value: 'X' }], /第 1 步（filter）[\s\S]*筛选操作符/)
    await check([group, { op: 'aggregate', column: '数值', function: 'median' }], /第 2 步（aggregate）[\s\S]*聚合函数/)
    await check([mean, group, bar], /第 2 步（group_by）/)
    await check([group, mean, line, sum], /第 4 步（aggregate）[\s\S]*图表/)
    await check([group, mean, { op: 'chart', kind: 'pie' }], /第 3 步（chart）[\s\S]*图表类型/)
    await check([line], /第 1 步（chart）[\s\S]*图表需要先分组/)
    await check([group, line], /第 2 步（chart）[\s\S]*图表需要先聚合/)
    const saved = await request('GET', base)
    assert.equal(saved.length, 1, 'a refused pipeline is never stored')
  })

  await t.test('a no-chart branch materializes the same series; an all-missing series explains itself', async () => {
    const noChart = await analyze([group, sum])
    assert.equal(noChart.result.chart, undefined)
    assert.equal(noChart.result.series_v2.kind, 'table')
    assert.deepEqual(noChart.result.series_v2.points.map(point => [point.key, point.value]), [['A', null], ['B', -2], ['C', 3]])
    noChart.result.series_v2.points.forEach((point, index) => {
      assert.equal(noChart.result.rows[index][0], point.key)
      assert.equal(cellValue(noChart.result.rows[index][1]), point.value)
    })

    // The declared pipeline starts with `filter*`: two filters are one stage.
    const twiceFiltered = await analyze([
      { op: 'filter', column: '类别', operator: 'eq', value: 'X' },
      { op: 'filter', column: '名称', operator: 'neq', value: 'A' },
      group, sum,
    ])
    assert.deepEqual(twiceFiltered.result.series_v2.points.map(point => point.key), ['B', 'C'])

    const empty = await analyze([
      { op: 'filter', column: '名称', operator: 'eq', value: 'A' }, group, mean, line,
    ])
    assert.equal(empty.result.series_v2.valid_count, 0)
    assert.equal(empty.result.series_v2.points[0].missing, true)
    const emptyArtifact = await request('POST', `/api/notebooks/${book.id}/interactive-artifacts`, {
      title: '全缺', analysis_id: empty.id,
    })
    assert.match(emptyArtifact.html, /data-series-empty="true"/)
    assert.doesNotMatch(emptyArtifact.html, /<svg role="img"/)

    // A stored legacy result (no series_v2) must never become a guessed graph:
    // a new artifact from it keeps the original table and withholds the chart.
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      const legacy = { ...analysis.result }
      delete legacy.series_v2
      db.prepare('UPDATE data_table_analyses SET result_json=? WHERE id=?').run(JSON.stringify(legacy), analysis.id)
    } finally { db.close() }
    const legacyArtifact = await request('POST', `/api/notebooks/${book.id}/interactive-artifacts`, {
      title: '旧版分析', analysis_id: analysis.id,
    })
    assert.match(legacyArtifact.html, /data-chart-fallback="true"/)
    assert.doesNotMatch(legacyArtifact.html, /<svg role="img"/)
    assert.match(legacyArtifact.html, /<details><summary>数据表<\/summary>/)
  })
})
