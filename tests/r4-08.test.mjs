// R4-T08 (joint R3-T14 / R3-T15 / R3-T22 / R3-T23 / R3-T25): a saved
// comparison keeps the source parse versions it points at, and the reclaim
// cursor never lets a cited prefix starve later reclaimable versions. A
// single-notebook copy names every derived category it does not carry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

async function coreWithNotebook(name) {
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name })
  return { app, request, book, base: `/api/notebooks/${book.id}` }
}

function openDb(dataDir) {
  return new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
}

test('R4-T08: a saved comparison keeps the source version it points at across restart and reclaim', { timeout: 60_000 }, async () => {
  const { app, request, book, base } = await coreWithNotebook('版本保留')
  let restarted
  try {
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: 'Latency', kind: 'web', url: 'https://example.org/a', content: '常温延时 42 ms',
    })
    const old = (await request('GET', `/api/sources/${source.id}`)).source.version_id
    assert.equal(typeof old, 'string')
    const item = { metric: '延时', condition: '常温', value: 42, unit: 'ms', source_id: source.id, source_version_id: old }
    const created = await request('POST', `${base}/comparisons`, { items: [item, item], save: { title: '延迟比较' } })
    assert.match(String(created.saved.id), /^[0-9a-f-]{36}$/)
    assert.equal((await request('GET', `/api/source-versions/${old}`)).id, old)

    // A real parse→refresh transition: same body, a new version becomes current.
    await app.core.stop()
    const db = openDb(app.dataDir)
    const target = randomUUID()
    try {
      db.exec('BEGIN IMMEDIATE')
      db.prepare(
        `INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at)
         SELECT ?,source_id,'web',content_hash,pages,chunks,created_at FROM source_versions WHERE id=?`).run(target, old)
      db.prepare('UPDATE sources SET version_id=?,evidence_revision=? WHERE id=?').run(target, randomUUID(), source.id)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    restarted = await startCore(app.dataDir)
    const read = restarted.core.request.bind(restarted.core)
    // The startup reclaim runs in the background; wait for it to settle.
    await delay(700)
    assert.equal((await read('GET', `/api/sources/${source.id}`)).source.version_id, target)
    // The version a saved comparison names must still be readable.
    assert.equal((await read('GET', `/api/source-versions/${old}`)).id, old)
    const detail = await read('GET', `${base}/comparisons?comparison_id=${created.saved.id}`)
    assert.equal(detail.comparisons[0].items[0].source_version_id, old)
    assert.equal(detail.comparisons[0].items[0].original_text, '42 ms')
  } finally {
    await restarted?.core.stop()
    await app.core.stop()
    await rm(app.dataDir, { recursive: true, force: true })
  }
})

test('R4-T08: a cited prefix never starves later reclaimable versions', { timeout: 60_000 }, async () => {
  const { app, request, book } = await coreWithNotebook('回收推进')
  let restarted
  try {
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: 'History', kind: 'web', url: 'https://example.org/h', content: '初始正文',
    })
    const current = (await request('GET', `/api/sources/${source.id}`)).source.version_id
    await app.core.stop()
    const db = openDb(app.dataDir)
    const ids = Array.from({ length: 210 }, () => randomUUID())
    try {
      db.exec('BEGIN IMMEDIATE')
      const insert = db.prepare(
        `INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at)
         VALUES(?1,?2,'web',?3,'[]','[]',?4)`)
      ids.forEach((id, index) => {
        insert.run(id, source.id, `synthetic-${index}`, `2026-12-15T00:00:${String(index).padStart(3, '0')}Z`)
      })
      // The first 200 synthetic versions are named by a saved comparison; the
      // last 10 are unreferenced and must still be reclaimed.
      const comparison = randomUUID()
      const revision = randomUUID()
      db.prepare(
        `INSERT INTO comparison_results(id,notebook_id,title,current_revision_id,created_at,updated_at)
         VALUES(?,?,?,?,?,?)`).run(comparison, book.id, '历史比较', revision, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
      const payload = JSON.stringify({
        items: ids.slice(0, 200).map((id, index) => ({
          metric: 'm', condition: 'c', value: index, unit: 'ms', source_id: source.id, source_version_id: id,
        })),
      })
      db.prepare(
        `INSERT INTO comparison_result_revisions(id,comparison_id,revision_number,origin,result_json,created_at)
         VALUES(?,?,1,'test',?,'2026-12-15T00:00:00Z')`).run(revision, comparison, payload)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    restarted = await startCore(app.dataDir)
    // Startup reclaim is bounded; poll for the unreferenced tail to disappear.
    let remaining = 10
    for (let attempt = 0; attempt < 25 && remaining > 0; attempt += 1) {
      await delay(200)
      const reader = openDb(app.dataDir)
      try {
        remaining = ids.slice(200).filter(id => reader.prepare('SELECT EXISTS(SELECT 1 FROM source_versions WHERE id=?) AS present').get(id).present).length
      } finally {
        reader.close()
      }
    }
    const reader = openDb(app.dataDir)
    try {
      const surviving = ids.slice(0, 200).filter(id => reader.prepare('SELECT EXISTS(SELECT 1 FROM source_versions WHERE id=?) AS present').get(id).present).length
      const reclaimed = remaining
      assert.equal(surviving, 200, 'every cited version survives')
      assert.equal(reclaimed, 0, 'the unreferenced tail behind a cited prefix is reclaimed')
      assert.ok(reader.prepare('SELECT EXISTS(SELECT 1 FROM source_versions WHERE id=?) AS present').get(current).present)
    } finally {
      reader.close()
    }
  } finally {
    await restarted?.core.stop()
    await app.core.stop()
    await rm(app.dataDir, { recursive: true, force: true })
  }
})

test('R4-T08: a single-notebook copy names the derived categories it does not carry', { timeout: 60_000 }, async () => {
  const provider = await mockProvider({ reply: async () => '## 提纲\n数据检查。' })
  const { app, request, book, base } = await coreWithNotebook('迁移清单')
  try {
    const sp = async path => `/api/notebooks/${book.id}/${path}`
    const bookId = book.id
    const stage = path.resolve(app.dataDir, 'import-staging')
    const asset = `${randomUUID()}.xlsx`
    await mkdir(stage, { recursive: true })
    await writeFile(path.resolve(stage, asset), 'synthetic fixture')
    const cells = [['group', 'score'], ['A', '10'], ['A', '30'], ['B', '60']]
      .flatMap((row, i) => row.map((raw, k) => ({ sheet: 'S', coordinate: 'AB'[k] + (i + 1), raw, unit: null, missing: false })))
    const [job] = await request('POST', '/api/source-imports', {
      notebook_ids: [bookId], items: [{ kind: 'file', name: 'grid.xlsx', asset }], embed: false,
    })
    const ready = await waitForJob(request, await request('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: null, text: 'group score' }], cells,
    }))
    assert.equal(ready.status, 'completed')
    const table = await request('POST', await sp('data-tables'), {
      title: '清单表', ranges: [{ source_id: ready.source_id, sheet: 'S', range: 'A1:B4' }],
    })
    const analysis = await request('POST', await sp('data-table-analyses'), {
      table_id: table.table.id,
      steps: [{ op: 'group_by', column: 'group' }, { op: 'aggregate', column: 'score', function: 'mean' }, { op: 'chart', kind: 'bar' }],
    })
    await request('POST', await sp('interactive-artifacts'), { title: '清单页', analysis_id: analysis.id })
    const { manifest, bundle } = await request('POST', await sp('portable-copy'), { mode: 'migration' })
    const kinds = manifest.items.map(entry => entry.kind)
    const omitted = Object.fromEntries(manifest.omitted.map(entry => [entry.kind, entry]))
    assert.ok(kinds.includes('data_table'), 'the copied table is listed as a carried item')
    assert.equal(bundle.data_tables.length, 1)
    assert.equal(omitted.data_table_analyses.counts.data_table_analyses, 1, 'analyses are named with a live count')
    assert.equal(omitted.interactive_artifacts.counts.interactive_artifacts, 1, 'pages are named with a live count')
    assert.ok(String(omitted.data_table_analyses.reason).length > 0)
    assert.ok(String(omitted.interactive_artifacts.reason).length > 0)
    // Restore and reconcile: the table arrives, the disclosed omissions stay
    // behind exactly as the preview said.
    const { notebook: copy } = await request('POST', '/api/portable-copy/import', { manifest, bundle })
    const copiedBase = `/api/notebooks/${copy.id}`
    const workspace = await request('GET', `${copiedBase}/workspace`)
    assert.equal(workspace.data_tables.length, 1)
    assert.equal((await request('GET', `${copiedBase}/data-table-analyses`)).length, 0)
    assert.equal((await request('GET', `${copiedBase}/interactive-artifacts`)).length, 0)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})
