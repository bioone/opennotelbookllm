// Scratch evidence probe (not part of the suite): reproduce the cancel case
// once and print the ledger shape the implementation actually produced.
import { randomUUID } from 'node:crypto'
import { mockProvider, startCore } from '../../../../tests/fixtures.mjs'

const chapter = '章节资料中有唯一标记 CHAPTER-1258。'.repeat(8)
const cardRange = { start_char: 0, end_char: Array.from(chapter).length }
const cards = ['第一问', '第二问', '第三问'].map(prompt => ({ prompt, answer: '唯一标记', citation: 'CHAPTER-1258' }))
const reply = body => {
  if (String(body.messages[0].content).includes('学习卡编辑')) return JSON.stringify({ cards })
  throw new Error('unexpected prompt')
}

const entered = Promise.withResolvers()
const release = Promise.withResolvers()
let hold = true
const app = await startCore()
try {
  const provider = await mockProvider({ reply: async body => {
    if (hold) { hold = false; entered.resolve(); await release.promise }
    return reply(body)
  } })
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'probe', kind: 'openai', base_url: provider.base_url, chat_model: 'probe', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'probe book' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '章节', kind: 'text', content: chapter,
  })
  const submitted = await request('POST', `/api/notebooks/${book.id}/learning-decks`, {
    title: 'probe deck', background: true, client_request_id: randomUUID(),
    generate: { source_id: source.id, ...cardRange },
  })
  await entered.promise
  await request('POST', `/api/jobs/${submitted.job_id}/cancel`, {})
  release.resolve()
  await new Promise(resolve => setTimeout(resolve, 500))
  const ledger = await request('GET', `/api/jobs/${submitted.job_id}/usage`)
  const usage = await request('GET', `/api/notebooks/${book.id}/usage`)
  console.log(JSON.stringify({
    job_status: (await request('GET', `/api/jobs/${submitted.job_id}`)).status,
    ledger_request_count: ledger.request_count,
    dispatch_status: ledger.requests[0].status,
    dispatch_tokens: [ledger.requests[0].input_tokens, ledger.requests[0].output_tokens],
    dispatch_usage_source: ledger.requests[0].usage_source,
    notebook_request_count: usage.request_count,
    notebook_reserved_requests: usage.reserved_requests,
    provider_calls: provider.calls.length,
    decks: (await request('GET', `/api/notebooks/${book.id}/workspace`)).decks.length,
  }, null, 2))
  await provider.close()
} finally {
  release.resolve()
  await app.cleanup()
}
