// T20-C / G22. Source labels: what the automatic path may propose, what a
// person can confirm or revoke, and the basis the library shows for both.
//
// The acceptance sentence is 「用户能确认、撤销自动标签，来源筛选显示依据」. These
// cases are written against the real core binary and a real (mock) model
// connection, so a proposal that never reached storage, a dismissal that a later
// classification revives, or a filter that shows a label without saying where it
// came from all fail here rather than in a screenshot.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import os from 'node:os'
import path from 'node:path'
import { mockProvider, removeV41SourceTags, startCore } from './fixtures.mjs'

const CLASSIFY_SYSTEM = '你是资料标签助手'

async function finished(request, receipt) {
  for (let tries = 0; tries < 200; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`job did not finish: ${receipt.id}`)
}

// The bridge carries the core's typed code, but a job error is only ever
// observable through this raw call: the happy path returns the receipt.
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

/**
 * A counting service reached through the machine's non-loopback address: a real
 * destination the default policy must call remote, and one where a request that
 * was sent is a request that can be counted.
 */
async function countingService() {
  const requests = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw_body = ''
    for await (const chunk of req) raw_body += chunk
    const body = JSON.parse(raw_body)
    requests.push({ path: req.url, body })
    const system = String(body.messages?.[0]?.content ?? '')
    const content = system.startsWith(CLASSIFY_SYSTEM)
      ? JSON.stringify({ tags: [{ tag: '远端标签', confidence: 0.5 }] })
      : 'unused'
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 100, completion_tokens: 30 } }))
  })
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  return {
    requests,
    base_url: address => `http://${address}:${server.address().port}/v1`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

async function workspace(request, { title = '抗体设计资料' } = {}) {
  const book = await request('POST', '/api/notebooks', { name: `标签工作区 ${title}` })
  // The body carries a marker inside the window the classifier reads and one
  // past it, so "标题加正文开头" is an assertion rather than a claim.
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title, kind: 'text',
    content: `抗体从头设计需要结构生成、序列设计与实验验证。前段标记。${'补充说明。'.repeat(600)}尾部标记`,
  })
  return { book, source }
}

const tagRoute = source => `/api/sources/${source.id}/tags`
const classifyRoute = source => `/api/sources/${source.id}/tags/classify`

test('T20-C: one classification proposes labels with the connection that decided, and the library filter carries that basis', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: body => String(body.messages[0]?.content).startsWith(CLASSIFY_SYSTEM)
    ? JSON.stringify({ tags: [{ tag: '抗体设计', confidence: 0.88 }, { tag: '实验验证' }] })
    : 'unused' })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const { source } = await workspace(request)
  const other = await request('POST', '/api/sources', { title: '无关的另一份资料', content: '与标签无关的正文。' })
  const connection = await request('POST', '/api/providers', {
    name: '标签测试连接', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })

  assert.deepEqual((await request('GET', tagRoute(source))).tags, [], 'a source starts with no labels')
  const receipt = await request('POST', classifyRoute(source), {})
  assert.equal(receipt.kind, 'classify')
  assert.equal(receipt.source_id, source.id)
  assert.equal(receipt.notebook_id, null, 'a label is the source\'s, not a notebook\'s')
  const job = await finished(request, receipt)
  assert.equal(job.status, 'completed', job.error)
  assert.deepEqual(job.result, { proposed: 2 })
  assert.equal(job.progress.total, 1)

  // What the model actually received: the title and the start of the body.
  assert.equal(provider.calls.length, 1)
  const sent = String(provider.calls[0].body.messages[1].content)
  assert.match(sent, /资料标题：抗体设计资料/)
  assert.match(sent, /前段标记/)
  assert.doesNotMatch(sent, /尾部标记/, 'the classifier must not be handed the whole document')

  const stored = (await request('GET', tagRoute(source))).tags
  assert.deepEqual(stored.map(row => [row.tag, row.state, row.confidence]), [
    ['抗体设计', 'proposed', 0.88],
    ['实验验证', 'proposed', null],
  ])
  for (const row of stored) {
    assert.equal(row.provenance, `auto:${connection.id}:fixture-chat`)
    assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T/)
  }

  // Filtering by a label selects only the sources that carry it, and each row
  // arrives with the basis the screen shows.
  const filtered = await request('GET', `/api/sources?tag=${encodeURIComponent('抗体设计')}`)
  assert.deepEqual(filtered.items.map(item => item.id), [source.id])
  assert.deepEqual(filtered.items[0].tags.map(row => [row.tag, row.provenance, row.state]),
    [['抗体设计', `auto:${connection.id}:fixture-chat`, 'proposed'], ['实验验证', `auto:${connection.id}:fixture-chat`, 'proposed']])
  assert.equal(filtered.items[0].tags[0].created_at, stored[0].created_at)
  assert.deepEqual((await request('GET', `/api/sources?tag=${encodeURIComponent('不存在的标签')}`)).items, [])
  assert.ok((await request('GET', '/api/sources')).items.some(item => item.id === other.id), 'an unfiltered page still lists everything')
  await assert.rejects(request('GET', '/api/sources?tag='), /筛选参数无效/)
  await assert.rejects(request('GET', `/api/sources?tag=${'长'.repeat(41)}`), /筛选参数无效/)
})

test('T20-C: a person confirms or revokes a label, and neither a dismissal nor a manual label comes back', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  let answer = { tags: [{ tag: '抗体设计', confidence: 0.7 }, { tag: '待撤销' }] }
  const provider = await mockProvider({ reply: body => String(body.messages[0]?.content).startsWith(CLASSIFY_SYSTEM)
    ? JSON.stringify(answer) : 'unused' })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const { source } = await workspace(request)
  const connection = await request('POST', '/api/providers', {
    name: '标签测试连接', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  assert.equal((await finished(request, await request('POST', classifyRoute(source), {}))).status, 'completed')

  // 确认 keeps the automatic basis: the screen still says who decided, not
  // merely that somebody did.
  const confirmed = await request('PATCH', tagRoute(source), { tag: '抗体设计', state: 'confirmed' })
  assert.equal(confirmed.state, 'confirmed')
  assert.equal(confirmed.provenance, `auto:${connection.id}:fixture-chat`)
  assert.equal(confirmed.confidence, 0.7)
  const confirmedAt = confirmed.created_at

  // 撤销 takes the label off the source and off the filter.
  const dismissed = await request('PATCH', tagRoute(source), { tag: '待撤销', state: 'dismissed' })
  assert.equal(dismissed.state, 'dismissed')
  assert.deepEqual((await request('GET', `/api/sources?tag=${encodeURIComponent('待撤销')}`)).items, [])
  const listed = await request('GET', `/api/sources?tag=${encodeURIComponent('抗体设计')}`)
  assert.deepEqual(listed.items[0].tags.map(row => row.tag), ['抗体设计'], 'a dismissed label is not shown as one of the source\'s facts')
  assert.deepEqual((await request('GET', tagRoute(source))).tags.map(row => row.state), ['confirmed', 'dismissed'],
    'the dismissal is readable even though it no longer describes the source')

  // A manual label, added by a person, is the user's own from the start.
  const manual = await request('POST', tagRoute(source), { tag: '  人工主题  ' })
  assert.deepEqual([manual.tag, manual.provenance, manual.state, manual.confidence], ['人工主题', 'user', 'confirmed', null])

  // The next classification may propose the same labels again. None of them is
  // rewritten, duplicated, or revived.
  answer = { tags: [{ tag: '抗体设计', confidence: 0.2 }, { tag: '待撤销' }, { tag: '人工主题' }, { tag: '新主题' }] }
  const again = await finished(request, await request('POST', classifyRoute(source), {}))
  assert.equal(again.status, 'completed', again.error)
  assert.deepEqual(again.result, { proposed: 1 })
  const after = (await request('GET', tagRoute(source))).tags
  assert.deepEqual(after.map(row => [row.tag, row.state]), [
    ['抗体设计', 'confirmed'], ['人工主题', 'confirmed'], ['待撤销', 'dismissed'], ['新主题', 'proposed'],
  ])
  assert.equal(after.find(row => row.tag === '抗体设计').created_at, confirmedAt, 'a confirmed label keeps its moment and its basis')
  assert.equal(after.find(row => row.tag === '抗体设计').confidence, 0.7)

  // Adding the same manual label again is a statement, not a second row.
  await request('POST', tagRoute(source), { tag: '人工主题' })
  assert.equal((await request('GET', tagRoute(source))).tags.filter(row => row.tag === '人工主题').length, 1)
  // A label added after a dismissal is the user's again, and stays.
  assert.equal((await request('POST', tagRoute(source), { tag: '待撤销' })).state, 'confirmed')
  assert.equal((await request('GET', tagRoute(source))).tags.find(row => row.tag === '待撤销').provenance, 'user')
  await assert.rejects(request('PATCH', tagRoute(source), { tag: '从没出现过', state: 'confirmed' }), /标签不存在/)
  await assert.rejects(request('PATCH', tagRoute(source), { tag: '人工主题', state: '删除' }), /标签状态/)
  await assert.rejects(request('POST', tagRoute(source), { tag: '两个,标签' }), /标签/)
  await assert.rejects(request('POST', tagRoute(source), { tag: '非法字段', content: 'x' }), /只接受/)
})

test('T20-C: an answer that is over-long, separated or duplicated is refused and stores nothing', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  let answer = '{"tags":[{"tag":"抗体设计"}]}'
  const provider = await mockProvider({ reply: body => String(body.messages[0]?.content).startsWith(CLASSIFY_SYSTEM)
    ? answer : 'unused' })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const { source } = await workspace(request)
  await request('POST', '/api/providers', {
    name: '标签测试连接', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })

  const refused = [
    ['over-long', JSON.stringify({ tags: [{ tag: '很长的标签'.repeat(9) }] }), /超过 40 个字符/],
    ['separators', '{"tags":[{"tag":"结构设计,实验验证"}]}', /逗号/],
    ['duplicated', '{"tags":[{"tag":"抗体设计"},{"tag":" 抗体设计 "}]}', /重复|多次/],
    ['not the agreed shape', '我给你这些标签：抗体设计', /不是约定的 JSON/],
    ['too many', JSON.stringify({ tags: Array.from({ length: 9 }, (_, n) => ({ tag: `标签${n}` })) }), /1 到 8 条/],
  ]
  for (const [name, reply, expected] of refused) {
    answer = reply
    const job = await finished(request, await request('POST', classifyRoute(source), {}))
    assert.equal(job.status, 'failed', `${name} must fail the receipt`)
    assert.match(job.error, expected)
    assert.match(job.error, /拒绝保存/, `${name} must say the answer was refused`)
    assert.equal(job.retryable, true, 'a refused classification can be retried explicitly')
    assert.deepEqual((await request('GET', tagRoute(source))).tags, [], `${name} must store nothing at all`)
  }
  // Every refusal was a project decision about the answer, not a missing call.
  assert.equal(provider.calls.length, refused.length)

  // One valid answer after the refusals still publishes, and the receipt keeps
  // the step it took.
  answer = '{"tags":[{"tag":"抗体设计","confidence":0.4}]}'
  const completed = await finished(request, await request('POST', classifyRoute(source), {}))
  assert.equal(completed.status, 'completed', completed.error)
  const steps = await request('GET', `/api/jobs/${completed.id}/steps`)
  assert.deepEqual(steps.steps.map(step => [step.step_key, step.kind, step.state]),
    [['classify_tags', 'remote_unknown', 'completed']])
  assert.deepEqual(steps.steps[0].output, { tags: 1 })
  const failedSteps = await request('GET', `/api/jobs/${(await request('GET', '/api/jobs/center')).jobs.find(job => job.kind === 'classify' && job.status === 'failed').id}/steps`)
  assert.equal(failedSteps.steps[0].state, 'failed')
  assert.match(failedSteps.steps[0].error, /拒绝保存/)
})

test('T20-C: under the default policy a remote classification sends nothing; an explicit allow sends exactly one request', { timeout: 30_000 }, async t => {
  const address = nonLoopbackAddress()
  assert.ok(address, 'this machine needs a non-loopback address to stand in for a remote model service')
  const service = await countingService()
  const app = await startCore()
  t.after(async () => { await app.cleanup(); await service.close() })
  const request = app.core.request.bind(app.core)
  const { source } = await workspace(request)
  await request('POST', '/api/providers', {
    name: '远端标签连接', kind: 'openai', base_url: service.base_url(address), chat_model: 'fixture-chat', is_default: true,
  })

  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const blocked = await raw(app, 'POST', classifyRoute(source), {})
  assert.equal(blocked.status, 400)
  assert.equal(blocked.payload.code, 'egress_blocked')
  assert.match(blocked.payload.error, /仅本机/)
  assert.match(blocked.payload.error, /资料标题与正文开头/)
  assert.equal(service.requests.length, 0, 'not one byte of the title or body left the machine')
  assert.deepEqual((await request('GET', tagRoute(source))).tags, [])
  assert.deepEqual((await request('GET', '/api/jobs/center')).jobs.filter(job => job.kind === 'classify'), [],
    'a refused submission must not leave a failed receipt behind')
  // The loopback connection of the previous cases is not what made this work:
  // the same source classifies normally once the policy allows the destination.
  await request('PATCH', '/api/egress-policy', { audio_egress_policy: 'allow_remote' })
  const allowed = await request('POST', classifyRoute(source), {})
  assert.equal(allowed.kind, 'classify')
  const job = await finished(request, allowed)
  assert.equal(job.status, 'completed', job.error)
  assert.deepEqual(job.result, { proposed: 1 })
  assert.equal(service.requests.length, 1)
  assert.match(String(service.requests[0].body.messages[1].content), /资料标题：抗体设计资料/)
  assert.match((await request('GET', tagRoute(source))).tags[0].provenance, /^auto:[0-9a-f-]{36}:fixture-chat$/)
})

test('T20-C: a workspace recorded as v40 opens at the current schema with its sources and without invented labels', { timeout: 30_000 }, async t => {
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  const { book, source } = await workspace(request)
  await request('POST', tagRoute(source), { tag: '升级前不存在' })
  assert.equal((await request('GET', tagRoute(source))).tags.length, 1)
  await app.core.stop()
  // The real v40 shape: the table had never been created.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec('BEGIN; ' + removeV41SourceTags + ' UPDATE schema_meta SET version=40; COMMIT;')
  } finally { db.close() }

  const restarted = await startCore(app.dataDir)
  try {
    const read = restarted.core.request.bind(restarted.core)
    const workspaceAfter = await read('GET', `/api/notebooks/${book.id}/workspace`)
    assert.equal(workspaceAfter.sources.length, 1)
    assert.deepEqual([workspaceAfter.sources[0].id, workspaceAfter.sources[0].title], [source.id, source.title])
    assert.equal((await read('GET', `/api/sources/${source.id}`)).content.startsWith('抗体从头设计'), true)
    assert.deepEqual((await read('GET', tagRoute(source))).tags, [], 'the upgrade adds a place for labels, not labels')
    const version = db_version(restarted.dataDir)
    assert.equal(version, 43)
  } finally { await restarted.cleanup() }
})

function db_version(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try { return db.prepare('SELECT version FROM schema_meta').get().version } finally { db.close() }
}
