import assert from 'node:assert/strict'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const marker = 'CALIBRATION-ONLY-81'
const other = 'PRIVATE-OTHER-92'

async function createNotes(core) {
  const request = (method, url, body) => core.request(method, url, body)
  const a = await request('POST', '/api/notebooks', { name: '海风记录' })
  const b = await request('POST', '/api/notebooks', { name: '独立记录' })
  const note = await request('POST', '/api/notes', { notebook_id: a.id, title: '潮汐校准', content: `${marker} 🧭 海风实验只保留通过校准的样本。` })
  const foreign = await request('POST', '/api/notes', { notebook_id: b.id, title: '潮汐校准', content: `${other} 🧭 海风实验对照。` })
  return { request, a, b, note, foreign }
}

test('open notebook search finds current notes by title and content, never another notebook', async () => {
  const app = await startCore()
  try {
    const { request, a, b, note, foreign } = await createNotes(app.core)
    const search = (notebook, query, fields = {}) => request('POST', '/api/search', { notebook_id: notebook.id, query, mode: 'text', source_ids: [], ...fields })
    assert.deepEqual((await search(a, marker)).results, [], 'existing source-only calls must stay source-only')
    for (const query of [marker, '潮汐校准']) {
      const result = await search(a, query, { include_notes: true })
      assert.deepEqual(result.results.map(item => [item.kind, item.note_id, item.note_title]), [['note', note.id, '潮汐校准']])
      assert.match(result.results[0].content, /海风实验/)
    }
    assert.deepEqual((await search(b, marker, { include_notes: true })).results, [])
    assert.deepEqual((await search(a, other, { include_notes: true })).results, [])
    assert.deepEqual((await search(a, marker, { include_notes: true, note_ids: [] })).results, [])
    await assert.rejects(search(a, marker, { include_notes: true, note_ids: [foreign.id] }), /笔记/)
    await request('PATCH', `/api/notes/${note.id}`, { title: '更正', content: 'AFTER-EDIT-32' })
    assert.deepEqual((await search(a, marker, { include_notes: true })).results, [])
    assert.equal((await search(a, 'AFTER-EDIT-32', { include_notes: true })).results[0].note_id, note.id)
    await request('DELETE', `/api/notes/${note.id}`)
    assert.deepEqual((await search(a, 'AFTER-EDIT-32', { include_notes: true })).results, [])
  } finally { await app.cleanup() }
})

const latest = body => body.messages.at(-1).content
const noteText = '海风实验只保留通过校准的样本。'

async function connect(request, provider, extra = {}) {
  await request('POST', '/api/providers', { name: 'Local fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true, ...extra })
}

test('chat only sends explicitly selected notebook notes and prevents unreferenced note text reappearing through history', async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => latest(body).includes(noteText) ? `${noteText} [1]` : '只使用本轮资料。 [1]' })
  try {
    const { request, a, note, foreign } = await createNotes(app.core)
    await connect(request, provider)
    const source = await request('POST', '/api/sources', { notebook_id: a.id, title: '公开记录', kind: 'text', content: '今天风速稳定。' })
    const session = await request('POST', '/api/sessions', { notebook_id: a.id, title: '研究会话' })
    const ask = (fields) => request('POST', '/api/chat', { session_id: session.id, message: '海风实验如何校准？', mode: 'context', ...fields })
    await assert.rejects(ask({ source_ids: [], note_ids: [foreign.id] }), /笔记/)
    await assert.rejects(ask({ source_ids: [], note_ids: [] }))
    assert.equal(provider.calls.length, 0)

    const result = await ask({ source_ids: [], note_ids: [note.id], mode: 'retrieval' })
    const citation = result.message.citations[0]
    assert.deepEqual([citation.kind, citation.note_id, citation.note_title, citation.page], ['note', note.id, note.title, null])
    assert.match(citation.content, /海风实验/)
    assert.match(latest(provider.calls.at(-1).body), /海风实验只保留通过校准的样本/)

    const mixed = await ask({ source_ids: [source.id], note_ids: [note.id] })
    assert.equal(mixed.message.citations[0].source_id, source.id, 'fixture cites the source even after seeing the note')
    const mixedPrompt = provider.calls.at(-1).body.messages
    assert(mixedPrompt.slice(0, -1).some(m => m.role === 'assistant' && m.content.includes(noteText)), 'unchanged selected note permits history')
    await ask({ source_ids: [source.id], note_ids: [] })
    assert(!JSON.stringify(provider.calls.at(-1).body).includes(noteText), 'exclude the note and any earlier turn that saw it, even if not cited')
    assert(!JSON.stringify(provider.calls).includes(other))
  } finally { await app.cleanup(); await provider.close() }
})

test('changed note revisions reject stale chat writes and preserve historical citation snapshots through v2 backup', async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const provider = await mockProvider({ reply: async body => {
    if (latest(body).includes('检查并发编辑')) { entered.resolve(); await release.promise }
    return '保留证据。 [1]'
  } })
  try {
    const { request, a, note } = await createNotes(app.core)
    await connect(request, provider)
    const session = await request('POST', '/api/sessions', { notebook_id: a.id, title: '历史快照' })
    const ask = message => request('POST', '/api/chat', { session_id: session.id, message, note_ids: [note.id], source_ids: [], mode: 'context' })
    await ask('保存旧版本')
    const inFlight = assert.rejects(ask('检查并发编辑'), /范围|改变|更新/)
    try {
      await Promise.race([entered.promise, inFlight.then(() => { throw new Error('generation failed before provider call') })])
      await request('PATCH', `/api/notes/${note.id}`, { title: '修订标题', content: '校准流程已经改变。' })
    } finally { release.resolve() }
    await inFlight
    assert.equal((await request('GET', `/api/sessions/${session.id}`)).messages.length, 2)
    await ask('读取当前版本')
    assert(!JSON.stringify(provider.calls.at(-1).body).includes(marker), 'edited note excludes older revision from later prompts')

    const restore = async (bundle) => {
      const nb = await request('POST', '/api/import', { bundle })
      const ws = await request('GET', `/api/notebooks/${nb.id}/workspace`)
      const history = await request('GET', `/api/sessions/${ws.sessions[0].id}`)
      return { notes: ws.notes, citation: history.messages[1].citations[0] }
    }
    const exportBundle = () => request('GET', `/api/notebooks/${a.id}/export`)
    const bundle = await exportBundle()
    assert.equal(bundle.version, 2)
    const restored = await restore(bundle)
    assert.equal(restored.citation.note_id, restored.notes[0].id)
    assert.notEqual(restored.citation.note_id, note.id)
    assert.equal(restored.citation.note_title, '潮汐校准')
    assert.match(restored.citation.content, /CALIBRATION-ONLY-81/)
    const corrupt = structuredClone(bundle)
    corrupt.sessions[0].messages[1].citations[0].content = '被改写的快照'
    const before = (await request('GET', '/api/notebooks')).length
    await assert.rejects(request('POST', '/api/import', { bundle: corrupt }), /引用/)
    assert.equal((await request('GET', '/api/notebooks')).length, before, 'bad snapshot rolls back entire import')
    await request('DELETE', `/api/notes/${note.id}`)
    const orphan = await restore(await exportBundle())
    assert.equal(orphan.citation.note_id, null)
    assert.match(orphan.citation.content, /CALIBRATION-ONLY-81/)
    assert.deepEqual(orphan.notes, [])
  } finally { release.resolve(); await app.cleanup(); await provider.close() }
})

test('editing a note during hybrid ranking aborts before stale evidence reaches the chat provider', { timeout: 15000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const question = '海风实验：等待检索排序'
  const provider = await mockProvider({
    reply: () => `${noteText} [1]`,
    beforeEmbed: async body => { if (body.input[0] === question) { entered.resolve(); await release.promise } },
  })
  try {
    const { request, a, note } = await createNotes(app.core)
    await connect(request, provider, { embedding_model: 'fixture-embed' })
    const source = await request('POST', '/api/sources', { notebook_id: a.id, title: '潮位观测', content: '今天风速稳定。' })
    let job = await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: a.id })
    for (let i = 0; i < 100 && ['queued', 'running'].includes(job.status); i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      job = await request('GET', `/api/jobs/${job.id}`)
    }
    assert.equal(job.status, 'completed', job.error)
    const session = await request('POST', '/api/sessions', { notebook_id: a.id, title: '排序范围' })
    const ask = (message, mode) => request('POST', '/api/chat', { session_id: session.id, message, mode, source_ids: [source.id], note_ids: [note.id] })
    await ask('记录旧证据', 'context')
    const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions')).length
    const count = chatCalls()
    const pending = ask(question, 'retrieval').then(() => null, error => error)
    await Promise.race([entered.promise, pending.then(error => { throw new Error('query did not enter embedding', { cause: error }) })])
    await request('PATCH', `/api/notes/${note.id}`, { content: '更新后的校准记录。' })
    release.resolve()
    assert.match((await pending)?.message ?? '', /范围|改变|更新/)
    assert.equal(chatCalls(), count, 'no stale evidence or prior turn should be sent after ranking')
    assert.equal((await request('GET', `/api/sessions/${session.id}`)).messages.length, 2)
  } finally { release.resolve(); await app.cleanup(); await provider.close() }
})

test('v2 backup round-trips a valid turn with more than 200 note citations', { timeout: 20000 }, async () => {
  const app = await startCore()
  const size = 201
  const provider = await mockProvider({ reply: () => Array.from({ length: size }, (_, i) => `[${i + 1}]`).join('') })
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    // This test deliberately exercises a very large context: 201 citations must
    // all round-trip. T06-A makes the window an explicit budget, so give this
    // provider a window large enough for the whole evidence set instead of
    // weakening the assertion.
    await connect(request, provider, { source_chat_context_tokens: 65536 })
    // Seed through the native bulk import transaction. The boundary under test is
    // citation round-tripping, not 201 separate durable commits on the CI disk.
    const a = await request('POST', '/api/import', { bundle: {
      format: 'open-notebook-rs', version: 2, notebook: { name: '密集引用' }, sources: [], sessions: [],
      notes: Array.from({ length: size }, (_, i) => ({ id: `seed-${i}`, title: `笔记 ${i + 1}`, content: '观测证据', kind: 'manual' })),
    } })
    const original = await request('GET', `/api/notebooks/${a.id}/workspace`)
    const ids = original.notes.map(note => note.id)
    assert.equal(new Set(ids).size, size)
    const session = await request('POST', '/api/sessions', { notebook_id: a.id, title: '证据汇总' })
    const result = await request('POST', '/api/chat', { session_id: session.id, message: '逐条引用观测', mode: 'context', source_ids: [], note_ids: ids })
    assert.equal(result.message.citations.length, size)
    const bundle = await request('GET', `/api/notebooks/${a.id}/export`)
    assert.equal(bundle.version, 2)
    const restored = await request('POST', '/api/import', { bundle })
    const ws = await request('GET', `/api/notebooks/${restored.id}/workspace`)
    const history = await request('GET', `/api/sessions/${ws.sessions[0].id}`)
    const reloaded = history.messages[1].citations
    assert.equal(reloaded.length, size)
    const newIds = new Set(ws.notes.map(note => note.id))
    assert.equal(newIds.size, size)
    assert(ids.every(id => !newIds.has(id)))
    assert(reloaded.every(citation => newIds.has(citation.note_id) && citation.content === '观测证据'))
  } finally { await app.cleanup(); await provider.close() }
})
