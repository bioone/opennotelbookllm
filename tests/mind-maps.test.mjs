import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { startCore, mockProvider } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const collection = notebook => `/api/notebooks/${notebook.id}/mind-maps`
const mapPath = (notebook, map) => `${collection(notebook)}/${map.id}`
const citationPath = (notebook, map, node, label = 1) =>
  `${mapPath(notebook, map)}/nodes/${node.id}/citations/${label}/resolve`
const digest = value => createHash('sha256').update(value).digest('hex')

const measurement = '🧪 A 组干燥实验的中位响应时间为 80 ms。现场记录包括温度。'
const comparison = 'B 组湿润实验的中位响应时间为 120 ms。实验对象和测量方法与 A 组一致。'
const unused = '未选资料包含 UNSELECTED_REFERENCE。'
const quoteA = 'A 组干燥实验的中位响应时间为 80 ms。'
const quoteB = 'B 组湿润实验的中位响应时间为 120 ms。'

function mapReply(body) {
  assert(body.messages[0].content.startsWith('Mind map generation.'))
  const input = JSON.parse(body.messages.at(-1).content)
  assert.equal(input.title, '实验对照图')
  assert(!JSON.stringify(input).includes('UNSELECTED_REFERENCE'))
  const a = input.evidence.find(item => item.excerpt.includes(quoteA))
  const b = input.evidence.find(item => item.excerpt.includes(quoteB))
  assert(a && b, 'the configured model must see evidence from both selected sources')
  return JSON.stringify({
    title: '响应时间对照', summary: '两个实验条件。', citations: [],
    children: [{
      title: '干燥实验', summary: '实验 A 的读数。',
      citations: [{ ref: a.ref, quote: quoteA }],
      children: [{
        title: '湿润实验', summary: '实验 B 的读数。',
        citations: [{ ref: b.ref, quote: quoteB }], children: [],
      }],
    }],
  })
}

async function setup(t, reply = mapReply) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const connection = await request('POST', '/api/providers', {
    name: 'Mind map fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-map', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '响应时间实验' })
  const other = await request('POST', '/api/notebooks', { name: '另一本笔记本' })
  const create = (notebook, title, content) =>
    request('POST', '/api/sources', { notebook_id: notebook.id, title, kind: 'text', content })
  const first = await create(book, '干燥记录', measurement)
  const second = await create(book, '湿润记录', comparison)
  await create(book, '未选择的资料', unused)
  const foreign = await create(other, '另一本的资料', `${unused}这是独立的记录。`)
  const body = { title: '实验对照图', source_ids: [first.id, second.id], provider_id: connection.id }
  return { app, request, provider, book, other, first, second, foreign, body }
}

test('R3-T13/T29: mind map tasks deduplicate before consuming quota', async t => {
  const { request, book, body, provider } = await setup(t)
  await request('PATCH', `/api/notebooks/${book.id}/usage`, { request_limit: 1 })
  await publishedStudioJob(request, collection(book), body, 'mind_map', 1)
  await assert.rejects(request('POST', collection(book), body), { code: 'usage_budget_exhausted' })
  assert.equal(provider.calls.length, 1)
  assert.equal((await request('GET', collection(book))).length, 1)
})

test('R3-T13: a failed task publication rolls back the map but preserves billed usage', async t => {
  const { app, request, book, body } = await setup(t)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`CREATE TRIGGER stop_map_completion BEFORE UPDATE ON jobs
      WHEN NEW.kind='mind_map' AND NEW.status='completed'
      BEGIN SELECT RAISE(ABORT, 'map publication fault'); END;`)
    await assert.rejects(request('POST', collection(book), body), { status: 500 })
    const row = db.prepare("SELECT id,status FROM jobs WHERE kind='mind_map'").get()
    assert.equal(row.status, 'failed')
    assert.equal((await request('GET', `/api/jobs/${row.id}/usage`)).request_count, 1)
    assert.deepEqual(await request('GET', collection(book)), [])
  } finally { db.close() }
})

test('R3-T13: cancellation while the provider is responding cannot publish a map', { timeout: 20_000 }, async t => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, book, body } = await setup(t, async prompt => {
    arrived.resolve()
    await release.promise
    return mapReply(prompt)
  })
  const receipt = await request('POST', collection(book), { ...body, background: true, client_request_id: randomUUID() })
  const path = `/api/jobs/${receipt.job_id}`
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('no provider call'))])
    const cancelled = await request('POST', path + '/cancel', {})
    assert.equal(cancelled.status, 'cancelled')
  } finally { release.resolve() }
  assert.equal((await request('GET', path)).status, 'cancelled')
  assert.deepEqual(await request('GET', collection(book)), [])
})

test('Studio generates, edits and restores a cited mind map without changing the original evidence', { timeout: 25_000 }, async t => {
  const { request, provider, book, other, first, second, foreign, body } = await setup(t)
  await assert.rejects(request('POST', collection(book), { ...body, source_ids: [first.id, foreign.id] }),
    error => [400, 404].includes(error.status))
  assert.equal(provider.calls.length, 0)

  const created = await request('POST', collection(book), body)
  assert.equal(created.title, body.title)
  assert.equal(created.context_plan.focus, body.title)
  assert.deepEqual(created.context_plan.sources.map(source => source.sent_chunks), [1, 1])
  assert.equal(created.notebook_id, book.id)
  assert.equal(created.revision, 1)
  assert.equal(created.node_count, 3)
  assert.equal(created.root.title, '响应时间对照')
  const [branch] = created.root.children
  const [child] = branch.children
  assert.equal(new Set([created.root.id, branch.id, child.id]).size, 3)
  assert.equal(branch.edited, false)
  assert.equal(branch.citations[0].content, quoteA)
  assert.equal(branch.citations[0].source_id, first.id)
  assert.equal(branch.citations[0].content_hash, digest(quoteA))
  assert.equal(branch.citations[0].excerpt_anchor.record_hash, digest(measurement))
  assert.equal(child.citations[0].source_id, second.id)
  assert(!JSON.stringify(provider.calls).includes(first.id), 'only the local evidence references go to the model')

  const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(workspace.mind_maps[0].id, created.id)
  assert.equal(workspace.mind_maps[0].node_count, 3)
  assert.equal((await request('GET', collection(book)))[0].id, created.id)
  assert.deepEqual(await request('GET', collection(other)), [])
  await assert.rejects(request('GET', mapPath(other, created)), error => error.status === 404)
  await assert.rejects(request('GET', citationPath(other, created, branch)), error => error.status === 404)
  await assert.rejects(request('GET', citationPath(book, created, branch, 999)), error => error.status === 404)
  const resolved = await request('GET', citationPath(book, created, branch))
  assert.equal(resolved.open_current, true)
  assert.equal(resolved.citation.content, quoteA)

  const edits = await Promise.allSettled([
    request('PATCH', `${mapPath(book, created)}/nodes/${branch.id}`, { base_revision: 1, title: '干燥条件复核' }),
    request('PATCH', `${mapPath(book, created)}/nodes/${child.id}`, { base_revision: 1, title: '湿润条件复核' }),
  ])
  assert.equal(edits.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(edits.find(result => result.status === 'rejected').reason.status, 409)
  const edited = await request('GET', mapPath(book, created))
  assert.equal(edited.revision, 2)
  assert.deepEqual(edited.context_plan, created.context_plan)
  assert.equal(edited.root.children[0].id, branch.id)
  assert.equal(edited.root.children[0].children[0].id, child.id)
  assert.equal([edited.root.children[0], edited.root.children[0].children[0]].filter(node => node.edited).length, 1)
  assert.deepEqual(edited.root.children[0].citations, branch.citations)
  assert.deepEqual(edited.root.children[0].children[0].citations, child.citations)

  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 11)
  assert.equal(bundle.mind_maps.length, 1)
  const clean = await startCore()
  try {
    const restoring = clean.core.request.bind(clean.core)
    const copied = await restoring('POST', '/api/import', { bundle })
    const [summary] = await restoring('GET', collection(copied))
    assert.notEqual(summary.id, edited.id)
    const restored = await restoring('GET', mapPath(copied, summary))
    assert.equal(restored.revision, edited.revision)
    assert.equal(restored.root.children[0].title, edited.root.children[0].title)
    const rebound = await restoring('GET', citationPath(copied, restored, restored.root.children[0]))
    assert.notEqual(rebound.citation.source_id, first.id)
    assert.equal(rebound.citation.content, quoteA)
    assert.equal(rebound.open_current, true)

    const invalid = structuredClone(bundle)
    invalid.mind_maps[0].root.children[0].id = invalid.mind_maps[0].root.id
    await assert.rejects(restoring('POST', '/api/import', { bundle: invalid }), error => error.status === 400)
    assert.equal((await restoring('GET', '/api/notebooks')).length, 1, 'invalid node identity rolls back the notebook import')
  } finally { await clean.cleanup() }

  await request('DELETE', `/api/notebooks/${book.id}/sources/${first.id}`)
  const snapshot = await request('GET', citationPath(book, created, branch))
  assert.equal(snapshot.citation.content, quoteA)
  assert.deepEqual([snapshot.open_current, snapshot.open_version], [false, false])
})

test('a model quote outside the selected excerpts does not save a mind map', { timeout: 15_000 }, async t => {
  const { request, provider, book, body } = await setup(t, prompt => {
    const answer = JSON.parse(mapReply(prompt))
    answer.children[0].citations[0].quote = 'UNSELECTED_REFERENCE'
    return JSON.stringify(answer)
  })
  await assert.rejects(request('POST', collection(book), body), error => [400, 502].includes(error.status))
  assert.equal(provider.calls.length, 1)
  assert.deepEqual(await request('GET', collection(book)), [])
})

test('a migrated source with no stored parse version can still be cited from its current text', { timeout: 15_000 }, async t => {
  const { app, request, book, first, body } = await setup(t)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE sources SET version_id=NULL WHERE id=?').run(first.id)
  } finally { db.close() }
  const map = await request('POST', collection(book), body)
  const [branch] = map.root.children
  assert.equal(branch.citations[0].version_id ?? null, null)
  assert.equal(branch.citations[0].content, quoteA)
  const resolved = await request('GET', citationPath(book, map, branch))
  assert.equal(resolved.open_current, true)
  assert.equal(resolved.open_version, false)
})

test('a source unlinked and relinked during model generation cannot publish stale evidence', { timeout: 20_000 }, async t => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, book, first, body } = await setup(t, async prompt => {
    const answer = mapReply(prompt)
    arrived.resolve()
    await release.promise
    return answer
  })
  const pending = request('POST', collection(book), body).then(result => ({ result }), error => ({ error }))
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false })
      .then(() => assert.fail('configured test provider did not receive the map request'))])
    const link = `/api/notebooks/${book.id}/sources/${first.id}`
    await request('DELETE', link)
    await request('POST', link, {})
  } finally { release.resolve() }
  assert.equal((await pending).error?.status, 409)
  assert.deepEqual(await request('GET', collection(book)), [])
})
