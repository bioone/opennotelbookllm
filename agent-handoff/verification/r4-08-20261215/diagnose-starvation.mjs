// Diagnostic: does the injected comparison revision make reclaim_versions keep
// the synthetic versions? Run in repo root.
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
const { startCore } = await import(pathToFileURL(resolve('tests/fixtures.mjs')))
const app = await startCore()
const request = app.core.request.bind(app.core)
const book = await request('POST', '/api/notebooks', { name: 'diag' })
const base = '/api/notebooks/' + book.id
const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'S', kind: 'web', url: 'https://example.org/x', content: '初始' })
const current = (await request('GET', `/api/sources/${source.id}`)).source.version_id
await app.core.stop()
const db = new DatabaseSync(join(app.dataDir, 'notebook.sqlite3'))
const ids = [randomUUID(), randomUUID(), randomUUID()]
try {
  db.exec('BEGIN IMMEDIATE')
  ids.forEach((id, i) => db.prepare(`INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?1,?2,'web',?3,'[]','[]',?4)`)
    .run(id, source.id, 'h' + i, `2026-12-15T00:00:00.00${i}Z`))
  const comparison = randomUUID(), revision = randomUUID()
  db.prepare(`INSERT INTO comparison_results(id,notebook_id,title,current_revision_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`)
    .run(comparison, book.id, 'c', revision, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
  const payload = JSON.stringify({ items: ids.slice(0, 2).map((id, i) => ({ metric: 'm', condition: 'c', value: i, unit: 'ms', source_id: source.id, source_version_id: id })) })
  db.prepare(`INSERT INTO comparison_result_revisions(id,comparison_id,revision_number,origin,result_json,created_at) VALUES(?,?,1,'test',?,'2026-12-15T00:00:00Z')`)
    .run(revision, comparison, payload)
  db.exec('COMMIT')
  const rows = db.prepare('SELECT id, result_json LIKE ? AS hit FROM comparison_result_revisions, (SELECT ? AS pat)').all(`%"${ids[0]}"%`)
  console.log('revision rows:', db.prepare('SELECT COUNT(*) n FROM comparison_result_revisions').get())
  console.log('LIKE hit:', rows)
  console.log('payload head:', payload.slice(0, 120))
} finally { db.close() }
const restarted = await startCore(app.dataDir)
await delay(800)
const reader = new DatabaseSync(join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
try {
  for (const id of ids) {
    console.log('after restart', id.slice(0, 8), reader.prepare('SELECT EXISTS(SELECT 1 FROM source_versions WHERE id=?) AS e').get(id))
  }
  console.log('comparison revisions:', reader.prepare('SELECT COUNT(*) n FROM comparison_result_revisions').get())
  console.log('comparison results:', reader.prepare('SELECT COUNT(*) n FROM comparison_results').get())
  console.log('current:', current.slice(0, 8), reader.prepare('SELECT EXISTS(SELECT 1 FROM source_versions WHERE id=?) AS e').get(current))
} finally { reader.close() }
await restarted.core.stop()
await app.core.stop()
console.log('dataDir kept for inspection:', app.dataDir)
