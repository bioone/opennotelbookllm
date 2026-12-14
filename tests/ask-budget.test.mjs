import test from 'node:test'
import assert from 'node:assert/strict'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'
import { outboundBytes } from './budget-fixture.mjs'
import './research/usage.mjs'

const url = '/api/search/ask'
const strategy = (...terms) => JSON.stringify({
  reasoning: 'Find the relevant measurements',
  searches: terms.map(term => ({ term, instructions: 'Read the recorded value.' })),
})
const answer = (text, refs) => JSON.stringify({ blocks: [{ text, citations: refs }] })
const prompt = body => JSON.parse(body.messages.at(-1).content)

async function fixture(t, { plan = 16_384, answerWindow = 16_384, synthesis = 16_384, reply } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const windows = { plan, answer: answerWindow, synthesis }
  const rejected = []
  const provider = await mockProvider({ reply: body => {
    const window = windows[body.model]
    const bytes = outboundBytes(body)
    if (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0 || bytes + body.max_tokens > window) {
      rejected.push({ model: body.model, bytes, max_tokens: body.max_tokens })
      throw new Error('strict test endpoint refused a request outside the model window')
    }
    if (reply) return reply(body)
    if (body.model === 'plan') return strategy('calibrated')
    const refs = body.model === 'answer'
      ? prompt(body).evidence.map(item => item.ref)
      : prompt(body).answers.flatMap(item => item.blocks.flatMap(block => block.citations))
    return answer('校准读数为 37 mV。', refs)
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connections = {}
  for (const [model, window] of Object.entries(windows)) {
    connections[model] = await request('POST', '/api/providers', {
      name: model, kind: 'openai', base_url: provider.base_url, chat_model: model,
      source_chat_context_tokens: window, is_default: model === 'plan',
    })
  }
  const book = await request('POST', '/api/notebooks', { name: '本机校准记录' })
  const note = (title, content) => request('POST', '/api/notes', { notebook_id: book.id, title, content })
  const search = () => request('POST', '/api/search', { query: 'calibrated', notebook_ids: [book.id], mode: 'text' })
  const ask = async (question = '校准读数是多少？') => {
    const accepted = await request('POST', url, {
      question, search_mode: 'text', notebook_ids: [book.id],
      strategy_provider_id: connections.plan.id, answer_provider_id: connections.answer.id,
      final_provider_id: connections.synthesis.id,
    })
    const finished = await waitForJob(request, accepted)
    assert(!['queued', 'running'].includes(finished.status), 'Ask job did not finish')
    return request('GET', `${url}/${finished.id}`)
  }
  return { note, search, ask, bodies: () => provider.calls.map(call => call.body), rejected }
}

test('Ask reserves output separately for 4K, 8K and 16K stage models', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { plan: 4096, answerWindow: 8192, synthesis: 16_384 })
  const note = await fx.note('测量', 'calibrated 37 mV')
  const done = await fx.ask()
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'answered')
  assert.equal(done.result.citations[0].id, note.id)
  assert.deepEqual(fx.bodies().map(body => [body.model, body.max_tokens]), [
    ['plan', 1024], ['answer', 2048], ['synthesis', 4096],
  ])
  assert.deepEqual(fx.rejected, [])
})

test('Ask rejects a planning prompt that only exceeds the budget after JSON escaping', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { plan: 4096 })
  const question = '\\\n"'.repeat(800)
  assert(Buffer.byteLength(question) < 2600)
  assert(Buffer.byteLength(JSON.stringify({ question })) > 3072)
  const done = await fx.ask(question)
  assert.equal(fx.bodies().length, 0, 'planning should never send the oversized prompt')
  assert.equal(done.status, 'failed')
  assert.equal(done.phase, 'planning')
  assert.match(done.error, /规划.*4096.*上下文窗口/)
  assert.equal(done.result, null)
})

const bigPassage = 'calibrated '.repeat(30) + '数据'.repeat(500)

test('Ask skips a higher-ranked oversized excerpt and only accepts sent references', { timeout: 15_000 }, async t => {
  let citeUnsent = false
  const fx = await fixture(t, {
    answerWindow: 2048,
    reply: body => {
      if (body.model === 'plan') return strategy('calibrated')
      if (body.model === 'answer') return answer('读数为 37 mV。', [citeUnsent ? 2 : 1])
      return answer('读数为 37 mV。', [1])
    },
  })
  const big = await fx.note('长记录', bigPassage)
  const small = await fx.note('短记录', 'calibrated 37 mV')
  assert.deepEqual((await fx.search()).results.map(item => item.id), [big.id, small.id])

  const done = await fx.ask()
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.citations[0].id, small.id)
  assert.deepEqual(prompt(fx.bodies()[1]).evidence, [{ excerpt: 'calibrated 37 mV', ref: 1, title: '短记录' }])
  assert.equal(fx.bodies()[1].max_tokens, 512)

  citeUnsent = true
  const refused = await fx.ask()
  assert.equal(refused.status, 'failed')
  assert.match(refused.error, /无效.*引文/)
  assert.equal(refused.result, null)
  assert.deepEqual(fx.bodies().map(body => body.model), ['plan', 'answer', 'synthesis', 'plan', 'answer'])
  assert.deepEqual(fx.rejected, [])
})

test('Ask reports answering budget exhaustion when no matched excerpt fits', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, { answerWindow: 2048 })
  await fx.note('长记录', bigPassage)
  const done = await fx.ask()
  assert.deepEqual(fx.bodies().map(body => body.model), ['plan'])
  assert.equal(done.status, 'failed')
  assert.equal(done.phase, 'answering')
  assert.match(done.error, /逐项回答.*证据.*2048.*上下文窗口/)
  assert.equal(done.result, null)
})

test('Ask refuses an over-budget synthesis without dropping findings or publishing a partial result', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, {
    synthesis: 4096,
    reply: body => {
      if (body.model === 'plan') return strategy('inlet', 'ridge')
      const data = prompt(body)
      const finding = data.term === 'inlet' ? '入口读数上升。' : '山脊读数下降。'
      return answer(finding.repeat(240), [data.evidence[0].ref])
    },
  })
  await fx.note('入口读数', 'inlet reading increased')
  await fx.note('山脊读数', 'ridge reading decreased')
  const done = await fx.ask()
  assert.deepEqual(fx.bodies().map(body => body.model), ['plan', 'answer', 'answer'])
  assert.equal(done.status, 'failed')
  assert.equal(done.phase, 'synthesis')
  assert.match(done.error, /汇总.*4096.*上下文窗口/)
  assert.equal(done.result, null)
  assert.equal(done.details, undefined)
})
