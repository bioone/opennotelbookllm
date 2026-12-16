// R4-T01 性能记录：逐句复核在每句实际派发前增加一次有索引的成员/版本点查
// （1 次节目存在性 + 1 次 notebook_sources/sources 连接查询）。本脚本在临时
// 工作区上量测这一对查询的成本，作为 100 句排队的单句复核开销上界；不代替
// 真实 100 句端到端排队吞吐（未跑，见回执 Not Run）。
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { startCore, mockProvider } from '../../../tests/fixtures.mjs'

const provider = await mockProvider({
  reply: async () => '## 提纲\n延迟评估与适用条件。',
})
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'perf mock', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', embedding_model: '', is_default: true, api_key: 'perf-key',
  })
  const book = await request('POST', '/api/notebooks', { name: 'perf' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '设备 A', content: '本实验测得延迟 42 ms。只测了一台设备，不能外推。',
  })
  const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
    title: '延迟', briefing: '请核对延迟。', speaker_ids: ['speaker-host'], source_ids: [source.id],
  })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  const exists = db.prepare('SELECT EXISTS(SELECT 1 FROM podcast_episodes WHERE id=?1 AND notebook_id=?2)')
  const link = db.prepare(
    `SELECT ns.chat_revision,s.version_id FROM notebook_sources ns
     JOIN sources s ON s.id=ns.source_id WHERE ns.notebook_id=?1 AND ns.source_id=?2`)
  // Warm-up, then 100 queue slots × one per-line guard each.
  for (let index = 0; index < 20; index += 1) {
    exists.get(episode.id, book.id)
    link.get(book.id, source.id)
  }
  const samples = []
  for (let index = 0; index < 100; index += 1) {
    const start = performance.now()
    exists.get(episode.id, book.id)
    link.get(book.id, source.id)
    samples.push(performance.now() - start)
  }
  db.close()
  samples.sort((a, b) => a - b)
  const pick = q => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))]
  console.log(JSON.stringify({
    mode: 'sqlite_point_lookup_micro',
    note: 'per-line guard query pair; excludes HTTP/JSON and scheduler overhead; not a 100-line end-to-end queue measurement',
    samples: 100,
    median_ms: pick(0.5),
    p95_ms: pick(0.95),
    max_ms: pick(0.999),
    total_ms: samples.reduce((sum, value) => sum + value, 0),
  }, null, 2))
} finally {
  await provider.close()
  await app.cleanup()
}
