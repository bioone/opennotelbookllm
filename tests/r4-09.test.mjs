// R4-T09 (joint R3-T12 / R3-T31): the search explain receipt carries a
// recomputable trace. Sequential stages never cover the same span twice, the
// uncovered rest is reported instead of hidden, parallel branch coverage stays
// in rows, and enabling the trace changes neither the ranking nor the ability
// to trace the next request after a failed one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

const MARKER = 'TRACE_MARKER_4721'

async function configured() {
  const provider = await mockProvider({ reply: async () => 'trace fixture' })
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'trace mock', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture', embedding_model: 'embed-a', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'Trace 本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '标记资料',
    content: `${'前文。'.repeat(40)}${MARKER} 是本次唯一标记。${'后文。'.repeat(40)}`,
  })
  return { provider, app, request, book, source }
}

function traceOf(response) {
  return response.receipt?.trace
}

test('R4-T09: the explain trace is recomputable and its stages never overcount', { timeout: 30_000 }, async () => {
  const { provider, app, request, book, source } = await configured()
  try {
    const response = await request('POST', '/api/search', {
      query: MARKER, notebook_ids: [book.id], mode: 'text', explain: true,
    })
    const trace = traceOf(response)
    assert.ok(trace, 'explain answers carry a trace')
    assert.equal(trace.rev, 1)
    const accounted = trace.stages.reduce((sum, stage) => sum + stage.us, 0)
    assert.equal(trace.accounted_us, accounted)
    assert.equal(trace.unaccounted_us, Math.max(trace.total_us - accounted, 0))
    assert.equal(trace.overcounted, false, 'sequential stages cannot cover the same span twice')
    assert.ok(accounted <= trace.total_us)
    assert.equal(trace.rows, response.receipt.rows_read.read_total)
    assert.equal(trace.sql_steps, response.receipt.sql.statement_runs)
    assert.equal(trace.scope.notebooks, 1)
    assert.ok(trace.scope.kinds.includes('source'))
    assert.equal(typeof trace.ready, 'boolean')
    assert.ok(Number.isInteger(trace.coverage.sparse_rows))
    assert.ok(Number.isInteger(trace.coverage.dense_rows))
    assert.equal(trace.coverage.fused_rows, response.receipt.ranked ?? trace.coverage.fused_rows)
    assert.ok(trace.stages.every(stage => stage.us >= 0))
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T09: enabling the trace does not change the ranking', { timeout: 30_000 }, async () => {
  const { provider, app, request, book, source } = await configured()
  try {
    const without = await request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'text', explain: false })
    const withTrace = await request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'text', explain: true })
    assert.equal(without.receipt, undefined, 'no trace unless explicitly asked')
    assert.deepEqual(withTrace.results, without.results, 'the trace must not perturb ranking')
    assert.ok(traceOf(withTrace))
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T09: a failed round does not lose the next trace and keeps its own error', { timeout: 30_000 }, async () => {
  const { provider, app, request, book, source } = await configured()
  try {
    await assert.rejects(
      request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'bogus', explain: true }),
      { status: 400 },
    )
    const next = await request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'text', explain: true })
    assert.ok(traceOf(next), 'a refused request leaves the trace path usable')
    assert.equal(traceOf(next).overcounted, false)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T09: cold and warm searches both trace, and the dense branch reports coverage rows', { timeout: 40_000 }, async () => {
  const { provider, app, request, book, source } = await configured()
  try {
    const cold = await request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'text', explain: true })
    await waitForJob(request, await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id }))
    const warm = await request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'text', explain: true })
    for (const trace of [traceOf(cold), traceOf(warm)]) {
      assert.ok(trace)
      assert.equal(trace.overcounted, false)
      assert.ok(trace.unaccounted_us >= 0)
    }
    const dense = await request('POST', '/api/search', { query: MARKER, notebook_ids: [book.id], mode: 'vector', explain: true })
    const trace = traceOf(dense)
    assert.ok(trace)
    assert.equal(trace.overcounted, false)
    assert.equal(trace.coverage.sparse_rows, 0, 'vector mode has no sparse branch')
    assert.equal(trace.coverage.dense_rows, trace.coverage.fused_rows, 'dense rows are coverage, not time')
  } finally {
    await provider.close()
    await app.cleanup()
  }
})
