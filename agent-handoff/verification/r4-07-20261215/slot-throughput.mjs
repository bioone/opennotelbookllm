// R4-T07 performance record: slot throughput, fairness and wait spread for
// 1 / 2 / 4 concurrency slots. Measurement only; runs after all other heavy
// work stopped. Mock provider answers one chat call per report (~150 ms).
import { randomUUID } from 'node:crypto'
import { startCore, mockProvider, waitForJob } from '../../../tests/fixtures.mjs'

const JOBS = 6
const CALL_MS = 150

async function provider() {
  return mockProvider({
    reply: async () => {
      await new Promise(resolve => setTimeout(resolve, CALL_MS))
      return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [] })
    },
  })
}

async function measure(slots) {
  process.env.ON_JOB_CONCURRENCY = String(slots)
  const mock = await provider()
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', {
      name: `slots-${slots}`, kind: 'openai', base_url: mock.base_url, chat_model: 'fixture', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: `slots-${slots}` })
    const base = `/api/notebooks/${book.id}`
    await request('POST', '/api/sources', { notebook_id: book.id, title: 'A', kind: 'text', content: '20 °C 干燥条件下中位响应时间 80 ms。' })
    const started = performance.now()
    const admitted = await Promise.all(Array.from({ length: JOBS }, () => request('POST', `${base}/research-reports`, {
      question: '干燥条件下中位响应时间是多少？', budget: 1, background: true, client_request_id: randomUUID(),
    })))
    const completedAt = []
    await Promise.all(admitted.map(async job => {
      await waitForJob(request, await request('GET', `/api/jobs/${job.job_id}`))
      completedAt.push(performance.now() - started)
    }))
    const wall = performance.now() - started
    completedAt.sort((a, b) => a - b)
    const pick = q => completedAt[Math.min(completedAt.length - 1, Math.floor(completedAt.length * q))]
    return {
      slots,
      jobs: JOBS,
      mock_calls: mock.calls.filter(call => call.path.endsWith('/chat/completions')).length,
      wall_ms: Math.round(wall),
      ideal_serial_ms: JOBS * CALL_MS,
      first_completion_ms: Math.round(completedAt[0]),
      median_completion_ms: Math.round(pick(0.5)),
      p95_completion_ms: Math.round(pick(0.95)),
      spread_ms: Math.round(completedAt.at(-1) - completedAt[0]),
    }
  } finally {
    await mock.close()
    await app.cleanup()
  }
}

const results = []
for (const slots of [1, 2, 4]) results.push(await measure(slots))
console.log(JSON.stringify({ mode: 'queue_only_measurement', notes: 'excludes provider variance; no other heavy work running', results }, null, 2))
