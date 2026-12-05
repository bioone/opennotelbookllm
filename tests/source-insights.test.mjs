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

test('text search opts into insight titles and bodies with stable source and insight identities', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => `## Original analysis\n${'background '.repeat(170)}\nINSIGHT_BODY_ONLY_74` })
  try {
    const { request, a, source } = await seed(app.core, provider)
    const template = await request('POST', '/api/transformations', { name: 'INSIGHT_TITLE_ONLY_74', prompt: 'Review the text.' })
    const url = insights(a, source)
    const job = await waitForJob(request, await request('POST', url, { transformation_id: template.id }))
    assert.equal(job.status, 'completed', job.error)
    const [entry] = await request('GET', url)
    const search = (query, fields = {}) => request('POST', '/api/search', { notebook_id: a.id, query, ...fields })

    assert.deepEqual(await search('INSIGHT_BODY_ONLY_74'), { results: [], mode: 'text' })
    assert.deepEqual(await search(entry.title), { results: [], mode: 'text' })
    for (const query of [entry.title, 'INSIGHT_BODY_ONLY_74']) {
      const found = await search(query, { include_insights: true })
      assert.equal(found.mode, 'text')
      assert.equal(found.results.length, 1)
      const [hit] = found.results
      assert.deepEqual(
        [hit.kind, hit.id, hit.insight_id, hit.insight_title, hit.source_id, hit.source_title],
        ['insight', entry.id, entry.id, entry.title, source.id, source.title],
      )
      assert.deepEqual(await request('GET', `${url}/${hit.insight_id}`), entry)
    }
    const [bodyHit] = (await search('INSIGHT_BODY_ONLY_74', { include_insights: true })).results
    assert.match(bodyHit.content, /INSIGHT_BODY_ONLY_74/, 'the excerpt includes a late match')
    assert(bodyHit.content.length < entry.content.length)
    assert.equal(provider.calls.length, 1, 'text search must not call a provider')
  } finally { await app.cleanup(); await provider.close() }
})

test('insight search respects live notebook links and explicit source selections', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    const prompt = body.messages.at(-1).content
    if (!body.messages[0].content.includes('你是资料分析助手')) return '复核了所选资料。[1]'
    const marker = prompt.includes(content) ? 'FIRST' : prompt.includes('SECOND_SOURCE') ? 'SECOND' : 'FOREIGN'
    return `SAME_INSIGHT_TERM_58 ${marker}_INSIGHT_ONLY`
  } })
  try {
    const { request, a, b, source, template } = await seed(app.core, provider)
    const addSource = (notebook, text) => request('POST', '/api/sources', {
      notebook_id: notebook.id, kind: 'text', title: source.title, content: text,
    })
    const second = await addSource(a, 'SECOND_SOURCE SAME_INSIGHT_TERM_58')
    const foreign = await addSource(b, 'FOREIGN_SOURCE')
    async function generate(notebook, target) {
      const url = insights(notebook, target)
      const job = await waitForJob(request, await request('POST', url, { transformation_id: template.id }))
      assert.equal(job.status, 'completed', job.error)
      const [entry] = await request('GET', url)
      return entry
    }
    const firstEntry = await generate(a, source)
    const secondEntry = await generate(a, second)
    const foreignEntry = await generate(b, foreign)
    assert.deepEqual([firstEntry.title, secondEntry.title, foreignEntry.title], Array(3).fill(template.name))
    const search = (notebook, fields = {}) => request('POST', '/api/search', {
      notebook_id: notebook.id, query: 'SAME_INSIGHT_TERM_58', include_insights: true, ...fields,
    })
    const insightIds = result => result.results.filter(item => item.kind === 'insight').map(item => item.insight_id).sort()

    assert.deepEqual(insightIds(await search(a)), [firstEntry.id, secondEntry.id].sort())
    assert.deepEqual(insightIds(await search(b)), [foreignEntry.id])
    const selection = await search(a, { source_ids: [source.id, source.id] })
    assert.equal(selection.results.length, 1)
    const [selected] = selection.results
    assert.deepEqual([selected.insight_id, selected.source_id, selected.content], [firstEntry.id, source.id, firstEntry.content])
    assert.deepEqual(await search(a, { source_ids: [] }), { results: [], mode: 'text' })
    await assert.rejects(search(a, { source_ids: [source.id, foreign.id] }), /不属于当前笔记本/)
    await assert.rejects(request('GET', `${insights(a, source)}/${secondEntry.id}`), /洞见/)

    const note = await request('POST', '/api/notes', { notebook_id: a.id, title: '独立的搜索笔记', content: 'SAME_INSIGHT_TERM_58' })
    const mixed = await search(a, { include_notes: true })
    assert.deepEqual(new Set(mixed.results.map(hit => hit.kind ?? 'source')), new Set(['insight', 'note', 'source']))
    assert.equal(mixed.results.find(hit => hit.kind === 'note').note_id, note.id)
    assert.equal(mixed.results.find(hit => hit.kind === undefined).source_id, second.id)
    assert.equal((await search(a, { include_notes: true, limit: 2 })).results.length, 2)
    assert.deepEqual((await search(a, { source_ids: [], include_notes: true })).results.map(hit => hit.note_id), [note.id])

    await request('POST', `/api/notebooks/${b.id}/sources/${source.id}`, {})
    await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
    assert.deepEqual(insightIds(await search(a)), [secondEntry.id])
    assert.deepEqual(insightIds(await search(b, { source_ids: [source.id] })), [firstEntry.id])
    await request('DELETE', `${insights(b, source)}/${firstEntry.id}`)
    assert.deepEqual(await search(b, { source_ids: [source.id] }), { results: [], mode: 'text' })
    assert.deepEqual(insightIds(await search(b)), [foreignEntry.id])
    assert.equal(provider.calls.length, 3, 'searching never calls a provider')

    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    await request('POST', '/api/chat', { session_id: session.id, message: 'SAME_INSIGHT_TERM_58', source_ids: [second.id], mode: 'retrieval' })
    const prompt = JSON.stringify(provider.calls.at(-1).body)
    assert(prompt.includes('SECOND_SOURCE') && !prompt.includes('SECOND_INSIGHT_ONLY'))
  } finally { await app.cleanup(); await provider.close() }
})

test('insight flags leave the old source-only response intact and reject unsupported modes', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider()
  try {
    const { request, a, source } = await seed(app.core, provider)
    const search = (fields = {}) => request('POST', '/api/search', { notebook_id: a.id, query: 'TIDE', ...fields })
    const old = await search()
    assert.equal(old.results.length, 1)
    assert.equal(old.results[0].source_id, source.id)
    assert.equal(Object.hasOwn(old.results[0], 'kind'), false)
    assert.deepEqual(await search({ include_insights: false }), old)
    assert.deepEqual(await search({ include_insights: true }), old)
    assert.deepEqual(await search({ mode: 'hybrid', include_insights: false }), await search({ mode: 'hybrid' }))
    await assert.rejects(search({ include_insights: 'true' }), /include_insights 必须是布尔值/)
    await assert.rejects(search({ mode: 'hybrid', include_insights: true }), /洞见仅支持文本检索/)
    assert.deepEqual(provider.calls, [])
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
    const restoredSearch = await clean.core.request('POST', '/api/search', { notebook_id: restored.id, query: entry.title, include_insights: true })
    assert.deepEqual(restoredSearch.results.filter(hit => hit.kind === 'insight').map(hit => [hit.insight_id, hit.source_id]), [[entry.id, newSource.id]])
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
