// Use a real v50 core when available. CI can also reconstruct the same
// extension-free database from today's schema, in a private temporary folder.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CoreProcess } from '../../apps/desktop/electron/core-process.cjs'
import { binary } from '../fixtures.mjs'

function rewind(db) {
  for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'lexical_*'").all()) {
    assert.match(row.name, /^lexical_[a-z_]+$/)
    db.exec('DROP TRIGGER ' + row.name)
  }
  db.exec(`
    DROP TABLE lexical_terms;
    DROP TABLE lexical_documents;
    DROP TABLE lexical_dirty;
    DROP TABLE lexical_meta;
    DROP TRIGGER IF EXISTS drop_speech_hold;
    DROP TABLE IF EXISTS research_usage_holds;
    DROP TABLE research_usage_limits;
    DROP TABLE research_usage;
    ALTER TABLE learning_overviews DROP COLUMN context_plan_json;
    ALTER TABLE quiz_revisions DROP COLUMN context_plan_json;
    ALTER TABLE mind_maps DROP COLUMN context_plan_json;
    ALTER TABLE source_guides DROP COLUMN receipt_json;
    UPDATE schema_meta SET version=50;
  `)
}

const schema = db => db.prepare('SELECT version FROM schema_meta').get().version
const inspect = (file, run) => {
  const db = new DatabaseSync(file)
  try { run(db) } finally { db.close() }
}

test('v51 migration rolls back every new table and column on failure, then preserves v50 edits and scope', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'on-upgrade-v51-'))
  const file = path.join(dir, 'notebook.sqlite3')
  const before = new CoreProcess(process.env.ON_TEST_V50_BIN || binary, dir)
  const failed = new CoreProcess(binary, dir)
  const after = new CoreProcess(binary, dir)
  try {
    await before.start()
    const call = before.request.bind(before)
    const book = await call('POST', '/api/notebooks', { name: '升级留存' })
    const source = await call('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '传感器', content: 'quartz 测试 42 ms' })
    const note = await call('POST', '/api/notes', { notebook_id: book.id, title: '历史', content: '第一版' })
    await call('PATCH', '/api/notes/' + note.id, { content: '第二版' })
    await before.stop()
    inspect(file, db => {
      if (!process.env.ON_TEST_V50_BIN) rewind(db)
      assert.equal(schema(db), 50)
      db.exec("CREATE TRIGGER refuse_v51 BEFORE UPDATE ON schema_meta WHEN NEW.version=51 BEGIN SELECT RAISE(ABORT,'rollback'); END;")
    })
    await assert.rejects(failed.start())
    await failed.stop()
    inspect(file, db => {
      assert.equal(schema(db), 50)
      assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name LIKE 'lexical_%' OR name LIKE 'research_usage%'").get().n, 0)
      for (const table of ['mind_maps', 'learning_overviews', 'quiz_revisions', 'source_guides']) {
        assert.equal(db.prepare("SELECT COUNT(*) n FROM pragma_table_info(?) WHERE name IN ('context_plan_json','receipt_json')").get(table).n, 0)
      }
      db.exec('DROP TRIGGER refuse_v51')
    })
    await after.start()
    const current = after.request.bind(after)
    const history = await current('GET', '/api/notes/' + note.id + '/revisions')
    assert.deepEqual(history.revisions.map(item => item.content), ['第二版', '第一版'])
    // Library search returns one result per source. The notebook-only
    // endpoint with singular notebook_id instead returns chunk IDs.
    const result = await current('POST', '/api/search', { query: 'quartz', notebook_ids: [book.id], mode: 'text', explain: true })
    assert.deepEqual(result.results.map(row => row.id), [source.id])
    inspect(file, db => {
      assert.equal(schema(db), 52)
      assert.equal(db.prepare('SELECT count(*) n FROM research_usage').get().n, 0)
      assert.ok(db.prepare('SELECT count(*) n FROM lexical_documents').get().n > 0)
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    })
  } finally {
    await Promise.all([before.stop(), failed.stop(), after.stop()])
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
