// Verification-only: vary source count independently of total length.
// The lexical bench keeps 100 sources and varies pages per source, so source
// count cannot be changed there. This reuses the same fixture and payload
// generator, and reports only what the product exposes.
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { writeFile } from 'node:fs/promises'
import { startCore } from '../../../tests/fixtures.mjs'

const { values } = parseArgs({ options: {
  sources: { type: 'string' }, pages: { type: 'string' }, out: { type: 'string' },
} })
const sources = Number(values.sources)
const pages = Number(values.pages)
const marker = i => `zqxplant${String(i).padStart(8, '0')}`
const page = i => ({ page: i + 1, text: `${marker(i)} calibration drift continuous cell cultures photosynthesis reactor sampling 定期校准记录。` })

const app = await startCore()
try {
  const core = app.core
  const book = await core.request('POST', '/api/notebooks', { name: 'Stage' })
  const perSource = []
  const started = performance.now()
  for (let s = 0; s < sources; s++) {
    const one = performance.now()
    await core.request('POST', '/api/sources', {
      notebook_id: book.id,
      title: `Calibration ${String(s).padStart(3, '0')}`,
      kind: 'pdf',
      pages: Array.from({ length: pages }, (_, i) => page(s * pages + i)),
    })
    perSource.push(Number((performance.now() - one).toFixed(3)))
  }
  const importedAt = performance.now()
  const import_ms = Number((importedAt - started).toFixed(3))
  const searchStarted = performance.now()
  const cold = await core.request('POST', '/api/search', { query: marker(0), mode: 'text', limit: 12, explain: true })
  const cold_ms = Number((performance.now() - searchStarted).toFixed(3))
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  let ready_ms = null
  try {
    const probe = db.prepare('SELECT EXISTS(SELECT 1 FROM lexical_dirty) pending FROM lexical_meta WHERE id=1')
    for (let i = 0; i < 6000; i++) {
      const row = probe.get()
      if (row && !row.pending) { ready_ms = Number((performance.now() - importedAt).toFixed(3)); break }
      await delay(50)
    }
  } finally { db.close() }
  const status = await core.request('GET', '/api/search/index')
  const sorted = perSource.slice().sort((a, b) => a - b)
  const result = {
    binary_sha256: process.env.ON_CORE_BIN || null,
    sources, pages_per_source: pages, passages: sources * pages,
    import_ms,
    per_source_p50_ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    per_source_p95_ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    per_source_max_ms: sorted.at(-1),
    cold_ms,
    cold: { path: cold.receipt.lexical.path, fallback: cold.receipt.lexical.fallback,
      rows_read: cold.receipt.rows_read, elapsed_us: cold.receipt.elapsed_us, bm25: cold.receipt.bm25 },
    index_ready_ms: ready_ms,
    lexical_status: status.lexical,
    not_observable: ['HTTP accept/parse vs chunking vs SQLite write vs commit are one synchronous POST /api/sources; the product does not expose per-stage import timings'],
  }
  console.log(JSON.stringify(result))
  if (values.out) await writeFile(values.out, JSON.stringify(result, null, 1))
} finally { await app.cleanup() }
