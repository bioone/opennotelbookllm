import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore } from './fixtures.mjs'

const content = 'TIDE-GAUGE-ONLY-74 潮位计每天在同一位置校准。'
const unrelated = 'UNRELATED-STAKE-53 另一条观测记录。'
const analysis = '## 校准洞见\n潮位计需要在同一位置校准。'
const insights = (notebook, source) => `/api/notebooks/${notebook.id}/sources/${source.id}/insights`

async function seed(core, provider) {
  const request = (method, url, body) => core.request(method, url, body)
  const a = await request('POST', '/api/notebooks', { name: '潮位研究' })
  const b = await request('POST', '/api/notebooks', { name: '另一笔记本' })
  const source = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '潮位计', content })
  const another = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '其他观测', content: unrelated })
  await request('POST', '/api/providers', { name: 'Fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true })
  const template = await request('POST', '/api/transformations', { name: '校准检查', prompt: '列出校准要求。' })
  return { request, a, b, source, another, template }
}

async function waitForJob(request, job) {
  for (let attempts = 0; attempts < 200; attempts++) {
    if (!['queued', 'running'].includes(job.status)) return job
    await delay(25)
    job = await request('GET', `/api/jobs/${job.id}`)
  }
  throw new Error(`洞见任务未完成：${job.id}`)
}

test('a transformation produces a source-owned insight rather than a notebook note', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => analysis })
  try {
    const { request, a, b, source, another, template } = await seed(app.core, provider)
    const url = insights(a, source)
    assert.deepEqual(await request('GET', url), [])
    await assert.rejects(request('POST', insights(b, source), { transformation_id: template.id }))
    assert.equal(provider.calls.length, 0)
    const job = await request('POST', url, { transformation_id: template.id })
    assert.equal(job.status, 'queued')
    assert.equal(job.kind, 'insight')
    const done = await waitForJob(request, job)
    assert.equal(done.status, 'completed', done.error)
    const entries = await request('GET', url)
    assert.equal(entries.length, 1)
    assert.deepEqual([entries[0].source_id, entries[0].title, entries[0].content], [source.id, template.name, analysis])
    assert.deepEqual(await request('GET', insights(a, another)), [])
    const workspace = await request('GET', `/api/notebooks/${a.id}/workspace`)
    assert.deepEqual(workspace.notes, [])
    assert.equal(provider.calls.length, 1)
    const prompt = JSON.stringify(provider.calls[0].body)
    assert(prompt.includes(content) && prompt.includes(template.prompt) && !prompt.includes(unrelated))
    await request('POST', `/api/notebooks/${b.id}/sources/${source.id}`, {})
    assert.deepEqual(await request('GET', insights(b, source)), entries, 'a shared source carries its own insights')
  } finally { await app.cleanup(); await provider.close() }
})

test('an insight can be copied to a notebook or deleted without deleting the resulting note', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => analysis })
  try {
    const { request, a, b, source, another, template } = await seed(app.core, provider)
    const url = insights(a, source)
    for (let i = 0; i < 2; i++) {
      const job = await waitForJob(request, await request('POST', url, { transformation_id: template.id }))
      assert.equal(job.status, 'completed', job.error)
    }
    const [first, second] = await request('GET', url)
    assert.notEqual(first.id, second.id, 'repeat runs must create separate insights')
    assert.deepEqual(await request('GET', `${url}/${first.id}`), first)
    await assert.rejects(request('DELETE', `${insights(a, another)}/${first.id}`))
    await assert.rejects(request('POST', `${insights(b, source)}/${first.id}/save-as-note`, {}))
    const note = await request('POST', `${url}/${first.id}/save-as-note`, {})
    assert.deepEqual([note.notebook_id, note.title, note.content, note.kind], [a.id, first.title, analysis, 'transformation'])
    assert.deepEqual(await request('DELETE', `${url}/${first.id}`), { ok: true })
    assert.deepEqual(await request('GET', url), [second])
    const workspace = await request('GET', `/api/notebooks/${a.id}/workspace`)
    assert.equal(workspace.notes[0].id, note.id)
  } finally { await app.cleanup(); await provider.close() }
})

test('unlink cancels the original insight job even if the same source is immediately linked again', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let attempts = 0
  const provider = await mockProvider({ reply: async () => {
    if (attempts++ === 0) { entered.resolve(); await release.promise; return '这个已取消的结果不应保存。' }
    return analysis
  } })
  try {
    const { request, a, b, source, template } = await seed(app.core, provider)
    const url = insights(a, source)
    await request('POST', `/api/notebooks/${b.id}/sources/${source.id}`, {})
    const job = await request('POST', url, { transformation_id: template.id })
    await Promise.race([entered.promise, delay(4_000, undefined, { ref: false }).then(() => { throw new Error('model was not called') })])
    await assert.rejects(request('POST', url, { transformation_id: template.id }), /已有/)
    assert.deepEqual(await request('GET', url), [])
    await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
    assert.equal((await request('GET', `/api/jobs/${job.id}`)).status, 'cancelled')
    await request('POST', `/api/notebooks/${a.id}/sources/${source.id}`, {})
    const next = await request('POST', insights(b, source), { transformation_id: template.id })
    assert.equal((await waitForJob(request, next)).status, 'completed')
    release.resolve()
    assert.deepEqual((await request('GET', insights(b, source))).map(item => item.content), [analysis])
  } finally { release.resolve(); await app.cleanup(); await provider.close() }
})

test('insights export with their linked source and restore without duplicates or overwrites', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => body.messages.at(-1).content.startsWith('本次证据') ? '根据已保存的笔记。[1]' : analysis })
  let clean
  try {
    const { request, a, source, template } = await seed(app.core, provider)
    const url = insights(a, source)
    const run = await request('POST', url, { transformation_id: template.id })
    assert.equal((await waitForJob(request, run)).status, 'completed')
    const [entry] = await request('GET', url)
    const note = await request('POST', `${url}/${entry.id}/save-as-note`, {})
    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    await request('POST', '/api/chat', { session_id: session.id, message: '记录校准方式', source_ids: [], note_ids: [note.id], mode: 'context' })

    const bundle = await request('GET', `/api/notebooks/${a.id}/export`)
    assert.equal(bundle.version, 3)
    const exported = bundle.sources.find(item => item.source.id === source.id)
    assert.deepEqual(exported.insights, [entry])
    const duplicate = await request('POST', '/api/import', { bundle })
    assert.deepEqual(await request('GET', insights(duplicate, source)), [entry])

    const tampered = structuredClone(bundle)
    tampered.sources.find(item => item.source.id === source.id).insights[0].content += '\n冲突正文'
    const count = (await request('GET', '/api/notebooks')).length
    await assert.rejects(request('POST', '/api/import', { bundle: tampered }), /洞见/)
    assert.equal((await request('GET', '/api/notebooks')).length, count)
    assert.deepEqual(await request('GET', url), [entry])

    clean = await startCore()
    const restored = await clean.core.request('POST', '/api/import', { bundle })
    const workspace = await clean.core.request('GET', `/api/notebooks/${restored.id}/workspace`)
    const newSource = workspace.sources.find(item => item.title === source.title)
    assert.notEqual(newSource.id, source.id)
    assert.deepEqual(await clean.core.request('GET', insights(restored, newSource)), [{ ...entry, source_id: newSource.id }])
    const history = await clean.core.request('GET', `/api/sessions/${workspace.sessions[0].id}`)
    assert.equal(history.messages[1].citations[0].note_id, workspace.notes[0].id)

    await request('POST', '/api/chat', { session_id: session.id, message: '引用这份资料', source_ids: [source.id], note_ids: [], mode: 'context' })
    await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
    const afterUnlink = await request('GET', `/api/notebooks/${a.id}/export`)
    const historical = afterUnlink.sources.find(item => item.source.id === source.id)
    assert.equal(historical.linked, false)
    assert.equal(Object.hasOwn(historical, 'insights'), false, 'a source retained for an old citation must not carry its insights')
  } finally { await clean?.cleanup(); await app.cleanup(); await provider.close() }
})

test('a model response stopped at its output limit does not become an insight', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => '未完成的摘要', finishReason: 'length' })
  try {
    const { request, a, source, template } = await seed(app.core, provider)
    const url = insights(a, source)
    const job = await waitForJob(request, await request('POST', url, { transformation_id: template.id }))
    assert.equal(job.status, 'failed')
    assert.match(job.error, /上限/)
    assert.deepEqual(await request('GET', url), [])
  } finally { await app.cleanup(); await provider.close() }
})

test('a provider response marked as filtered is not saved as a complete insight', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => '不完整的资料分析。', finishReason: 'content_filter' })
  try {
    const { request, a, source, template } = await seed(app.core, provider)
    const url = insights(a, source)
    const job = await waitForJob(request, await request('POST', url, { transformation_id: template.id }))
    assert.equal(job.status, 'failed')
    assert.match(job.error, /过滤/)
    assert.deepEqual(await request('GET', url), [])
  } finally { await app.cleanup(); await provider.close() }
})
