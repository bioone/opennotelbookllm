// One read-only SQL observer. It never calls the search API to drive indexing.
// The initial/final counts are stable because the fixture does no writes after
// the last import. Frequent polling uses EXISTS rather than recounting rows.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { elapsed } from './metrics.mjs'

const interval = 50
const timeoutMs = 300_000

function state(db) {
  return db.prepare(`SELECT format, generation,
    (SELECT count(*) FROM lexical_dirty) pending,
    (SELECT count(*) FROM lexical_documents) documents
    FROM lexical_meta WHERE id=1`).get()
}

async function untilClean(db, origin, signal) {
  const probe = db.prepare('SELECT EXISTS(SELECT 1 FROM lexical_dirty) pending')
  let lastPending = null
  let polls = 0
  for (;;) {
    signal.throwIfAborted()
    const before = elapsed(origin)
    const { pending } = probe.get()
    polls++
    if (!pending) return {
      last_pending_ms: lastPending, first_empty_ms: elapsed(origin),
      polls, poll_interval_ms: interval,
    }
    if (before > timeoutMs) throw new Error(`index has not drained in ${timeoutMs} ms`)
    lastPending = before
    await delay(interval, undefined, { signal })
  }
}

export async function firstUsable(db, corpus, search, requireBackground) {
  const initial = state(db)
  const cancel = new AbortController()
  try {
    const dispatched = performance.now()
    const [response, observed] = await Promise.all([
      search().then(cold => ({ cold, returned: elapsed(corpus.importedAt), atReturn: state(db) })),
      untilClean(db, corpus.importedAt, cancel.signal),
    ])
    const { cold, returned, atReturn } = response
    const final = state(db)
    assert.equal(final.documents, corpus.size)
    assert.equal(final.pending, 0)
    assert.equal(initial.documents + initial.pending, corpus.size)
    assert.ok(final.generation >= initial.generation)
    const syncRows = cold.lexical.maintenance_rows
    assert.ok(syncRows >= 0 && syncRows <= initial.pending)
    if (requireBackground) {
      assert.ok(syncRows <= 512, `first search blocked on ${syncRows} records of foreground maintenance`)
    }
    return { cold, readiness: {
      initial, at_first_response: atReturn, final,
      first_query_dispatched_ms: +(dispatched - corpus.importedAt).toFixed(3),
      first_usable_ms: returned,
      ...observed,
      maintenance: {
        foreground_rows: syncRows,
        foreground_batches: cold.lexical.committed_batches,
        indexed_by_first_dispatch: initial.documents,
        remaining_nonforeground_rows: initial.pending - syncRows,
        committed_generations: final.generation - initial.generation,
      },
    } }
  } finally { cancel.abort() }
}

export function indexCounts(db, size) {
  const { format, generation, documents, pending } = state(db)
  const { schema_version, chunks } = db.prepare(`SELECT version AS schema_version,
    (SELECT count(*) FROM chunks) AS chunks FROM schema_meta`).get()
  assert.equal(chunks, size)
  assert.equal(documents, size)
  assert.equal(pending, 0)
  // Format 1 is one posting per row. Format 2 groups postings in JSON arrays.
  assert.ok(format === 1 || format === 2, `unknown lexical format ${format}`)
  const sum = format === 1 ? 'count(*)' : 'sum(json_array_length(docs))'
  const { posting_groups, postings } = db.prepare(`SELECT count(*) AS posting_groups,
    ${sum} AS postings FROM lexical_terms`).get()
  assert.ok(postings >= size && posting_groups > 0 && posting_groups <= postings)
  const { bytes } = db.prepare('SELECT page_count * page_size bytes FROM pragma_page_count(), pragma_page_size()').get()
  return { schema_version, format, generation, chunks, documents, pending, postings, posting_groups, sqlite_logical_bytes: bytes }
}
