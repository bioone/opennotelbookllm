// Scenario-level baseline: does a report request carry both papers AND the
// reader's own annotation? Does the response expose any plan/coverage?
// Observation only; saves the provider request body for evidence.
import { writeFile } from 'node:fs/promises'
import { startCore, mockProvider, waitForJob } from '../../../tests/fixtures.mjs'
import { seedScenario, QUESTION, MARKERS } from '../../../tests/scenario-fixtures.mjs'

const provider = await mockProvider({
  reply: async () => JSON.stringify({
    blocks: [{ text: '两篇文章都讨论了采样频率，结论存在差异；需要进一步分析。', citations: [1] }],
    gaps: [],
  }),
})
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'scenario mock', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const { base } = await seedScenario(request)
  const ack = await request('POST', `${base}/research-reports`, {
    question: QUESTION, budget: 1, background: true,
    recording: { id: 'scenario-record', queries: [{ q: '采样频率', hits: [] }] },
  })
  const job = await waitForJob(request, await request('GET', `/api/jobs/${ack.job_id}`))
  const report = job.status === 'completed' ? await request('GET', `/api/research-reports/${ack.report_id}`) : null
  const chats = provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  const body = JSON.stringify(chats[0]?.body ?? {})
  const result = {
    job_status: job.status,
    provider_calls: chats.length,
    request_carries: {
      paper_a: body.includes(MARKERS.paperA),
      paper_b: body.includes(MARKERS.paperB),
      annotation: body.includes(MARKERS.annotation),
    },
    first_prompt_excerpt: String(chats[0]?.body?.messages?.at(-1)?.content ?? '').slice(0, 400),
    response_has_plan: report ? Object.hasOwn(report, 'plan') : null,
    response_has_coverage: report ? Object.hasOwn(report, 'coverage') : null,
    report_status: report?.status ?? null,
  }
  await writeFile('agent-handoff/verification/r4-scenario-20261215/RED-baseline.json', `${JSON.stringify(result, null, 2)}\n`)
  console.log(JSON.stringify(result, null, 2))
} finally {
  await provider.close()
  await app.cleanup()
}
