// Test with ON_TEST_V51_BIN pointing at a pre-upgrade core, or use the local
// schema fixture below. Neither path opens the user's workspace.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CoreProcess } from '../../apps/desktop/electron/core-process.cjs'
import { binary, mockProvider } from '../fixtures.mjs'

function inspect(dir, run) {
  const db = new DatabaseSync(path.join(dir, 'notebook.sqlite3'))
  try { return run(db) } finally { db.close() }
}

const schema = db => db.prepare('SELECT version FROM schema_meta').get().version
const original = db => db.prepare(`SELECT seq, notebook_id, job_id, step_key, capability,
  model, input_tokens, output_tokens, status, started_at, finished_at FROM research_usage ORDER BY seq LIMIT 1`).get()

test('v52: preserve the existing research ledger, cap and index on a failed and a successful upgrade', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'on-v52-'))
  const old = new CoreProcess(process.env.ON_TEST_V51_BIN || binary, dir)
  const broken = new CoreProcess(binary, dir)
  const current = new CoreProcess(binary, dir)
  const provider = await mockProvider({ reply: body => body.messages[0].content.startsWith('你是研究报告助手')
    ? JSON.stringify({ blocks: [{ text: '采样延迟为 42 ms。', citations: [1] }], gaps: [] })
    : '## 采样\n\n采样延迟为 42 ms。[1]' })
  try {
    await old.start()
    const post = (path, value) => old.request('POST', path, value)
    const book = await post('/api/notebooks', { name: '升级测试' })
    const base = '/api/notebooks/' + book.id
    await post('/api/providers', { kind: 'openai', base_url: provider.base_url,
      chat_model: 'v51-test', name: 'v51-fixture', is_default: true })
    const source = await post('/api/sources', { notebook_id: book.id, title: '延迟', content: 'quartz 采样延迟为 42 ms。' })
    const search = { notebook_ids: [book.id], query: 'quartz', mode: 'text', explain: true }
    assert.equal((await post('/api/search', search)).results[0].id, source.id)
    await old.request('PATCH', base + '/usage', { request_limit: 2 })
    await post(base + '/research-reports', { question: '采样延迟是多少？', budget: 1 })
    await old.stop()
    const saved = inspect(dir, db => {
      if (!process.env.ON_TEST_V51_BIN) {
        db.exec(`DROP TRIGGER drop_speech_hold;
          DROP TABLE research_usage_holds;
          ALTER TABLE research_usage DROP COLUMN input_characters;
          UPDATE lexical_meta SET format=1;
          UPDATE schema_meta SET version=51;`)
      }
      assert.equal(schema(db), 51)
      assert.equal(db.prepare('SELECT format FROM lexical_meta').get().format, 1)
      const row = original(db)
      assert.equal(row.status, 'completed')
      db.exec("CREATE TRIGGER abort_upgrade BEFORE UPDATE ON schema_meta WHEN NEW.version=52 BEGIN SELECT RAISE(ABORT,'rollback'); END;")
      return row
    })
    await assert.rejects(broken.start())
    await broken.stop()
    inspect(dir, db => {
      assert.equal(schema(db), 51)
      assert.equal(db.prepare('SELECT format FROM lexical_meta').get().format, 1)
      assert.deepEqual(original(db), saved)
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='research_usage_holds'").get().n, 0)
      db.exec('DROP TRIGGER abort_upgrade')
    })
    await current.start()
    const call = current.request.bind(current)
    const usage = await call('GET', base + '/usage')
    assert.deepEqual([usage.request_limit, usage.request_count, usage.reserved_requests], [2, 1, 0])
    const results = await call('POST', '/api/search', search)
    assert.equal(results.results[0].id, source.id)
    assert.equal(results.receipt.lexical.path, 'postings')
    await call('POST', base + '/artifacts', { kind: 'report' })
    await assert.rejects(call('POST', base + '/artifacts', { kind: 'faq' }), error => error.code === 'usage_budget_exhausted')
    assert.equal(provider.calls.filter(x => x.path.endsWith('/chat/completions')).length, 2)
    inspect(dir, db => {
      assert.equal(schema(db), 52)
      assert.equal(db.prepare('SELECT format FROM lexical_meta').get().format, 2)
      assert.deepEqual(original(db), saved)
      assert.equal(db.prepare('SELECT count(*) n FROM research_usage').get().n, 2)
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    })
  } finally {
    await Promise.all([old.stop(), broken.stop(), current.stop()])
    await provider.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
