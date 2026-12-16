// R4-T09 performance record: instrumentation overhead of the explain trace.
// Alternates explain on/off for five rounds each on a synthetic library and
// reports the wall-clock difference. Measurement only.
import { startCore, mockProvider } from '../../../tests/fixtures.mjs'

const ROUNDS = 5
const provider = await mockProvider({ reply: async () => 'overhead fixture' })
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'overhead', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'Overhead' })
  const content = Array.from({ length: 400 }, (_, index) => `第 ${index} 段：${'证据文字'.repeat(30)} OVERHEAD_MARKER_${index} 结束。`).join('\n')
  await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '大资料', content })
  // Warm the index once so both variants measure the ready path.
  await request('POST', '/api/search', { query: 'OVERHEAD_MARKER_200', notebook_ids: [book.id], mode: 'text', explain: false })

  const off = []
  const on = []
  for (let round = 0; round < ROUNDS; round += 1) {
    let start = performance.now()
    await request('POST', '/api/search', { query: 'OVERHEAD_MARKER_200', notebook_ids: [book.id], mode: 'text', explain: false })
    off.push(performance.now() - start)
    start = performance.now()
    await request('POST', '/api/search', { query: 'OVERHEAD_MARKER_200', notebook_ids: [book.id], mode: 'text', explain: true })
    on.push(performance.now() - start)
  }
  const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  console.log(JSON.stringify({
    mode: 'alternating_rounds', rounds: ROUNDS,
    explain_off_ms: off.map(value => Number(value.toFixed(2))),
    explain_on_ms: on.map(value => Number(value.toFixed(2))),
    median_off_ms: Number(median(off).toFixed(2)),
    median_on_ms: Number(median(on).toFixed(2)),
    overhead_ms: Number((median(on) - median(off)).toFixed(2)),
    notes: 'single warm index; overhead includes trace construction and JSON only, no new I/O',
  }, null, 2))
} finally {
  await provider.close()
  await app.cleanup()
}
