// D2. The egress policy's promise is about material, not bytes: a user's chat
// content, source text, speech lines, recordings and search terms must not leave
// this machine under `local_only`, and "local" is decided from the destination
// address. A proxy defeats that reasoning: the client connects to the proxy, so
// the address the policy inspected is not the address the material reaches. The
// desktop hands its whole environment to the core (core-process.cjs), so
// HTTP_PROXY/ALL_PROXY arrive from the user's shell, and reqwest honours them by
// default.
//
// This test runs a counting proxy. It first proves the instrument sees a request
// that is actually proxied, then asserts the core's chat request never reaches
// the proxy while the destination is loopback and the policy is the default.
//
// What it does not cover: it says nothing about a *remote* destination under
// `allow_remote` (there the proxy is irrelevant to the promise), and it observes
// only the chat channel — every channel shares one reqwest client, so the
// configuration is what is under test, not five separate paths.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { startCore, mockProvider } from './fixtures.mjs'

const PROXY_VARIABLES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']

/** A counting forward proxy: it answers absolute-URI requests, which is what a proxied client sends. */
async function countingProxy() {
  const calls = []
  const server = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'proxied [1]' } }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    calls,
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

/** Sends one request in the absolute-URI form a proxied client uses. */
function throughProxy(proxyUrl, target) {
  const proxy = new URL(proxyUrl)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: proxy.hostname, port: proxy.port, method: 'GET', path: target, headers: { host: new URL(target).host } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)) },
    )
    req.on('error', reject)
    req.end()
  })
}

async function withProxyEnvironment(proxyUrl, work) {
  const saved = new Map(PROXY_VARIABLES.map(name => [name, process.env[name]]))
  for (const name of PROXY_VARIABLES) process.env[name] = proxyUrl
  try {
    return await work()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

async function raw(app, method, route, body) {
  const response = await fetch(`http://127.0.0.1:${app.core.port}${route}`, {
    method,
    headers: { Authorization: `Bearer ${app.core.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, payload: await response.json() }
}

test('the counting proxy really would see a request that goes through it', { timeout: 30000 }, async t => {
  const proxy = await countingProxy()
  t.after(proxy.close)
  const status = await throughProxy(proxy.url, 'http://127.0.0.1:9/v1/chat/completions')
  assert.ok(status, 'the proxy answered')
  assert.equal(proxy.calls.length, 1, 'the instrument must count a proxied request, or the zero below means nothing')
  assert.match(proxy.calls[0].url, /^http:\/\/127\.0\.0\.1:9\//, 'a proxied request arrives as an absolute URI')
})

test('D2: a proxy in the environment cannot carry a local-only chat request off the machine', { timeout: 60000 }, async t => {
  const proxy = await countingProxy()
  t.after(proxy.close)
  const provider = await mockProvider({ reply: () => '亲和力需要实验测定。[1]' })
  t.after(provider.close)

  const app = await withProxyEnvironment(proxy.url, () => startCore())
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)

  await request('POST', '/api/providers', {
    name: 'Loopback fixture behind a proxy', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', embedding_model: 'fixture-embed', is_default: true,
  })
  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const book = await request('POST', '/api/notebooks', { name: '代理下的本机对话' })
  await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '简报', content: '亲和力需要实验测定。',
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id })

  const answer = await raw(app, 'POST', '/api/chat', {
    session_id: session.id, message: '亲和力怎么核对？', mode: 'context',
  })
  assert.equal(answer.status, 200, JSON.stringify(answer.payload))

  const chatCalls = provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  assert.equal(chatCalls.length, 1, 'the loopback destination must still receive the request directly')
  assert.deepEqual(
    proxy.calls,
    [],
    'the material reached a proxy the policy never inspected; the client must refuse proxies',
  )
})
