// Diagnostic: what evidence labels does a scheduled report prompt render?
import { startCore, mockProvider, waitForJob } from '../../../tests/fixtures.mjs'

const fact = '北岸标尺在清晨记录了 42 cm。'
const sourceText = '巡测日志。' + fact + '现场人员已复核。'
let captured = null
const provider = await mockProvider({ reply: async body => {
  captured = body.messages.at(-1).content
  return '## 预约报告的测量结论\n\n' + fact + ' [1]'
} })
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'diag', kind: 'openai', base_url: provider.base_url, chat_model: 'scheduled-report-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'diag' })
  await request('POST', '/api/sources', { notebook_id: book.id, title: '巡测', content: sourceText, kind: 'text' })
  const ack = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: 't', background: true, client_request_id: crypto.randomUUID(),
  })
  const job = await waitForJob(request, await request('GET', `/api/jobs/${ack.job_id}`))
  const matches = [...(captured ?? '').matchAll(/\[(\d+)\][^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/g)]
    .map(match => ({ label: match[1], hasFact: match[2].includes(fact), head: match[2].slice(0, 40) }))
  const evidence = (captured ?? '').split('本次证据：')[1] ?? ''
console.log(JSON.stringify({ status: job.status, error: job.error ?? null, evidenceBlocks: matches, evidenceSection: evidence.slice(0, 900) }, null, 2))
  if (!captured) console.log('NO PROMPT CAPTURED')
} finally {
  await provider.close()
  await app.cleanup()
}
