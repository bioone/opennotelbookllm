// Diagnostic for R4-T07 outputBound: which research-report chat call sends no
// output limit? Run with ON_CORE_BIN=<pre-fix binary>.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
const root = resolve(process.env.ON_PROJECT_ROOT || '.')
const { startCore, mockProvider, waitForJob } = await import(pathToFileURL(resolve(root, 'tests/fixtures.mjs')))
const sample = '本实验测得延迟 42 ms。只测了一台设备，不能外推。'
const badReport = '## 结论\n本实验测得延迟 98765 ms。[1] 所有设备均满足此标准。\n\n来源：\n测试台 A\n\n## 局限\n只测了一台设备，不能外推。[1]'
const app = await startCore()
const provider = await mockProvider({ reply: async () => badReport })
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'R4 mock', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true, api_key: 'test-only' })
  const book = await request('POST', '/api/notebooks', { name: '验证笔记本' })
  const base = '/api/notebooks/' + book.id
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '设备 A', content: sample })
  const ack = await request('POST', base + '/artifacts', { background: true, client_request_id: randomUUID(), source_ids: [source.id], kind: 'report' })
  const job = await waitForJob(request, await request('GET', '/api/jobs/' + ack.job_id))
  const usage = await request('GET', '/api/jobs/' + ack.job_id + '/usage')
  const calls = provider.calls.filter(c => c.path.endsWith('/chat/completions'))
  console.log(JSON.stringify({
    job: job.status,
    calls: calls.map((c, i) => ({
      i,
      max_tokens: c.body.max_tokens ?? null,
      max_completion_tokens: c.body.max_completion_tokens ?? null,
      system: String(c.body.messages[0].content).slice(0, 24),
      last: String(c.body.messages.at(-1).content).slice(0, 60),
    })),
    ledger: usage.requests.map(r => [r.capability, r.output_limit]),
  }, null, 2))
} finally {
  await provider.close()
  await app.cleanup()
}
