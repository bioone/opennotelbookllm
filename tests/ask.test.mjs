import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { startCore, mockProvider } from './fixtures.mjs'

const url = '/api/search/ask'
const strategy = (...searches) => JSON.stringify({ reasoning: 'Look for independent field observations', searches: searches.map(term => ({ term, instructions: `Find observations about ${term}` })) })
const answer = (text, ...citations) => JSON.stringify({ blocks: [{ text, citations }] })
const prompt = body => JSON.parse(body.messages.at(-1).content)
async function until(request, route, accept) {
  for (let i = 0; i < 250; i++) {
    const result = await request('GET', route)
    if (accept(result)) return result
    await delay(20)
  }
  assert.fail(`Timed out waiting for ${route}`)
}
const finished = (request, job) => until(request, `${url}/${job.id}`, receipt => !['queued', 'running'].includes(receipt.status))
const stageReached = arrived => Promise.race([arrived.promise, delay(6000, undefined, { ref: false }).then(() => assert.fail('fixture did not reach the expected stage'))])
async function setup(t, options) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ embedding: text => /heron|鹭/.test(text) ? [1, 0] : [0, 1], ...options })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const config = (chat_model, is_default = false) => request('POST', '/api/providers', {
    name: chat_model, kind: 'openai', base_url: provider.base_url, is_default, chat_model,
    ...(is_default ? { embedding_model: 'fixture-embedding', api_key: 'fixture-p10-only-in-memory' } : {}),
  })
  const plan = await config('fixture-plan', true)
  const individual = await config('fixture-individual')
  const synthesis = await config('fixture-synthesis')
  const models = { strategy_provider_id: plan.id, answer_provider_id: individual.id, final_provider_id: synthesis.id }
  const book = name => request('POST', '/api/notebooks', { name })
  const note = (book, title, content) => request('POST', '/api/notes', { notebook_id: book.id, title, content })
  const rebuild = async () => {
    const job = await request('POST', '/api/search/index', {})
    const done = await until(request, `/api/jobs/${job.id}`, receipt => !['queued','running'].includes(receipt.status))
    assert.equal(done.status, 'completed', done.error)
    provider.calls.length = 0
  }
  return { app, provider, request, book, note, rebuild, ask: fields => request('POST', url, { question: 'What was observed?', ...models, ...fields }) }
}

test('Ask runs scoped planned searches before synthesis and saves the grounded result to several notebooks', { timeout: 30_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: async body => {
    const input = prompt(body)
    if (body.model === 'fixture-plan') return strategy('heron', 'sparrow')
    if (body.model === 'fixture-individual') return answer(input.term === 'heron' ? 'Two birds at the inlet.' : 'One bird at the ridge.', input.evidence[0].ref)
    assert.deepEqual(input.answers.map(item => item.term), ['heron', 'sparrow'])
    arrived.resolve()
    await release.promise
    return answer('Two at the inlet; one at the ridge.', ...input.answers.flatMap(item => item.blocks.flatMap(block => block.citations)))
  } })
  const [a, b, outside] = await Promise.all(['Inlet', 'Ridge', 'Outside'].map(book))
  const first = await note(a, 'Inlet notebook entry', '鹭 at the inlet')
  const second = await request('POST', '/api/sources', { notebook_id: b.id, title: 'Ridge source', kind: 'text', content: 'On the ridge: a single bird.' })
  await note(outside, 'Outside record', '鹭 PRIVATE_OUTSIDE')
  await request('POST', '/api/sources', { title: 'Unlinked source', kind: 'text', content: '鹭 PRIVATE_UNLINKED' })
  await rebuild()
  const job = await ask({ notebook_ids: [a.id, b.id, a.id] })
  assert.equal(job.status, 'queued')
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('fixture did not reach synthesis'))])
    const live = await request('GET', url)
    assert.equal(live.phase, 'synthesis')
    assert.equal(live.result, null)
    assert.deepEqual(live.progress, { done: 2, total: 2 })
    assert.deepEqual(live.details.strategy.searches.map(item => item.term), ['heron', 'sparrow'])
    assert.equal(live.details.answers.length, 2)
    await assert.rejects(request('POST', `${url}/${job.id}/save`, { notebook_ids: [a.id] }), error => error.status === 409)
  } finally { release.resolve() }
  const done = await finished(request, job)
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'answered')
  assert.deepEqual(done.result.citations.map(item => item.id), [first.id, second.id])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan','fixture-embedding','fixture-individual','fixture-embedding','fixture-individual','fixture-synthesis'])
  assert.deepEqual(provider.calls.filter(call => call.path.endsWith('/embeddings')).map(call => call.body.input), [['heron'], ['sparrow']])
  assert(!JSON.stringify(provider.calls).includes('PRIVATE_'))
  const save = notebooks => request('POST', `${url}/${job.id}/save`, { notebook_ids: notebooks.map(x => x.id) })
  await assert.rejects(save([a, { id: 'unknown-notebook' }]), error => error.status === 404)
  const saved = await save([a, b])
  assert.deepEqual(saved.map(n => n.notebook_id).sort(), [a.id, b.id].sort())
  for (const item of saved) {
    const stored = await request('GET', `/api/notes/${item.id}`)
    assert.equal(stored.title, 'What was observed?')
    assert.match(stored.content, /Two at the inlet; one at the ridge\./)
    assert.match(stored.content, /Inlet notebook entry/)
    assert.match(stored.content, /Ridge source/)
  }
  assert.deepEqual((await save([a,b])).map(n => n.id), saved.map(n => n.id))
})

test('an Ask note with evidence snapshots survives native export and restore', { timeout: 15_000 }, async t => {
  const { request, book, note, rebuild, ask } = await setup(t, { reply: body => body.model === 'fixture-plan' ? strategy('heron') : answer('One bird was seen.', 1) })
  const a = await book('Survey log')
  await note(a, 'Initial evidence', 'A 鹭 was seen outside the blind')
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [a.id] }))
  assert.equal(done.status, 'completed', done.error)
  const [saved] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] })
  const backup = await request('GET', `/api/notebooks/${a.id}/export`)
  const restored = await request('POST', '/api/import', { bundle: backup })
  const copy = await request('GET', `/api/notebooks/${restored.id}/workspace`)
  assert.equal(copy.notes.find(n => n.title === saved.title)?.content, saved.content)
})

test('no supported claims skips synthesis even when the vector search has a match', { timeout: 15_000 }, async t => {
  const { provider, request, book, note, rebuild, ask } = await setup(t, { reply: body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    assert.equal(body.model, 'fixture-individual')
    assert.equal(prompt(body).evidence.length, 1)
    return '{"blocks":[]}'
  } })
  const a = await book('Incidental mentions')
  await note(a, 'Only a title match', '鹭, a name on a checklist; no observations.')
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [a.id] }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'no_evidence')
  assert.deepEqual(done.result.citations, [])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan','fixture-embedding','fixture-individual'])
  await assert.rejects(request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] }), error => error.status === 409)
})

test('Ask stops after a malformed or empty strategy and before a malformed scope leaves the core', { timeout: 15_000 }, async t => {
  let raw = '```json\n{}\n```'
  const { app, provider, request, ask } = await setup(t, { reply: () => raw })
  for (const notebook_ids of [null, ['unknown-book'], ['bad book']]) {
    await assert.rejects(ask({ notebook_ids }), error => [400,404].includes(error.status))
  }
  await assert.rejects(ask({ api_key: 'not-allowed' }), error => error.status === 400)
  assert.equal(provider.calls.length, 0)
  assert.equal(await request('GET', url), null)
  for (const value of ['```json\n{}\n```', strategy('  '), strategy('a','b','c','d','e','f')]) {
    raw = value
    const done = await finished(request, await ask({}))
    assert.equal(done.status, 'failed')
    assert.match(done.error, /规划.*无效 JSON 或没有可用搜索词/)
    assert.equal(done.result, null)
    assert.equal(done.details, undefined)
  }
  assert.deepEqual(provider.calls.map(call => call.body.model), Array(3).fill('fixture-plan'))
  for (const file of (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))) {
    assert(!(await readFile(path.join(app.dataDir, file))).includes(Buffer.from('fixture-p10-only-in-memory')))
  }
})

test('unknown references in individual and final answers cannot become citations or notes', { timeout: 15_000 }, async t => {
  let stage = 'fixture-individual'
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    if (body.model === stage) return answer('Unverified claim', 2)
    return answer('One bird was seen.', 1)
  } })
  const a = await book('Citation test')
  await note(a, 'First observation', '鹭 at inlet')
  await note(a, 'Other uncited observation', '鹭 at the ridge')
  await rebuild()
  for (const model of ['fixture-individual','fixture-synthesis']) {
    stage = model
    const before = provider.calls.length
    // For the individual stage choose a label absent from the retrieved evidence.
    if (model === 'fixture-individual') await request('DELETE', `/api/notes/${(await request('GET', `/api/notebooks/${a.id}/workspace`)).notes.find(n => n.title.startsWith('Other')).id}`)
    else { await note(a, 'Uncited second observation', '鹭 ridge'); await rebuild() }
    const done = await finished(request, await ask({ notebook_ids: [a.id] }))
    assert.equal(done.status, 'failed')
    assert.match(done.error, /无效的结构化回答或引文/)
    assert.equal(done.result, null)
    assert.equal(done.details, undefined)
    await assert.rejects(request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] }), error => error.status === 409)
    assert.equal(provider.calls.at(-1)?.body.model, model)
    assert(!provider.calls.slice(model === 'fixture-individual' ? before : 0).some(call => call.body.messages?.some(message => message.content.includes('Unverified claim'))))
  }
})

test('no matches in selected notebooks never sends an excluded source or asks for a language-model answer', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: body => {
    assert.equal(body.model, 'fixture-plan')
    return strategy('heron')
  } })
  const [inside, outside] = await Promise.all(['Selected', 'Another notebook'].map(book))
  await note(inside, 'Unrelated vector', 'A sparrow on the ridge')
  await note(outside, 'Outside vector', '鹭 PRIVATE_OUTSIDE_SAME_VECTOR')
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [inside.id] }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'no_evidence')
  assert.deepEqual(done.result.answers, [{ term: 'heron', blocks: [] }])
  assert.deepEqual(done.result.blocks, [])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan','fixture-embedding'])
  assert(!JSON.stringify(provider.calls).includes('PRIVATE_OUTSIDE'))
})

test('a scope with no index completes without embedding or text fallback', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: () => strategy('heron', 'sparrow') })
  const [inside, outside] = await Promise.all(['Unindexed', 'Indexed'].map(book))
  await note(outside, 'Outside vector', '鹭 outside the selection')
  await rebuild()
  await note(inside, 'A lexical hit is not indexed', 'Possible heron sighting')
  const done = await finished(request, await ask({ notebook_ids: [inside.id] }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'no_evidence')
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan'])
  assert.deepEqual(done.result.answers, ['heron', 'sparrow'].map(term => ({ term, blocks: [] })))
})

test('whole-library Ask preserves insight, note and PDF passage identities, including unlinked evidence', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: body => {
    const system = body.messages[0].content
    if (system.startsWith('Ask planning')) return strategy('heron')
    if (!system.startsWith('Ask ')) return '鹭 was confirmed from visual field marks.'
    const data = prompt(body)
    if (system.startsWith('Ask individual')) {
      assert.equal(data.evidence.length, 3)
      return answer('Three records corroborate the observation.', ...data.evidence.map(item => item.ref))
    }
    return answer('Confirmed on the bank.', ...data.answers[0].blocks[0].citations)
  } })
  const a = await book('Survey notebook')
  const n = await note(a, 'Field log', '鹭 landed on the lower bank')
  const source = await request('POST', '/api/sources', { notebook_id: a.id, title: 'Field PDF', kind: 'pdf', pages: [{ page: 1, text: 'Other animals' }, { page: 2, text: '鹭 visited the site' }] })
  const template = await request('POST', '/api/transformations', { name: 'Check report', prompt: 'Describe the observation.' })
  const link = `/api/notebooks/${a.id}/sources/${source.id}`
  const generated = await request('POST', `${link}/insights`, { transformation_id: template.id })
  assert.equal((await until(request, `/api/jobs/${generated.id}`, x => !['queued','running'].includes(x.status))).status, 'completed')
  const [insight] = await request('GET', `${link}/insights`)
  await request('DELETE', link)
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [] }))
  assert.equal(done.status, 'completed', done.error)
  const citations = Object.fromEntries(done.result.citations.map(item => [item.kind, item]))
  assert.deepEqual([citations.source.id, citations.source.page], [source.id, 2])
  assert.equal(citations.note.id, n.id)
  assert.deepEqual([citations.insight.id, citations.insight.source_id], [insight.id, source.id])
  for (const id of [source.id, n.id, insight.id]) assert(!JSON.stringify(provider.calls).includes(id))
})

test('an uncited excerpt changed during later retrieval prevents further evidence disclosure', { timeout: 15_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { request, provider, book, note, rebuild, ask } = await setup(t, {
    reply: body => body.model === 'fixture-plan' ? strategy('heron', 'sparrow') : answer('One valid finding.', prompt(body).evidence.find(item => item.title === 'Cited').ref),
    beforeEmbed: async body => { if (body.input[0] === 'sparrow') { arrived.resolve(); await release.promise } },
  })
  const a = await book('Edit during query')
  const uncited = await note(a, 'Uncited', '鹭 UNCITED_MATERIAL')
  await note(a, 'Cited', '鹭 supported observation')
  await note(a, 'Later evidence', 'A sparrow on the ridge')
  await rebuild()
  const job = await ask({ notebook_ids: [a.id] })
  try {
    await stageReached(arrived)
    assert(JSON.stringify(provider.calls).includes('UNCITED_MATERIAL'))
    await request('PATCH', `/api/notes/${uncited.id}`, { content: 'New record' })
    await request('PATCH', `/api/notes/${uncited.id}`, { content: uncited.content })
  } finally { release.resolve() }
  const done = await finished(request, job)
  assert.equal(done.status, 'failed')
  assert.match(done.error, /证据.*已变化/)
  assert.equal(done.result, null)
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan', 'fixture-embedding', 'fixture-individual', 'fixture-embedding'])
  assert(!JSON.stringify(provider.calls).includes('Later evidence'))
})

test('relinking a cited source during synthesis rejects publication of the late reply', { timeout: 15_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { provider, request, book, rebuild, ask } = await setup(t, { reply: async body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    if (body.model === 'fixture-synthesis') { arrived.resolve(); await release.promise }
    return answer('A bird was recorded.', 1)
  } })
  const a = await book('Original link')
  const source = await request('POST', '/api/sources', { notebook_id:a.id, kind:'text', title:'Field document', content:'鹭 at the inlet' })
  await rebuild()
  const job = await ask({ notebook_ids: [a.id] })
  try {
    await stageReached(arrived)
    await assert.rejects(ask({ notebook_ids: [a.id] }), error => error.status === 409)
    const link = `/api/notebooks/${a.id}/sources/${source.id}`
    await request('DELETE', link)
    await request('POST', link, {})
  } finally { release.resolve() }
  const done = await finished(request, job)
  assert.equal(done.status, 'failed')
  assert.match(done.error, /证据.*已变化/)
  assert.equal(done.result, null)
  assert.equal(provider.calls.filter(call => call.body.model === 'fixture-synthesis').length, 1)
})

test('reopening after core termination does not replay a paid Ask or persist partial answers', { timeout: 15_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { app, request, provider, book, note, rebuild, ask } = await setup(t, { reply: async body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    if (body.model === 'fixture-synthesis') { arrived.resolve(); await release.promise }
    return answer('LIVE_ANSWER_NOT_PUBLISHED', 1)
  } })
  const a = await book('Interruption')
  await note(a, 'Evidence', '鹭 at dawn')
  await rebuild()
  const job = await ask({ notebook_ids: [a.id] })
  try {
    await stageReached(arrived)
    assert(JSON.stringify(await request('GET', url)).includes('LIVE_ANSWER_NOT_PUBLISHED'))
    const child = app.core.child
    const killed = once(child, 'exit')
    assert(child.kill('SIGKILL'))
    await killed
  } finally { release.resolve() }
  const reopened = await startCore(app.dataDir)
  try {
    const latest = await reopened.core.request('GET', url)
    assert.deepEqual([latest.id, latest.status, latest.phase, latest.result, latest.details], [job.id, 'failed', 'synthesis', null, undefined])
    assert.match(latest.error, /未自动重试/)
    assert.equal(provider.calls.length, 4)
    for (const name of (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))) {
      assert(!(await readFile(path.join(app.dataDir, name))).includes(Buffer.from('LIVE_ANSWER_NOT_PUBLISHED')))
    }
  } finally { await reopened.cleanup() }
})

test('Ask text search_mode completes grounded research without an embedding model or vector index', { timeout: 15_000 }, async t => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    const system = body.messages[0].content
    if (system.startsWith('Ask planning')) return strategy('白鹭')
    const data = prompt(body)
    if (system.startsWith('Ask individual')) return answer('观测点记录了白鹭栖息。', ...data.evidence.map(item => item.ref))
    return answer('多处记录证实白鹭栖息。', ...data.answers[0].blocks[0].citations)
  } })
  t.after(async () => { await provider.close(); await app.cleanup() })
  const request = (method, p, body) => app.core.request(method, p, body)
  await request('POST', '/api/providers', {
    name: 'Chat-only provider',
    kind: 'openai',
    base_url: provider.base_url,
    chat_model: 'fixture-chat-only',
    embedding_model: '',
    is_default: true,
    api_key: 'chat-only-key',
  })
  const book = await request('POST', '/api/notebooks', { name: '无向量笔记本' })
  await request('POST', '/api/notes', { notebook_id: book.id, title: '湿地记录', content: '清晨湿地浅滩出现三只白鹭栖息。' })
  const job = await request('POST', url, { question: '湿地有哪些鸟类？', notebook_ids: [book.id], search_mode: 'text' })
  const done = await finished(request, job)
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'answered')
  assert.equal(done.result.citations.length, 1)
  assert(!provider.calls.some(call => call.path.endsWith('/embeddings')))
})
