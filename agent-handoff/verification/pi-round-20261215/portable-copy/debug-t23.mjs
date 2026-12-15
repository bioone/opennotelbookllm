import { startCore, mockProvider } from '../../../../tests/fixtures.mjs'
import { publishedStudioJob } from '../../../../tests/studio-learning-jobs.mjs'
let lastBody
const provider = await mockProvider({ reply: body => {
  lastBody = body
  try {
    const evidence = JSON.parse(body.messages.at(-1).content).evidence
    const quote = '42 mM'
    const found = evidence.find(item => item.excerpt.includes(quote))
    console.log('system prefix:', String(body.messages[0]?.content).slice(0, 30), 'evidence', evidence.length, 'found', !!found)
    return JSON.stringify({ questions: [
      { kind: 'single_choice', prompt: '甲站的读数是多少？', hint: '查看甲站。', options: ['42 mM', '7 mM'],
        correct_option_indexes: [0], explanation: '甲站为 42 mM。', citations: [{ ref: found.ref, quote }] },
      { kind: 'single_choice', prompt: '乙站的读数是多少？', hint: '查看乙站。', options: ['42 mM', '7 mM'],
        correct_option_indexes: [1], explanation: '乙站为 7 mM。', citations: [{ ref: evidence.find(i => i.excerpt.includes('7 mM')).ref, quote: '7 mM' }] },
      { kind: 'single_choice', prompt: '哪一站没有记录？', hint: '查找丙站。', options: ['甲站', '丙站'],
        correct_option_indexes: [1], explanation: '丙站没有记录。', citations: [{ ref: evidence.find(i => i.excerpt.includes('丙站没有记录')).ref, quote: '丙站没有记录' }] },
    ] })
  } catch (error) { console.log('REPLY THREW', error); throw error }
} })
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', { name: 'T23 模型', kind: 'openai', base_url: provider.base_url, chat_model: 't23', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: '个人进度披露' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '甲站', kind: 'text', content: '甲站记录的风速为 42 mM。乙站记录的风速为 7 mM。丙站没有记录。' })
  try {
    const quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, { title: '读数小测', source_ids: [source.id], kinds: ['single_choice'], question_count: 3, provider_id: model.id }, 'quiz', 1)
    console.log('quiz created', quiz.id)
  } catch (error) {
    console.log('JOB FAILED', error.message)
    console.log('provider calls', provider.calls.length, provider.calls.map(c => c.path))
    console.log('last body user content:', JSON.stringify(provider.calls.at(-1)?.body?.messages?.at(-1)?.content).slice(0, 600))
  }
} finally { await app.cleanup(); await provider.close() }
