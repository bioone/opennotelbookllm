import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { startCore } from '../../fixtures.mjs'
import { coreRss, elapsed, proposal } from './metrics.mjs'
import { firstUsable, indexCounts } from './readiness.mjs'
import { frequentSearches, measure, seed, warmSearches } from './workload.mjs'

export async function trial(size, requireBackground) {
  const app = await startCore()
  try {
    const { core } = app
    const pid = core.child.pid
    const rss_bytes = { before_import: await coreRss(pid) }
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    let corpus, first, confirmed, warm, excluded, frequent, counts
    try {
      db.exec('PRAGMA busy_timeout=5000')
      corpus = await seed(core, size)
      // No console, RSS subprocess or sleep between import and first request.
      first = await firstUsable(db, corpus, () => measure(core, corpus, 0, false, true), requireBackground)
      confirmed = await measure(core, corpus, 0, false)
      first.readiness.postings_confirmed_ms = elapsed(corpus.importedAt)
      assert.equal(confirmed.lexical.generation, first.readiness.final.generation)
      console.log(`Imported ${size} pages in ${corpus.import_ms} ms. First usable ${first.readiness.first_usable_ms} ms, index observed clean ${first.readiness.first_empty_ms} ms`)
      rss_bytes.after_index_ready = await coreRss(pid)
      warm = await warmSearches(core, corpus, confirmed)
      excluded = await measure(core, corpus, size - 1, true)
      rss_bytes.after_warm = await coreRss(pid)
      frequent = await frequentSearches(core, corpus)
      counts = indexCounts(db, size)
      assert.equal(counts.generation, confirmed.lexical.generation)
      rss_bytes.after_frequent = await coreRss(pid)
    } finally { db.close() }
    await core.stop()
    const reopened = await startCore(app.dataDir)
    let after_restart
    try {
      after_restart = await measure(reopened.core, corpus, size - 1, false)
      assert.equal(after_restart.lexical.generation, confirmed.lexical.generation)
      rss_bytes.after_restart_search = await coreRss(reopened.core.child.pid)
    } finally { await reopened.cleanup() }
    const parity = frequent.selected.samples[0]
    return {
      input_sha256: corpus.input_sha256, import_ms: corpus.import_ms, counts,
      cold: first.cold, readiness: first.readiness, warm, excluded, after_restart, rss_bytes, frequent,
      parity: { scope: 'selected', query: parity.query, grouped_records: parity.hits,
        identical_results_scores_pagination: true, indexed: parity.rows_read, exhaustive: parity.exhaustive.rows_read },
      proposed_latency: {
        marker_global: proposal(warm.global), marker_selected: proposal(warm.selected),
        frequent_global: proposal(frequent.global), frequent_selected: proposal(frequent.selected),
      },
    }
  } finally { await app.cleanup() }
}
