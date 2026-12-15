import { startCore, mockProvider, waitForJob } from '../../../../tests/fixtures.mjs'
import { randomUUID } from 'node:crypto'
const provider = await mockProvider({ reply: body => {
  const evidence = JSON.parse(body.messages.at(-1).content).evidence
  const c = (quote) => ({ ref: evidence.find(i => i.excerpt.includes(quote))?.ref, quote })
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt: '甲站的读数是多少？', hint: '查看甲站。', options: ['42 mM', '7 mM'], correct_option_indexes: [0], explanation: '甲站为 42 mM。', citations: [c('42 mM')] },
    { kind: 'single_choice', prompt: '乙站的读数是多少？', hint: '查看乙站。', options: ['42 mM', '7 mM'], correct_option_indexes: [1], explanation: '乙站为 7 mM。', citations: [c('7 mM')] },
    { kind: 'single_choice', prompt: '哪一站没有记录？', hint: '查找丙站。', options: ['甲站', '丙站'], correct_option_indexes: [1], explanation: '丙站没有记录。', citations: [c('丙站没有记录')] },
  ] })
} })
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', { name: 'T23 模型', kind: 'openai', base_url: provider.base_url, chat_model: 't23', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: '个人进度披露' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '甲站', kind: 'text', content: '甲站记录的风速为 42 mM。乙站记录的风速为 7 mM。丙站没有记录。' })
  const submitted = await request('POST', `/api/notebooks/${book.id}/quizzes`, { title: '读数小测', source_ids: [source.id], kinds: ['single_choice'], question_count: 3, provider_id: model.id, background: true, client_request_id: randomUUID() })
  const job = await waitForJob(request, await request('GET', `/api/jobs/${submitted.job_id}`))
  console.log(JSON.stringify(job, null, 2))
} finally { await app.cleanup(); await provider.close() }
