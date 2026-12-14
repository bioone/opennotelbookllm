import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'

// Text sources have no HTTP edit route. Like tests/ask.test.mjs, stage a new
// immutable parse in this case's private, stopped workspace. The chat, restart,
// current-source read and old citation resolution all go through the real core.
// This exercises snapshot preservation, not a live web-refresh provider.
export function stageRevision(dataDir, before, after) {
  assert.equal(after.kind, 'text')
  assert.equal(before.fixture_id, after.id)
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    db.exec('BEGIN IMMEDIATE')
    const old = db.prepare('SELECT * FROM source_versions WHERE source_id=? AND id=?').get(before.source_id, before.version_id)
    const records = JSON.parse(old.chunks)
    assert.equal(records.length, 1, 'the frozen update case is a one-chunk text source')
    assert.notEqual(records[0].content_hash, after.content_hash)
    const pages = JSON.stringify([{ page: null, text: after.content }])
    const hash = createHash('sha256').update('text\n' + pages).digest('hex')
    const next = randomUUID()
    const chunk = {
      ...records[0], id: randomUUID(), content: after.content, content_hash: after.content_hash,
      end_char: Array.from(after.content).length,
    }
    const now = new Date().toISOString()
    db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(next, old.source_id, old.kind, hash, pages, JSON.stringify([chunk]), now)
    assert.equal(db.prepare('UPDATE sources SET version_id=?,pages=?,content=?,content_hash=?,identity_key=?,evidence_revision=?,updated_at=? WHERE id=? AND version_id=?')
      .run(next, pages, after.content, hash, hash, randomUUID(), now, old.source_id, old.id).changes, 1)
    assert.equal(db.prepare('UPDATE chunks SET id=?,content=?,content_hash=?,end_char=? WHERE id=? AND source_id=?')
      .run(chunk.id, chunk.content, chunk.content_hash, chunk.end_char, records[0].id, old.source_id).changes, 1)
    db.exec('COMMIT')
    return next
  } finally {
    db.close()
  }
}
