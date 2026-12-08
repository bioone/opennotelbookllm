import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import os from 'node:os'
import { startCore } from './fixtures.mjs'

// T02-D. The egress policy is about the user's own material. Two kinds of
// request are not: listing a service's models or testing that connection — they
// carry the address the user just typed and the credential they pasted next to
// it — and opening a page the user named, which carries that address and no
// credential at all. Those classes are typed and asserted rather than gated, and
// this file is the end-to-end half of that assertion: a counting server on the
// machine's non-loopback address is a destination the policy calls remote, and
// everything that reaches it is measured.

async function raw(app, method, route, body) {
  const response = await fetch(`http://127.0.0.1:${app.core.port}${route}`, {
    method,
    headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, payload: await response.json() }
}

function nonLoopbackAddress() {
  const addresses = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address)
    }
  }
  return addresses[0]
}

const KEY = 'egress-directed-fixture-key-0123456789'

// A counting server records the whole request — method, path, headers and body —
// so "only the address and the credential leave" is a measurement and not a
// claim. Its `/page` route counts a fetch that must never happen.
async function countingService() {
  const seen = []
  let pages = 0
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/page') {
      pages += 1
      res.setHeader('content-type', 'text/html')
      res.end('<html><body><p>正文。</p></body></html>')
      return
    }
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body })
    res.setHeader('content-type', 'application/json')
    if (req.url.endsWith('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'fixture-chat' }, { id: 'fixture-embed' }] }))
      return
    }
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'remote answer' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }))
  })
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  return {
    seen,
    get pages() { return pages },
    base_url: address => `http://${address}:${server.address().port}/v1`,
    local_url: () => `http://127.0.0.1:${server.address().port}/page`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

test('T02-D: discovery and the connection test reach a remote destination under local-only, carrying the address and the credential and nothing else', { timeout: 30000 }, async t => {
  const address = nonLoopbackAddress()
  assert.ok(address, 'this machine needs a non-loopback address to simulate a remote destination')
  const service = await countingService()
  const app = await startCore()
  t.after(async () => { await app.cleanup(); await service.close() })
  const request = app.core.request.bind(app.core)
  const base_url = service.base_url(address)

  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const models = await raw(app, 'POST', '/api/providers/models', { kind: 'openai', base_url, api_key: KEY })
  assert.equal(models.status, 200, JSON.stringify(models.payload))
  assert.deepEqual(models.payload.chat_models, ['fixture-chat'])
  const connection = await raw(app, 'POST', '/api/providers/test', {
    kind: 'openai', base_url, chat_model: 'fixture-chat', api_key: KEY,
  })
  assert.equal(connection.status, 200, JSON.stringify(connection.payload))
  assert.equal(connection.payload.ok, true)
  assert.equal(connection.payload.model_count, 2)

  // Two requests, both of them the model list: the method and path the user's
  // address implies, the credential, and no body to carry anything else.
  assert.equal(service.seen.length, 2, JSON.stringify(service.seen))
  for (const item of service.seen) {
    assert.equal(item.method, 'GET')
    assert.equal(item.url, '/v1/models')
    assert.equal(item.authorization, `Bearer ${KEY}`)
    assert.equal(item.body, '', 'a probe must not carry a body')
  }

  // The contrast at the same destination: what does carry the user's material is
  // refused by the same policy, and the counter says it never left.
  await request('POST', '/api/providers', {
    name: 'Remote fixture', kind: 'openai', base_url, chat_model: 'fixture-chat',
    embedding_model: 'fixture-embed', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '外发探测' })
  await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '简报', content: '亲和力需要实验测定。',
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id })
  const refused = await raw(app, 'POST', '/api/chat', {
    session_id: session.id, message: '亲和力怎么核对？', mode: 'context',
  })
  assert.equal(refused.status, 400, JSON.stringify(refused.payload))
  assert.equal(refused.payload.code, 'egress_blocked')
  assert.equal(service.seen.length, 2, 'a local-only policy must send no chat request to a remote destination')
})

test('T02-D: a page the user names keeps the fetcher own rule and is not refused by the content policy', { timeout: 60000 }, async t => {
  const service = await countingService()
  const app = await startCore()
  t.after(async () => { await app.cleanup(); await service.close() })
  const request = app.core.request.bind(app.core)
  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })

  // A private destination is refused by the fetcher's own public-only rule, and
  // the counting server standing there sees no request at all.
  const privateTarget = await raw(app, 'POST', '/api/sources', {
    title: '内网目标', kind: 'web', url: service.local_url(),
  })
  assert.equal(privateTarget.status, 400, JSON.stringify(privateTarget.payload))
  assert.match(privateTarget.payload.error, /内网地址/)
  assert.equal(service.pages, 0, 'a private page never gets a request')

  // A remote destination is offered the attempt instead: it is the address the
  // user named, so the content policy has nothing to refuse there, and that
  // difference in the error is what shows no gate was added in silence. The name
  // is reserved, so the attempt stops at resolution.
  const remoteTarget = await raw(app, 'POST', '/api/sources', {
    title: '远端目标', kind: 'web', url: 'https://egress-fixture.invalid/page',
  })
  assert.notEqual(remoteTarget.payload.code, 'egress_blocked', JSON.stringify(remoteTarget.payload))
  assert.deepEqual((await request('GET', '/api/sources')).items, [])
})
