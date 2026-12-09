import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import os from 'node:os'
import { startCore } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'

// T02-B. T02-A proved the audio boundary with a local counting server that the
// policy has to call a remote destination. Chat, embedding and speech synthesis
// leave the machine for exactly the same reason, so each of the three channels
// gets the same pairs of assertions: zero requests under the default
// local-only policy, exactly one after an explicit allow, and a loopback
// destination that needs no allow at all.

async function finished(request, receipt) {
  for (let tries = 0; tries < 200; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`job did not finish: ${receipt.id}`)
}

// The core refuses to read the response of a job error's `code`, so a typed
// error is only observable on the endpoints that answer with the error itself.
async function raw(app, method, route, body) {
  const response = await fetch(`http://127.0.0.1:${app.core.port}${route}`, {
    method,
    headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, payload: await response.json() }
}

// A counting server stands in for a remote model service: it runs on this host
// but is reached through the machine's non-loopback address, so a policy that
// only trusts loopback must classify it as remote. Every channel the core can
// use is served, so a request that is sent is a request that is counted.
function nonLoopbackAddress() {
  const addresses = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address)
    }
  }
  return addresses[0]
}

const SCRIPT_SYSTEM = '你是播客台词编辑'
const ANSWER = '资料中的实验结果需要用 BLI 或 SPR 验证，不能仅凭结构预测判定结合。[1]'
const AUDIO = wav(24_000, 24_000, 330)

async function countingService() {
  const hits = { chat: 0, embeddings: 0, speech: 0, other: 0 }
  const requests = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw_body = ''
    for await (const chunk of req) raw_body += chunk
    let body = {}
    try { body = JSON.parse(raw_body) } catch { /* only JSON channels are exercised */ }
    const channel = req.url.endsWith('/chat/completions') ? 'chat'
      : req.url.endsWith('/embeddings') ? 'embeddings'
        : req.url.endsWith('/audio/speech') ? 'speech' : 'other'
    hits[channel] += 1
    requests.push({ channel, path: req.url, body })
    if (channel === 'speech') {
      res.setHeader('content-type', 'audio/wav')
      res.end(AUDIO)
      return
    }
    res.setHeader('content-type', 'application/json')
    if (channel === 'embeddings') {
      const input = Array.isArray(body.input) ? body.input : []
      res.end(JSON.stringify({ data: input.map((_text, index) => ({ index, embedding: [0.5, 0.25, 0.4] })) }))
      return
    }
    const system = String(body.messages?.[0]?.content ?? '')
    const content = system.startsWith(SCRIPT_SYSTEM)
      ? JSON.stringify({ lines: [{ speaker_id: 'speaker-host', text: '今天只核对简报里的测定。', evidence_excerpt: '亲和力需要实验测定' }] })
      : ANSWER
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 100, completion_tokens: 30 } }))
  })
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  return {
    hits,
    requests,
    base_url: address => `http://${address}:${server.address().port}/v1`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

async function connect(request, service, address, name) {
  await request('POST', '/api/providers', {
    name, kind: 'openai', base_url: service.base_url(address), chat_model: 'fixture-chat',
    embedding_model: 'fixture-embed', is_default: true,
  })
}

async function setup() {
  const address = nonLoopbackAddress()
  assert.ok(address, 'this machine needs a non-loopback address to simulate a remote destination')
  const service = await countingService()
  const app = await startCore()
  return { address, service, app }
}

function teardown(t, service, app) {
  t.after(async () => { await app.cleanup(); await service.close() })
}

test('T02-B: local-only policy sends no chat request to a remote destination, and an explicit allow sends exactly one', { timeout: 30000 }, async t => {
  const { address, service, app } = await setup()
  teardown(t, service, app)
  const request = app.core.request.bind(app.core)
  await connect(request, service, address, 'Remote chat')
  const book = await request('POST', '/api/notebooks', { name: '对话外发' })
  await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '简报', content: '亲和力需要实验测定。',
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id })
  // Explicit context mode keeps the only provider call on this test's channel.
  const ask = () => raw(app, 'POST', '/api/chat', { session_id: session.id, message: '亲和力怎么核对？', mode: 'context' })

  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const refused = await ask()
  assert.equal(refused.status, 400)
  assert.equal(refused.payload.code, 'egress_blocked', 'the refusal must be a typed error, not a string')
  assert.match(refused.payload.error, /仅本机/)
  assert.equal(service.hits.chat, 0, 'a local-only policy must send no chat request to a remote destination')
  assert.equal(service.hits.other, 0)
  assert.deepEqual((await request('GET', `/api/sessions/${session.id}`)).messages, [])

  assert.deepEqual(await request('PATCH', '/api/egress-policy', { audio_egress_policy: 'allow_remote' }), {
    audio_egress_policy: 'allow_remote',
  })
  const allowed = await ask()
  assert.equal(allowed.status, 200, JSON.stringify(allowed.payload))
  assert.equal(service.hits.chat, 1, 'an explicit allow must send exactly one chat request')
  // One committed turn is the question plus its answer, and nothing else.
  const saved = await request('GET', `/api/sessions/${session.id}`)
  assert.equal(saved.messages.length, 2)
  assert.equal(saved.messages.at(-1).role, 'assistant')
  assert.equal(saved.messages.at(-1).content, ANSWER)

  // The policy value itself is shared, so an unknown value is refused here too.
  await assert.rejects(request('PATCH', '/api/egress-policy', { audio_egress_policy: 'anything' }), /local_only 或 allow_remote/)
})

test('T02-B: local-only policy sends no embedding request to a remote destination, and an explicit allow sends exactly one', { timeout: 30000 }, async t => {
  const { address, service, app } = await setup()
  teardown(t, service, app)
  const request = app.core.request.bind(app.core)
  await connect(request, service, address, 'Remote embeddings')
  const submit = async title => {
    const [receipt] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'text', title, content: '亲和力需要实验测定。' }], embed: true,
    })
    return finished(request, receipt)
  }

  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const refused = await submit('Indexed while local only')
  assert.equal(refused.status, 'failed')
  assert.match(refused.error, /仅本机/)
  assert.equal(service.hits.embeddings, 0, 'a local-only policy must send no embedding request to a remote destination')
  assert.equal(service.hits.other, 0)
  assert.deepEqual((await request('GET', '/api/sources')).items, [])

  assert.deepEqual(await request('PATCH', '/api/egress-policy', { audio_egress_policy: 'allow_remote' }), {
    audio_egress_policy: 'allow_remote',
  })
  const allowed = await submit('Indexed after the allow')
  assert.equal(allowed.status, 'completed', allowed.error)
  assert.equal(service.hits.embeddings, 1, 'an explicit allow must send exactly one embedding request')
  assert.equal(service.hits.chat, 0)
  assert.deepEqual((await request('GET', '/api/sources')).items.map(item => item.title), ['Indexed after the allow'])
})

test('T02-B: local-only policy sends no speech request to a remote destination, and an explicit allow sends exactly one', { timeout: 30000 }, async t => {
  const { address, service, app } = await setup()
  teardown(t, service, app)
  const request = app.core.request.bind(app.core)
  await connect(request, service, address, 'Remote speech')
  const allow = value => request('PATCH', '/api/egress-policy', { audio_egress_policy: value })

  // The outline and the script are chat calls, so the episode is prepared while
  // remote egress is explicitly allowed and the speech boundary is measured on
  // its own afterwards.
  await allow('allow_remote')
  const book = await request('POST', '/api/notebooks', { name: '播客外发' })
  const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
    title: '外发核对', briefing: '简报只写了亲和力需要实验测定。', speaker_ids: ['speaker-host'],
  })
  const voice = () => request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {})
  const script = await finished(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
  assert.equal(script.status, 'completed', script.error)
  const [reviewed] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
  assert.equal(reviewed.status, 'needs_review')
  assert.equal(reviewed.lines.length, 1)
  assert.equal(service.hits.speech, 0, 'an unreviewed script must reach no speech endpoint')

  const audioDirectory = path.join(app.dataDir, 'assets', 'podcasts')
  await allow('local_only')
  const refused = await finished(request, await voice())
  assert.equal(refused.status, 'failed')
  assert.match(refused.error, /仅本机/)
  assert.equal(service.hits.speech, 0, 'a local-only policy must send no speech request to a remote destination')
  assert.equal(service.hits.other, 0)
  const files = await readdir(audioDirectory).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  assert.deepEqual(files, [])

  await allow('allow_remote')
  const voiced = await finished(request, await voice())
  assert.equal(voiced.status, 'completed', voiced.error)
  assert.equal(service.hits.speech, 1, 'an explicit allow must send exactly one speech request')
  const [published] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
  assert.equal(published.status, 'voiced')
  assert.equal(published.audio_format, 'wav')
  assert.deepEqual(await readFile(path.join(audioDirectory, `${published.timeline_id}.wav`)), AUDIO)
})

test('T02-B: a loopback destination carries chat, embedding and speech without an explicit allow', { timeout: 30000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const hits = { chat: 0, embeddings: 0, speech: 0 }
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw_body = ''
    for await (const chunk of req) raw_body += chunk
    let body = {}
    try { body = JSON.parse(raw_body) } catch { /* only JSON channels are exercised */ }
    if (req.url.endsWith('/audio/speech')) {
      hits.speech += 1
      res.setHeader('content-type', 'audio/wav')
      res.end(AUDIO)
      return
    }
    res.setHeader('content-type', 'application/json')
    if (req.url.endsWith('/embeddings')) {
      hits.embeddings += 1
      const input = Array.isArray(body.input) ? body.input : []
      res.end(JSON.stringify({ data: input.map((_text, index) => ({ index, embedding: [0.5, 0.25, 0.4] })) }))
      return
    }
    hits.chat += 1
    const system = String(body.messages?.[0]?.content ?? '')
    const content = system.startsWith(SCRIPT_SYSTEM)
      ? JSON.stringify({ lines: [{ speaker_id: 'speaker-host', text: '今天只核对简报里的测定。', evidence_excerpt: '亲和力需要实验测定' }] })
      : ANSWER
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 100, completion_tokens: 30 } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  await request('POST', '/api/providers', {
    name: 'Local service', kind: 'openai', base_url: `http://127.0.0.1:${server.address().port}/v1`,
    chat_model: 'fixture-chat', embedding_model: 'fixture-embed', is_default: true,
  })
  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })

  const book = await request('POST', '/api/notebooks', { name: '本机三通道' })
  await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '简报', content: '亲和力需要实验测定。',
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id })
  const answer = await raw(app, 'POST', '/api/chat', { session_id: session.id, message: '亲和力怎么核对？', mode: 'context' })
  assert.equal(answer.status, 200, JSON.stringify(answer.payload))
  assert.equal(hits.chat, 1)

  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'text', title: '本机索引', content: '亲和力需要实验测定。' }], embed: true,
  })
  assert.equal((await finished(request, receipt)).status, 'completed')
  assert.equal(hits.embeddings, 1)

  const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
    title: '本机播客', briefing: '简报只写了亲和力需要实验测定。', speaker_ids: ['speaker-host'],
  })
  const script = await finished(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
  assert.equal(script.status, 'completed', script.error)
  const voiced = await finished(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
  assert.equal(voiced.status, 'completed', voiced.error)
  assert.equal(hits.speech, 1, 'a loopback destination is local and needs no explicit allow')
})
