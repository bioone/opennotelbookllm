// R4-T08 performance record: a 10k-version history is reclaimed in bounded
// background batches. Measures the first two startups (cursor progress) and
// the front-end GET latency while reclaim runs. Measurement only.
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { startCore } from '../../../tests/fixtures.mjs'

const VERSIONS = 10_000
const BATCH = 200

function db(dataDir) {
  return new DatabaseSync(join(dataDir, 'notebook.sqlite3'))
}

const app = await startCore()
const request = app.core.request.bind(app.core)
const book = await request('POST', '/api/notebooks', { name: 'scale' })
const source = await request('POST', '/api/sources', {
  notebook_id: book.id, title: 'History', kind: 'web', url: 'https://example.org/s', content: '初始正文',
})
await app.core.stop()

const ids = []
{
  const connection = db(app.dataDir)
  try {
    connection.exec('BEGIN IMMEDIATE')
    const insert = connection.prepare(
      `INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at)
       VALUES(?1,?2,'web',?3,'[]','[]',?4)`)
    for (let index = 0; index < VERSIONS; index += 1) {
      const id = randomUUID()
      ids.push(id)
      insert.run(id, source.id, `scale-${index}`, `2026-12-15T01:${String(Math.floor(index / 60)).padStart(3, '0')}:${String(index % 60).padStart(2, '0')}Z`)
    }
    connection.exec('COMMIT')
  } finally {
    connection.close()
  }
}

function countVersions() {
  const connection = db(app.dataDir)
  try {
    return connection.prepare('SELECT COUNT(*) AS n FROM source_versions WHERE source_id=?').get(source.id).n
  } finally {
    connection.close()
  }
}

async function measureStartup(label) {
  const started = performance.now()
  const restarted = await startCore(app.dataDir)
  const ready = performance.now() - started
  const read = restarted.core.request.bind(restarted.core)
  const front = []
  let loaded = countVersions()
  let last = loaded
  let stable = 0
  while (performance.now() - started < 20_000) {
    const callStart = performance.now()
    await read('GET', '/api/notebooks')
    front.push(performance.now() - callStart)
    await delay(100)
    const current = countVersions()
    stable = current === last ? stable + 1 : 0
    last = current
    loaded = Math.min(loaded, current)
    if (stable >= 5) break
  }
  const reclaimed = VERSIONS - loaded
  await restarted.core.stop()
  front.sort((a, b) => a - b)
  const pick = q => front.length ? front[Math.min(front.length - 1, Math.floor(front.length * q))] : null
  return {
    label,
    ready_ms: Math.round(ready),
    reclaimed: reclaimed,
    remaining: loaded,
    front_requests: front.length,
    front_median_ms: pick(0.5) === null ? null : Number(pick(0.5).toFixed(2)),
    front_p95_ms: pick(0.95) === null ? null : Number(pick(0.95).toFixed(2)),
    front_max_ms: pick(0.999) === null ? null : Number(pick(0.999).toFixed(2)),
  }
}

const first = await measureStartup('startup-1')
const second = await measureStartup('startup-2')
// Quiet baseline: let this start's own batch settle before timing plain reads.
let quiet = null
{
  const restarted = await startCore(app.dataDir)
  const read = restarted.core.request.bind(restarted.core)
  let last = countVersions()
  let stable = 0
  const waited = performance.now()
  while (performance.now() - waited < 10_000 && stable < 5) {
    await delay(100)
    const current = countVersions()
    stable = current === last ? stable + 1 : 0
    last = current
  }
  const quietStart = performance.now()
  for (let index = 0; index < 5; index += 1) await read('GET', '/api/notebooks')
  quiet = Math.round(performance.now() - quietStart)
  await restarted.core.stop()
}
console.log(JSON.stringify({
  mode: 'background_batch_measurement',
  versions: VERSIONS, batch_limit: BATCH,
  first, second,
  quiet_five_gets_ms: quiet,
  notes: 'cursor advances one bounded batch per startup; front-end requests are served while the background thread runs',
}, null, 2))
await app.cleanup()
