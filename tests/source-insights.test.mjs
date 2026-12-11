import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore } from './fixtures.mjs'

const content = 'TIDE-GAUGE-ONLY-74 潮位计每天在同一位置校准。'
const unrelated = 'UNRELATED-STAKE-53 另一条观测记录。'
const analysis = '## 校准洞见\n潮位计需要在同一位置校准。'
const insights = (notebook, source) => `/api/notebooks/${notebook.id}/sources/${source.id}/insights`

async function seed(core, provider, extra = {}) {
  const request = (method, url, body) => core.request(method, url, body)
  const a = await request('POST', '/api/notebooks', { name: '潮位研究' })
  const b = await request('POST', '/api/notebooks', { name: '另一笔记本' })
  const source = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '潮位计', content })
  const another = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'text', title: '其他观测', content: unrelated })
  await request('POST', '/api/providers', { name: 'Fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true, ...extra })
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

test('notebook chat sends and cites only the requested source context', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    if (body.messages[0].content.includes('你是资料分析助手')) return analysis
    const match = body.messages.at(-1).content.match(/\[(\d+)\] INSIGHT:/)
    return `Evidence [${match?.[1] ?? 1}]`
  } })
  try {
    const { request, a, b, source, another, template } = await seed(app.core, provider)
    const foreign = await request('POST', '/api/sources', { notebook_id: b.id, title: 'Foreign', kind: 'text', content: 'FOREIGN_TEXT_321' })
    const job = await waitForJob(request, await request('POST', insights(a, source), { transformation_id: template.id }))
    assert.equal(job.status, 'completed', job.error)
    const [entry] = await request('GET', insights(a, source))
    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    const ask = (source_context, other = {}) => request('POST', '/api/chat', { session_id: session.id, message: '校准依据是什么？', source_context, ...other })

    const result = await ask({ [source.id]: 'insights', [another.id]: 'excluded' })
    const onlyInsight = JSON.stringify(provider.calls.at(-1).body)
    assert(onlyInsight.includes(analysis.replace('\n', '\\n')))
    assert(!onlyInsight.includes(content) && !onlyInsight.includes(unrelated))
    const citation = result.message.citations[0]
    assert.deepEqual([citation.kind, citation.source_id, citation.insight_id, citation.source_title, citation.insight_title, citation.content, citation.page],
      ['insight', source.id, entry.id, source.title, entry.title, entry.content, null])

    await ask({ [source.id]: 'full' })
    const full = provider.calls.at(-1).body.messages.at(-1).content
    assert(full.includes(content) && full.includes(analysis) && !full.includes(unrelated))
    const count = provider.calls.length
    await assert.rejects(ask({ [foreign.id]: 'full' }), /资料/)
    await assert.rejects(ask({ [another.id]: 'insights' }), /洞见/)
    await assert.rejects(ask({ [source.id]: 'mispelled' }), /source_context/)
    await assert.rejects(ask({ [source.id]: 'insights' }, { source_ids: [source.id] }), /source_context/)
    await assert.rejects(ask({ [source.id]: 'excluded' }), /证据/)
    assert.equal(provider.calls.length, count)
  } finally { await app.cleanup(); await provider.close() }
})

test('backup round-trips a near-budget insight citation without restoring unlinked raw text', { timeout: 15_000 }, async () => {
  const app = await startCore(), clean = await startCore()
  const snapshot = `${'观'.repeat(49_000)}\n只保留回答时的洞见。`
  const provider = await mockProvider({ reply: body => body.messages[0].content.includes('你是资料分析助手') ? snapshot : 'Evidence [1]' })
  try {
    // This test deliberately builds a near-budget insight citation. T06-A makes
    // the model window an explicit budget, so give the provider a window large
    // enough for the intended context instead of weakening the assertion.
    const { request, a, source, template } = await seed(app.core, provider, { source_chat_context_tokens: 262144 })
    const url = insights(a, source)
    const job = await waitForJob(request, await request('POST', url, { transformation_id: template.id }))
    assert.equal(job.status, 'completed', job.error)
    const [entry] = await request('GET', url)
    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    const answer = await request('POST', '/api/chat', { session_id: session.id, message: '列出洞见', source_context: { [source.id]: 'insights' } })
    const original = answer.message.citations[0]
    assert.equal(original.content, snapshot)

    const backup = () => request('GET', `/api/notebooks/${a.id}/export`)
    const restore = async bundle => {
      const nb = await clean.core.request('POST', '/api/import', { bundle })
      const ws = await clean.core.request('GET', `/api/notebooks/${nb.id}/workspace`)
      const history = await clean.core.request('GET', `/api/sessions/${ws.sessions[0].id}`)
      return { ws, citation: history.messages[1].citations[0], outcome: history.messages[1].answer_outcome }
    }
    const linked = await backup()
    assert.equal(linked.version, 17)
    const restored = await restore(linked)
    const mappedSource = restored.ws.sources.find(s => s.title === source.title)
    assert.notEqual(mappedSource.id, source.id)
    assert.deepEqual(restored.citation, { ...original, source_id: mappedSource.id })
    assert.equal(restored.outcome.kind, 'legacy_unverified', 'a plain-text source answer is kept, not verified')
    const legacy = structuredClone(linked)
    legacy.version = 4
    delete legacy.sessions[0].messages[1].answer_outcome
    delete legacy.sessions[0].messages[1].chat_settings
    const oldCopy = await restore(legacy)
    assert.deepEqual(oldCopy.citation, restored.citation)
    assert.equal(oldCopy.outcome.kind, 'legacy_unverified', 'an answer from before outcomes existed stays readable and marked')
    assert.equal((await clean.core.request('GET', `${insights(restored.ws.notebook, mappedSource)}/${entry.id}`)).content, snapshot)
    await clean.core.request('POST', '/api/providers', { name: 'Restored fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true, source_chat_context_tokens: 262144 })
    await clean.core.request('POST', '/api/chat', { session_id: restored.ws.sessions[0].id, message: '导入后再问', source_context: { [mappedSource.id]: 'insights' } })
    assert(!provider.calls.at(-1).body.messages.some(message => message.role === 'assistant'), 'backup history is readable but has no prompt provenance')

    await request('DELETE', `${url}/${entry.id}`)
    const deleted = await restore(await backup())
    assert.deepEqual(deleted.citation, { ...original, source_id: mappedSource.id, insight_id: null })
    await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
    const unlinked = await backup()
    assert(!JSON.stringify(unlinked).includes(content), 'a snapshot alone must not export unlinked original text')
    assert.deepEqual((await restore(unlinked)).citation, { ...original, source_id: null, insight_id: null })

    const corrupt = structuredClone(linked)
    corrupt.sessions[0].messages[1].citations[0].content += '改'
    const before = await clean.core.request('GET', '/api/notebooks')
    await assert.rejects(restore(corrupt), /洞见引用/)
    assert.deepEqual(await clean.core.request('GET', '/api/notebooks'), before)
  } finally { await app.cleanup(); await clean.cleanup(); await provider.close() }
})

test('a source removed and reattached during hybrid ranking invalidates the outgoing turn and old history', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const question = 'WAIT_FOR_CONTEXT_RANKING'
  const previous = 'PRE_RELINK_TURN_42'
  const provider = await mockProvider({
    beforeEmbed: async body => { if (body.input[0] === question) { entered.resolve(); await resume.promise } },
    reply: body => body.messages.at(-1).content.includes(previous) ? `${previous} [1]` : 'Evidence [1]',
  })
  try {
    const { request, a, source } = await seed(app.core, provider)
    await request('POST', '/api/providers', { name: 'Hybrid fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', embedding_model: 'fixture-embed', is_default: true })
    const job = await waitForJob(request, await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: a.id }))
    assert.equal(job.status, 'completed', job.error)
    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    const ask = (message, mode) => request('POST', '/api/chat', { session_id: session.id, message, mode, source_context: { [source.id]: 'full' } })
    await ask(previous, 'context')
    const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
    const count = chatCalls().length
    const pending = ask(question, 'retrieval').then(() => null, error => error)
    await Promise.race([entered.promise, pending.then(error => { throw new Error('query did not enter embedding', { cause: error }) })])
    assert.deepEqual(provider.calls.at(-1).body.input, [question], 'query embedding receives no raw evidence or history')
    const link = `/api/notebooks/${a.id}/sources/${source.id}`
    await request('DELETE', link)
    await request('POST', link, {})
    resume.resolve()
    assert.match((await pending)?.message ?? '', /范围|改变|更新/)
    assert.equal(chatCalls().length, count, 'no stale chat dispatch after reattaching the same ID')
    assert.equal((await request('GET', `/api/sessions/${session.id}`)).messages.length, 2)
    await ask('再次核对校准资料', 'context')
    assert(!JSON.stringify(chatCalls().at(-1).body).includes(previous))
  } finally { resume.resolve(); await app.cleanup(); await provider.close() }
})

test('excluded or downgraded source evidence cannot leak through uncited history', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    if (body.messages[0].content.includes('你是资料分析助手')) return analysis
    const prompt = body.messages.at(-1).content
    const label = prompt.match(/\[(\d+)\] SOURCE: 潮位计/)?.[1] ?? 1
    if (prompt.includes('测试未引用资料')) return `${unrelated} [${label}]`
    if (prompt.includes('测试原文回显')) return `${content} [${label}]`
    return `Evidence [${label}]`
  } })
  try {
    const { request, a, source, another, template } = await seed(app.core, provider)
    const job = await waitForJob(request, await request('POST', insights(a, source), { transformation_id: template.id }))
    assert.equal(job.status, 'completed', job.error)
    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    const ask = (message, source_context) => request('POST', '/api/chat', { session_id: session.id, message, source_context })
    const both = { [source.id]: 'full', [another.id]: 'full' }
    const { message } = await ask('测试未引用资料', both)
    assert.deepEqual(message.citations.map(c => c.source_id), [source.id])
    await ask('此处保留同样的资料上下文', both)
    assert(provider.calls.at(-1).body.messages.some(m => m.role === 'assistant' && m.content.includes(unrelated)))
    await ask('测试原文回显', { [source.id]: 'full', [another.id]: 'excluded' })
    assert(!JSON.stringify(provider.calls.at(-1).body).includes(unrelated))
    await request('DELETE', `/api/notebooks/${a.id}/sources/${another.id}`)
    await ask('改用洞见，再次核对', { [source.id]: 'insights' })
    const prompt = JSON.stringify(provider.calls.at(-1).body)
    assert(!prompt.includes(content) && !prompt.includes(unrelated) && !prompt.includes('测试原文回显'))
    assert.equal((await request('GET', `/api/sessions/${session.id}`)).messages.length, 8)
  } finally { await app.cleanup(); await provider.close() }
})

test('removing an uncited insight during generation keeps the existing snapshot but drops stale history', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const removedMarker = 'REMOVED_INSIGHT_792'
  let output = removedMarker
  const provider = await mockProvider({ reply: async body => {
    if (body.messages[0].content.includes('你是资料分析助手')) return output
    const prompt = body.messages.at(-1).content
    if (prompt.includes('等待模型响应再删除')) { entered.resolve(); await resume.promise }
    const label = prompt.match(/\[(\d+)\] INSIGHT: 潮位计 · 保留洞见/)?.[1]
    return `${prompt.includes(removedMarker) ? removedMarker : 'Current'} [${label}]`
  } })
  try {
    const { request, a, source, template } = await seed(app.core, provider)
    const url = insights(a, source)
    assert.equal((await waitForJob(request, await request('POST', url, { transformation_id: template.id }))).status, 'completed')
    const [removed] = await request('GET', url)
    output = 'KEEP_INSIGHT_180'
    const keepTemplate = await request('POST', '/api/transformations', { name: '保留洞见', prompt: '核对剩余内容。' })
    assert.equal((await waitForJob(request, await request('POST', url, { transformation_id: keepTemplate.id }))).status, 'completed')
    const session = await request('POST', '/api/sessions', { notebook_id: a.id })
    const ask = message => request('POST', '/api/chat', { session_id: session.id, message, source_context: { [source.id]: 'insights' } })
    const { message } = await ask('记录当前洞见证据')
    assert.match(message.content, /REMOVED_INSIGHT_792/)
    assert.deepEqual(message.citations.map(c => c.content), ['KEEP_INSIGHT_180'])
    const pending = assert.rejects(ask('等待模型响应再删除'), /范围|改变|更新/)
    await Promise.race([entered.promise, pending.then(() => { throw new Error('generation failed before the fixture received the prompt') })])
    try { await request('DELETE', `${url}/${removed.id}`) } finally { resume.resolve() }
    await pending
    const { messages } = await request('GET', `/api/sessions/${session.id}`)
    assert.equal(messages.length, 2)
    assert.deepEqual(messages[1].citations, message.citations)
    await ask('读取当前洞见')
    assert(!JSON.stringify(provider.calls.at(-1).body).includes(removedMarker))
  } finally { resume.resolve(); await app.cleanup(); await provider.close() }
})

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
    assert.equal(bundle.version, 17)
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
