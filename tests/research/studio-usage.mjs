import assert from 'node:assert/strict'
import test from 'node:test'
import { mockProvider, startCore, waitForJob } from '../fixtures.mjs'

const quotes = ['记录显示样本干燥。', '复查时样本仍干燥。']
const lines = [
  { speaker_id: 'speaker-host', text: '你观察到了什么？', evidence_excerpt: quotes[0] },
  { speaker_id: 'speaker-researcher', text: '复查时的样本仍然干燥。', evidence_excerpt: quotes[1] },
]

async function studio(t, speechAudio) {
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  t.after(app.cleanup)
  const provider = await mockProvider({ speechAudio, reply(body) {
    const system = body.messages[0].content
    if (system.startsWith('你是播客台词编辑')) return JSON.stringify({ lines })
    if (system.startsWith('你是研究报告助手')) return JSON.stringify({ blocks: [{ text: quotes[0], citations: [1] }], gaps: [] })
    return '## 复查\n\n' + quotes[0] + ' [1]'
  } })
  t.after(provider.close)
  const book = await request('POST', '/api/notebooks', { name: '工作室请求统计' })
  const path = '/api/notebooks/' + book.id
  await request('POST', '/api/providers', {
    name: 'Studio', kind: 'openai', base_url: provider.base_url, chat_model: 'studio-fixture',
    api_key: 'hidden-secret', is_default: true,
  })
  await request('POST', '/api/sources', { notebook_id: book.id, title: '现场', content: quotes.join('') })
  return {
    request, path, provider,
    total: () => request('GET', path + '/usage'),
    limit: request_limit => request('PATCH', path + '/usage', { request_limit }),
    usage: job => request('GET', '/api/jobs/' + job.id + '/usage'),
    report: () => request('POST', path + '/research-reports', { question: '样本如何？', budget: 1 }),
    artifact: () => request('POST', path + '/artifacts', { kind: 'report', title: '复查' }),
  }
}

test('T29 Studio and research share the notebook cap before any request is sent', async t => {
  const fx = await studio(t)
  await fx.limit(1)
  await fx.report()
  await assert.rejects(fx.artifact(), error => error.code === 'usage_budget_exhausted')
  assert.equal(fx.provider.calls.length, 1)
  await fx.limit(2)
  const artifact = await fx.artifact()
  const job = (await fx.request('GET', fx.path + '/workspace')).jobs.find(row => row.result?.artifact_id === artifact.artifact.id)
  const ledger = await fx.usage(job)
  assert.deepEqual([ledger.request_count, ledger.chat_requests, ledger.input_tokens, ledger.output_tokens], [1, 1, 100, 30])
  assert.equal(ledger.requests[0].usage_source, 'provider')
  assert.equal((await fx.total()).request_count, 2)
  await assert.rejects(fx.report(), error => error.code === 'usage_budget_exhausted')
  assert.equal(fx.provider.calls.length, 2)
})

async function scriptedEpisode(fx) {
  const episode = await fx.request('POST', fx.path + '/podcasts', {
    title: '复查', briefing: quotes.join(''), speaker_ids: lines.map(row => row.speaker_id),
  })
  assert.equal((await fx.total()).chat_requests, 1, 'the initial outline must be metered')
  const run = async stage => waitForJob(fx.request, await fx.request('POST', `${fx.path}/podcasts/${episode.id}/${stage}`, {}))
  const script = await run('speak')
  assert.equal(script.status, 'completed', script.error)
  const scriptUsage = await fx.usage(script)
  assert.equal(scriptUsage.chat_requests, 1)
  assert.equal((await fx.total()).request_count, 2)
  return () => run('voice')
}

test('T29 Studio podcast script and speech have distinct receipts per line and no invented token price', async t => {
  const fx = await studio(t)
  const speak = await scriptedEpisode(fx)
  const voice = await speak()
  assert.equal(voice.status, 'completed', voice.error)
  const ledger = await fx.usage(voice)
  assert.equal(ledger.request_count, 2)
  assert.equal(ledger.speech_requests, 2)
  assert.equal(new Set(ledger.requests.map(row => row.step_key)).size, 2)
  assert.deepEqual(ledger.requests.map(row => row.input_characters), lines.map(line => Array.from(line.text).length))
  assert.equal(ledger.input_tokens, null)
  assert.equal(ledger.output_tokens, null)
  assert.equal(ledger.cost, null)
  assert.equal((await fx.total()).request_count, 4)
  assert.doesNotMatch(JSON.stringify(ledger), /hidden-secret|复查|观察|127\.0\.0\.1/)
})

test('T29 Studio rejects an unaffordable speech batch before charging the first line', async t => {
  const fx = await studio(t)
  const speak = await scriptedEpisode(fx)
  await fx.limit(3)
  const job = await speak()
  assert.equal(job.status, 'failed')
  assert.equal(fx.provider.calls.filter(row => row.path.endsWith('/audio/speech')).length, 0)
  assert.equal((await fx.usage(job)).speech_requests, 0)
  assert.equal((await fx.total()).request_count, 2)
  assert.equal((await fx.total()).reserved_requests, 0)
  const [episode] = await fx.request('GET', fx.path + '/podcasts')
  assert.equal(episode.has_audio, false)
  assert.equal(episode.timeline_id, null)
})

test('T29 Studio a running speech batch owns its remaining slots and releases only unsent lines on failure',
  { timeout: 25_000 }, async t => {
    const arrived = Promise.withResolvers()
    const release = Promise.withResolvers()
    const fx = await studio(t, () => {
      arrived.resolve()
      return release.promise
    })
    const speak = await scriptedEpisode(fx)
    await fx.limit(4)
    const work = speak()
    try {
      await Promise.race([arrived.promise, work.then(job => assert.fail(JSON.stringify(job)))])
      const during = await fx.total()
      assert.deepEqual([during.request_count, during.reserved_requests], [3, 1])
      await assert.rejects(fx.artifact(), error => error.code === 'usage_budget_exhausted')
      assert.equal(fx.provider.calls.length, 3)
    } finally {
      release.resolve(Buffer.from('bad'))
    }
    assert.equal((await work).status, 'failed')
    const after = await fx.total()
    assert.deepEqual([after.request_count, after.reserved_requests, after.speech_requests], [3, 0, 1])
    await fx.artifact()
    assert.equal((await fx.total()).request_count, 4)
  })
