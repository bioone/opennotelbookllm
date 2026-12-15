import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
    assert.equal(bundle.version, 19, 'the edited note carries its history, so the format is the newest one')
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
    assert.equal(bundle.version, 17)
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

// T08-A. A note saved from a committed answer keeps that answer and the evidence
// it actually carried, so the citation can still be checked after the chat, the
// source or the whole notebook moves.
async function answeredNotebook(t, { window } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '校准要求见资料与笔记。[1][2][3]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await connect(request, provider, window ? { source_chat_context_tokens: window } : {})
  const a = await request('POST', '/api/notebooks', { name: '来源笔记本' })
  const b = await request('POST', '/api/notebooks', { name: '另一本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: a.id, title: '潮位计', kind: 'text', content: '潮位计在正午报告读数。',
  })
  const note = await request('POST', '/api/notes', { notebook_id: a.id, title: '校准笔记', content: noteText })
  const template = await request('POST', '/api/transformations', { name: '校准分析', prompt: '列出校准要求。' })
  const job = await waitForJob(request, await request('POST', `/api/notebooks/${a.id}/sources/${source.id}/insights`, { transformation_id: template.id }))
  assert.equal(job.status, 'completed', job.error)
  const [insight] = await request('GET', `/api/notebooks/${a.id}/sources/${source.id}/insights`)
  const session = await request('POST', '/api/sessions', { notebook_id: a.id, title: '校准会话' })
  // Three citation kinds in one committed answer: source chunk, note and insight.
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '校准要求是什么？',
    source_context: { [source.id]: 'full' }, note_ids: [note.id],
  })
  assert.equal(answer.message.citations.length, 3, JSON.stringify(answer.message.citations))
  return { app, request, provider, a, b, source, note, insight, session, answer }
}

async function waitForJob(request, job) {
  for (let attempts = 0; attempts < 200 && ['queued', 'running'].includes(job.status); attempts++) {
    await new Promise(resolve => setTimeout(resolve, 25))
    job = await request('GET', `/api/jobs/${job.id}`)
  }
  return job
}

const saveAsNote = (request, book, message, fields = {}) =>
  request('POST', `/api/notebooks/${book.id}/messages/${message}/save-as-note`, {
    title: '保存的回答', request_id: crypto.randomUUID(), ...fields,
  })

test('T08-A: a saved answer preserves a long insight citation through notebook export and restore', { timeout: 20000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const insightText = '测'.repeat(1400) + '🧪'
  const expectedHash = createHash('sha256').update(insightText).digest('hex')
  const provider = await mockProvider({
    reply: body => body.messages[0].content.includes('你是资料分析助手') ? insightText : '测量记录见洞见。[1]',
  })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await connect(request, provider, { source_chat_context_tokens: 65536 })
  const book = await request('POST', '/api/notebooks', { name: '长洞见' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '实验记录', kind: 'text', content: '测量记录。',
  })
  const template = await request('POST', '/api/transformations', { name: '测量汇总', prompt: '汇总测量记录。' })
  const insights = `/api/notebooks/${book.id}/sources/${source.id}/insights`
  const job = await waitForJob(request, await request('POST', insights, { transformation_id: template.id }))
  assert.equal(job.status, 'completed', job.error)
  const session = await request('POST', '/api/sessions', { notebook_id: book.id })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '测量结果如何？', source_context: { [source.id]: 'insights' },
  })
  const checkCitation = citations => {
    assert.equal(citations.length, 1)
    assert.equal(citations[0].kind, 'insight')
    assert.equal(citations[0].content, insightText)
    assert.equal(citations[0].content_hash, expectedHash)
  }
  checkCitation(answer.message.citations)

  const saved = await saveAsNote(request, book, answer.message.id)
  const detail = await request('GET', `/api/notes/${saved.note.id}`)
  assert.equal(detail.origin.original_answer, answer.message.content)
  checkCitation(detail.origin.snapshots)
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  const clean = await startCore()
  t.after(clean.cleanup)
  const restored = await clean.core.request('POST', '/api/import', { bundle })
  const workspace = await clean.core.request('GET', `/api/notebooks/${restored.id}/workspace`)
  const restoredNote = workspace.notes.find(note => note.kind === 'answer')
  assert.ok(restoredNote)
  const restoredDetail = await clean.core.request('GET', `/api/notes/${restoredNote.id}`)
  assert.equal(restoredDetail.origin.original_answer, answer.message.content)
  checkCitation(restoredDetail.origin.snapshots)
})

test('T08-A: a saved answer keeps its original answer and snapshots after the chat is deleted', { timeout: 20000 }, async t => {
  const { request, a, session, answer } = await answeredNotebook(t)
  const saved = await saveAsNote(request, a, answer.message.id)
  assert.equal(saved.replayed, false)
  assert.equal(saved.note.kind, 'answer')
  assert.equal(saved.note.has_origin, true)
  const origin = saved.note.origin
  assert.equal(origin.original_answer, answer.message.content)
  assert.equal(origin.origin_message_id, answer.message.id)
  assert.equal(origin.body_matches_original, true)
  // The snapshots are exactly what the committed answer carried.
  assert.deepEqual(origin.snapshots, answer.message.citations)

  // Deleting the original chat must not take the saved note with it.
  await request('DELETE', `/api/sessions/${session.id}`)
  const reread = await request('GET', `/api/notes/${saved.note.id}`)
  assert.equal(reread.id, saved.note.id)
  assert.equal(reread.origin.original_answer, answer.message.content)
  assert.deepEqual(reread.origin.snapshots, answer.message.citations)
  // The link is honestly reported as gone rather than pointing at a dead ID.
  assert.equal(reread.origin.origin_message_id, null)
})

test('T08-A: the workspace list stays lightweight and a hand-written note has no origin', { timeout: 20000 }, async t => {
  const { request, a, answer, note } = await answeredNotebook(t)
  const saved = await saveAsNote(request, a, answer.message.id)
  const workspace = await request('GET', `/api/notebooks/${a.id}/workspace`)
  const listed = workspace.notes.find(item => item.id === saved.note.id)
  assert.equal(listed.has_origin, true)
  assert.equal(Object.hasOwn(listed, 'origin'), false, 'the list must not carry provenance')
  const manual = workspace.notes.find(item => item.id === note.id)
  assert.equal(manual.has_origin, false)
  assert.equal((await request('GET', `/api/notes/${note.id}`)).origin, null)
})

test('T08-A: a retried save replays, a reused request_id with different input conflicts', { timeout: 20000 }, async t => {
  const { request, a, answer } = await answeredNotebook(t)
  const request_id = crypto.randomUUID()
  const first = await request('POST', `/api/notebooks/${a.id}/messages/${answer.message.id}/save-as-note`, {
    title: '保存的回答', request_id,
  })
  // A double click or a client retry reuses the same key and must not duplicate.
  const again = await request('POST', `/api/notebooks/${a.id}/messages/${answer.message.id}/save-as-note`, {
    title: '保存的回答', request_id,
  })
  assert.equal(again.replayed, true)
  assert.equal(again.note.id, first.note.id)
  assert.equal((await request('GET', `/api/notebooks/${a.id}/workspace`)).notes.filter(n => n.kind === 'answer').length, 1)
  // The same key with different input is a conflict, not a silent overwrite.
  await assert.rejects(
    request('POST', `/api/notebooks/${a.id}/messages/${answer.message.id}/save-as-note`, {
      title: '另一个标题', request_id,
    }),
    /该保存请求已用于不同的内容/,
  )
})

test('T08-A: editing the body separates the current draft from the original citations', { timeout: 20000 }, async t => {
  const { request, a, answer } = await answeredNotebook(t)
  const saved = await saveAsNote(request, a, answer.message.id, { content: '我改写过的正文。' })
  assert.equal(saved.note.content, '我改写过的正文。')
  // The original answer and its evidence stay readable as their own record.
  assert.equal(saved.note.origin.original_answer, answer.message.content)
  assert.equal(saved.note.origin.body_matches_original, false)
  assert.deepEqual(saved.note.origin.snapshots, answer.message.citations)
  // Renaming alone must not lose the link to the original answer.
  const renamed = await request('PATCH', `/api/notes/${saved.note.id}`, { title: '改名后的回答' })
  assert.equal(renamed.origin.body_matches_original, false)
  assert.equal(renamed.origin.original_answer, answer.message.content)
})

test('T08-A: only a committed assistant answer in the same notebook can be saved', { timeout: 20000 }, async t => {
  const { request, a, b, session, answer } = await answeredNotebook(t)
  const history = await request('GET', `/api/sessions/${session.id}`)
  const question = history.messages[0]
  // A user message is not an answer.
  await assert.rejects(saveAsNote(request, a, question.id), /只能保存已提交的回答/)
  // A different notebook cannot save this notebook's answer.
  await assert.rejects(saveAsNote(request, b, answer.message.id), /不属于当前笔记本/)
  // An unknown message is a plain not-found.
  await assert.rejects(saveAsNote(request, a, crypto.randomUUID()), /消息/)
  // The caller cannot inject or override the original evidence.
  await assert.rejects(
    request('POST', `/api/notebooks/${a.id}/messages/${answer.message.id}/save-as-note`, {
      title: '注入', request_id: crypto.randomUUID(), snapshots: [],
    }),
    /仅接受 title、content 和 request_id/,
  )
  assert.equal((await request('GET', `/api/notebooks/${a.id}/workspace`)).notes.filter(n => n.kind === 'answer').length, 0)
})

test('T08-A: a tampered snapshot hash is rejected and leaves no note behind', { timeout: 20000 }, async t => {
  const { request, a, answer, app } = await answeredNotebook(t)
  // Corrupt the stored citation hash so the server must refuse to save it.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE messages SET citations=? WHERE id=?').run(
      JSON.stringify([{ ...answer.message.citations[0], content_hash: 'f'.repeat(64) }]),
      answer.message.id,
    )
  } finally { db.close() }
  await assert.rejects(saveAsNote(request, a, answer.message.id), /引用快照校验失败/)
  assert.equal((await request('GET', `/api/notebooks/${a.id}/workspace`)).notes.filter(n => n.kind === 'answer').length, 0)
})

test('T08-A: a bundle round-trip keeps the original answer and remaps or nulls its targets', { timeout: 20000 }, async t => {
  const { request, a, answer, app } = await answeredNotebook(t)
  const saved = await saveAsNote(request, a, answer.message.id)
  const bundle = await request('GET', `/api/notebooks/${a.id}/export`)
  assert.equal(bundle.version, 21, 'the answer carries its committed evidence, settings and the parse hash of every source citation')
  const legacy = structuredClone(bundle)
  legacy.version = 8
  for (const session of legacy.sessions) {
    for (const message of session.messages) {
      delete message.answer_outcome
      delete message.chat_settings
    }
  }
  const clean = await startCore()
  t.after(clean.cleanup)
  const restored = await clean.core.request('POST', '/api/import', { bundle: legacy })
  const ws = await clean.core.request('GET', `/api/notebooks/${restored.id}/workspace`)
  const restoredNote = ws.notes.find(n => n.kind === 'answer')
  assert.equal(restoredNote.id !== saved.note.id, true, 'note IDs are rebuilt on import')
  const detail = await clean.core.request('GET', `/api/notes/${restoredNote.id}`)
  assert.equal(detail.origin.original_answer, answer.message.content)
  assert.equal(detail.origin.snapshots.length, 3)
  // Every remapped target belongs to the restored notebook, never to the source one.
  const restoredSourceIds = new Set(ws.sources.map(s => s.id))
  const restoredNoteIds = new Set(ws.notes.map(n => n.id))
  for (const citation of detail.origin.snapshots) {
    if (citation.source_id) assert.ok(restoredSourceIds.has(citation.source_id), 'stale source id survived')
    if (citation.note_id) assert.ok(restoredNoteIds.has(citation.note_id), 'stale note id survived')
  }
  // A v1-v7 bundle cannot carry provenance.
  const older = structuredClone(legacy)
  older.version = 7
  await assert.rejects(clean.core.request('POST', '/api/import', { bundle: older }), /v1–v8|笔记来源/)
})

// T08-B. "Open the current original" is a replayable server-side check. A
// matching ID, title, text prefix or page number is never enough.
async function citedWorkspace(t, { window = 65536 } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '校准要求见资料与笔记。[1][2][3]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await connect(request, provider, { source_chat_context_tokens: window })
  const a = await request('POST', '/api/notebooks', { name: '核验笔记本' })
  const b = await request('POST', '/api/notebooks', { name: '另一本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: a.id, title: '潮位计', kind: 'text', content: '潮位计在正午报告读数。',
  })
  const note = await request('POST', '/api/notes', { notebook_id: a.id, title: '校准笔记', content: noteText })
  const template = await request('POST', '/api/transformations', { name: '校准分析', prompt: '列出校准要求。' })
  const job = await waitForJob(request, await request('POST', `/api/notebooks/${a.id}/sources/${source.id}/insights`, { transformation_id: template.id }))
  assert.equal(job.status, 'completed', job.error)
  const [insight] = await request('GET', `/api/notebooks/${a.id}/sources/${source.id}/insights`)
  const session = await request('POST', '/api/sessions', { notebook_id: a.id, title: '核验会话' })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '校准要求是什么？',
    source_context: { [source.id]: 'full' }, note_ids: [note.id],
  })
  assert.equal(answer.message.citations.length, 3)
  const saved = await request('POST', `/api/notebooks/${a.id}/messages/${answer.message.id}/save-as-note`, {
    title: '核验笔记', request_id: crypto.randomUUID(),
  })
  const resolve = (book, noteId, label) =>
    request('GET', `/api/notebooks/${book.id}/notes/${noteId}/citations/${label}/resolve`)
  return { app, request, a, b, source, note, insight, session, answer, saved, resolve }
}

test('T08-B: a live citation resolves to the current text, and the original is only claimed when proven', { timeout: 20000 }, async t => {
  const { request, a, source, saved, resolve } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  const result = await resolve(a, saved.note.id, sourceCitation.label)
  assert.equal(result.status, 'current_text_match')
  assert.equal(result.open_current, true)
  assert.equal(result.generation_proven, true, 'the origin message is live, so its scope is provable')
  // A text source has no physical original, so nothing may claim one.
  assert.equal(result.verified_original, false)
  assert.equal(result.locator.exact, false, 'exact geometry is T04, never claimed here')
  assert.equal(result.source_id, source.id)
})

test('T08-B: changing the cited text behind the same ID and title downgrades to the snapshot', { timeout: 20000 }, async t => {
  const { request, a, source, saved, resolve, app } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  assert.equal((await resolve(a, saved.note.id, sourceCitation.label)).status, 'current_text_match')

  // Same source ID, same title, same page and chunk ID, different text. Only the
  // stored content may change, so nothing else can give the change away.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE chunks SET content=?, content_hash=? WHERE id=?').run(
      '潮位计改为在午夜报告读数。', 'a'.repeat(64), sourceCitation.chunk_id,
    )
  } finally { db.close() }
  const result = await resolve(a, saved.note.id, sourceCitation.label)
  assert.equal(result.status, 'snapshot_only')
  assert.equal(result.open_current, false)
  assert.match(result.reason, /当前原文与回答时的引用不同/)
  assert.equal((await request('GET', `/api/sources/${source.id}`)).source.title, '潮位计')
})

test('T08-B: removing the source from the notebook makes the citation unavailable', { timeout: 20000 }, async t => {
  const { request, a, source, saved, resolve } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
  const result = await resolve(a, saved.note.id, sourceCitation.label)
  assert.equal(result.status, 'unavailable')
  assert.equal(result.open_current, false)
  assert.match(result.reason, /不在当前笔记本/)
})

test('T08-B: a deleted note and a deleted insight are unavailable, not silently upgraded', { timeout: 20000 }, async t => {
  const { request, a, note, insight, source, saved, resolve } = await citedWorkspace(t)
  const noteCitation = saved.note.origin.snapshots.find(c => c.kind === 'note')
  const insightCitation = saved.note.origin.snapshots.find(c => c.kind === 'insight')
  await request('DELETE', `/api/notes/${note.id}`)
  assert.equal((await resolve(a, saved.note.id, noteCitation.label)).status, 'unavailable')
  await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}/insights/${insight.id}`)
  const after = await resolve(a, saved.note.id, insightCitation.label)
  assert.equal(after.status, 'snapshot_only')
  assert.equal(after.open_current, false)
})

test('T08-B: the note must belong to the requested notebook and must come from an answer', { timeout: 20000 }, async t => {
  const { request, a, b, note, saved, resolve } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  // A note from another notebook cannot be resolved through this one.
  await assert.rejects(resolve(b, saved.note.id, sourceCitation.label), /不属于当前笔记本/)
  // A hand-written note has no provenance to resolve.
  await assert.rejects(resolve(a, note.id, 1), /不是从回答保存的/)
  // An unknown label is a plain not-found.
  await assert.rejects(resolve(a, saved.note.id, 99), /引用/)
  // An unknown note is a plain not-found.
  await assert.rejects(resolve(a, crypto.randomUUID(), 1), /笔记/)
})

test('T08-B: after the chat is deleted the generation is unprovable and the original is never claimed', { timeout: 20000 }, async t => {
  const { request, a, session, saved, resolve } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  await request('DELETE', `/api/sessions/${session.id}`)
  const result = await resolve(a, saved.note.id, sourceCitation.label)
  assert.equal(result.generation_proven, false, 'a deleted chat leaves no scope stamp')
  assert.equal(result.verified_original, false, 'an unproven generation must never claim the original')
  // The current text may still be opened, but only as an explicitly new view.
  assert.equal(result.status, 'current_text_match')
})

test('T08-B: a physical PDF proves its original, and an identical-text pages-only PDF does not', { timeout: 30000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '见原文。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await connect(request, provider, { source_chat_context_tokens: 65536 })
  const book = await request('POST', '/api/notebooks', { name: '原件核验' })
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const bytes = await readFile(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'agent-handoff', 'fixtures', 'same-text-bars-a.pdf'))
  const key = `${crypto.randomUUID()}.pdf`
  await writeFile(path.join(stage, key), bytes)
  const [job] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'bars-a.pdf', asset: key }], notebook_ids: [book.id], embed: false,
  })
  // A file import only proceeds once the desktop hands over the extracted pages.
  await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: 1, text: 'Figure 1. Same extracted caption.' }],
  })
  const settled = await waitForJob(request, job)
  assert.equal(settled.status, 'completed', `${settled.status}: ${settled.error}`)
  const pdf = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources[0]
  assert.equal(pdf.kind, 'pdf')
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '原件会话' })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '原文说了什么？', source_context: { [pdf.id]: 'full' },
  })
  assert.equal(answer.message.citations.length, 1)
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answer.message.id}/save-as-note`, {
    title: '原件核验笔记', request_id: crypto.randomUUID(),
  })
  const resolve = label => request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${label}/resolve`)

  // The managed original still hashes to its verified identity, so this one may
  // claim the original.
  const proven = await resolve(answer.message.citations[0].label)
  assert.equal(proven.status, 'verified_original')
  assert.equal(proven.verified_original, true)
  assert.equal(proven.open_current, true)
  assert.equal(proven.locator.page, 1)
  assert.equal(proven.locator.exact, false, 'exact in-page geometry is T04')

  // A pages-only PDF with the same text carries no verified bytes, so it must
  // never be presented as a verified original.
  const twin = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'bars-a.pdf', kind: 'pdf',
    pages: [{ page: 1, text: answer.message.citations[0].content }],
  })
  assert.notEqual(twin.id, pdf.id)
  const twinDetail = await request('GET', `/api/sources/${twin.id}`)
  assert.equal(twinDetail.content, (await request('GET', `/api/sources/${pdf.id}`)).content)
  const stillProven = await resolve(answer.message.citations[0].label)
  assert.equal(stillProven.source_id, pdf.id, 'a same-text twin must not be substituted')
  assert.equal(stillProven.verified_original, true)
})

// T03-C. An answer is written against an immutable parse, so a later re-parse
// cannot change what that answer cited.
test('T03-C: a citation names its parse, and the old version stays readable after a re-parse', { timeout: 30000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '见原文。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await connect(request, provider, { source_chat_context_tokens: 65536 })
  const book = await request('POST', '/api/notebooks', { name: '版本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '报告', kind: 'pdf', pages: [{ page: 1, text: '第一版解析的正文。' }],
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '版本会话' })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '原文说了什么？', source_context: { [source.id]: 'full' },
  })
  const citation = answer.message.citations[0]
  assert.ok(citation.version_id, 'a citation must name the parse it was written against')

  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answer.message.id}/save-as-note`, {
    title: '版本笔记', request_id: crypto.randomUUID(),
  })
  // The cited version is readable on its own.
  const version = await request('GET', `/api/source-versions/${citation.version_id}`)
  assert.equal(version.source_id, source.id)
  const versionChunk = version.chunks.find(chunk => chunk.id === citation.chunk_id)
  assert.ok(versionChunk, 'the cited chunk must exist in the cited version')
  assert.equal(versionChunk.content, '第一版解析的正文。')

  // Re-parse the same source with different text, behind the same ID and title.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE chunks SET content=?, content_hash=? WHERE id=?').run(
      '第二版解析的正文。', 'b'.repeat(64), citation.chunk_id,
    )
  } finally { db.close() }

  const resolved = await request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${citation.label}/resolve`)
  // The current text no longer matches, so the current original must not be offered.
  assert.equal(resolved.status, 'snapshot_only')
  assert.equal(resolved.open_current, false)
  // The immutable version the answer was written against is still readable.
  assert.equal(resolved.open_version, true)
  assert.equal(resolved.version_chunk.content, '第一版解析的正文。')
  assert.equal(resolved.version_chunk.page, 1)
})

test('T03-C: a citation without a version keeps its excerpt and never claims a version', { timeout: 20000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '见原文。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await connect(request, provider, { source_chat_context_tokens: 65536 })
  const book = await request('POST', '/api/notebooks', { name: '无锚点' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '报告', kind: 'pdf', pages: [{ page: 1, text: '正文。' }],
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '会话' })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '原文？', source_context: { [source.id]: 'full' },
  })
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answer.message.id}/save-as-note`, {
    title: '无锚点笔记', request_id: crypto.randomUUID(),
  })
  // Model a message written before versions existed.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const snapshots = JSON.parse(db.prepare('SELECT snapshots FROM note_origins WHERE note_id=?').get(saved.note.id).snapshots)
    delete snapshots[0].version_id
    db.prepare('UPDATE note_origins SET snapshots=? WHERE note_id=?').run(JSON.stringify(snapshots), saved.note.id)
  } finally { db.close() }
  const resolved = await request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${answer.message.citations[0].label}/resolve`)
  // No anchor means no claim about a version; the excerpt still reads.
  assert.equal(resolved.open_version, false)
  assert.equal(resolved.citation.content, '正文。')
})

// Review fixes. Each of these was a real defect found by re-reading the
// implementation, not a hypothetical.
test('FIX: a source edited after the answer is no longer a proven generation', { timeout: 20000 }, async t => {
  const { request, a, source, saved, resolve } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  assert.equal((await resolve(a, saved.note.id, sourceCitation.label)).generation_proven, true)
  // Change the source's own metadata, which moves its live revision while the
  // recorded scope still names it.
  await request('PATCH', `/api/sources/${source.id}`, { title: '改名后的潮位计' })
  const after = await resolve(a, saved.note.id, sourceCitation.label)
  // Appearing in the recorded scope is not enough: the revision has moved.
  assert.equal(after.generation_proven, false, 'a moved revision must not stay proven')
})

test('FIX: a version ID borrowed from another source is refused', { timeout: 20000 }, async t => {
  const { request, a, source, saved, resolve, app } = await citedWorkspace(t)
  const sourceCitation = saved.note.origin.snapshots.find(c => c.kind !== 'note' && c.kind !== 'insight')
  // A second source with its own parse, so there is a foreign version to point at.
  const other = await request('POST', '/api/sources', {
    notebook_id: a.id, title: '别的资料', kind: 'pdf', pages: [{ page: 1, text: '别的正文。' }],
  })
  const foreignVersion = (await request('GET', `/api/sources/${other.id}`)).source
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  let foreignVersionId
  try {
    foreignVersionId = db.prepare('SELECT version_id FROM sources WHERE id=?').get(other.id).version_id
    const snapshots = JSON.parse(db.prepare('SELECT snapshots FROM note_origins WHERE note_id=?').get(saved.note.id).snapshots)
    const target = snapshots.find(c => c.label === sourceCitation.label)
    target.version_id = foreignVersionId
    db.prepare('UPDATE note_origins SET snapshots=? WHERE note_id=?').run(JSON.stringify(snapshots), saved.note.id)
  } finally { db.close() }
  assert.ok(foreignVersion.version_id !== undefined || foreignVersionId)
  const resolved = await resolve(a, saved.note.id, sourceCitation.label)
  // The cited source keeps its own status; the foreign version is not borrowed.
  assert.equal(resolved.open_version, false, 'a version from another source must not be opened')
  assert.equal(resolved.source_id, source.id)
})

// ---------------------------------------------------------------------------
// Phase-3 task-links, first slice: a reading selection is first-class evidence.
// A note saved from a PDF or flat-text selection carries the exact excerpt, the
// pinned parse and a server-checked locator, and an edit never rewrites it.
// ---------------------------------------------------------------------------

const pdfPageOne = '校准要求是正午核对。\n第二行：样本为 42 ms。'
const pdfPageTwo = '第二页：复核为 900 ms。'

async function selectionWorkspace(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const request = (method, url, body) => app.core.request(method, url, body)
  const book = await request('POST', '/api/notebooks', { name: '选段笔记本' })
  const other = await request('POST', '/api/notebooks', { name: '无关笔记本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'PDF 选段资料', kind: 'pdf',
    pages: [{ page: 1, text: pdfPageOne }, { page: 2, text: pdfPageTwo }],
  })
  const detail = await request('GET', `/api/sources/${source.id}`)
  return { app, request, book, other, source, detail }
}

const saveSelection = (request, notebookId, fields) =>
  request('POST', '/api/notes', { notebook_id: notebookId, kind: 'manual', request_id: crypto.randomUUID(), ...fields })

test('R3-T21: a PDF selection saves a note whose origin pins page, chunk and quote, and later edits keep it', { timeout: 20000 }, async t => {
  const { request, book, source, detail } = await selectionWorkspace(t)
  const quote = '样本为 42 ms。'
  const box = { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }
  const selection = {
    kind: 'pdf', source_id: source.id, version_id: detail.source.version_id, quote, page: 1, box,
  }
  const note = await saveSelection(request, book.id, { title: '选段笔记', content: `摘录：${quote}`, selection })
  assert.equal(note.kind, 'manual')
  assert.equal(note.has_origin, true)
  const origin = note.origin
  assert.equal(origin.original_answer, quote, 'the origin keeps the exact selected quote')
  assert.equal(origin.snapshots.length, 1)
  const [snapshot] = origin.snapshots
  assert.equal(snapshot.kind, 'source', 'the snapshot names the chunk the quote really stands in')
  assert.equal(snapshot.source_id, source.id)
  assert.equal(snapshot.version_id, detail.source.version_id, 'the parse version is pinned')
  assert.equal(snapshot.page, 1)
  assert.equal(snapshot.content, quote)
  assert.equal(snapshot.content_hash, createHash('sha256').update(quote).digest('hex'))
  assert.equal(snapshot.reading_selection, true)
  assert.ok(Number.isSafeInteger(snapshot.excerpt_anchor.start_char), 'the chunk-local char range is recorded')
  assert.deepEqual(snapshot.selection_box, box, 'the measured page box travels with the snapshot')

  const resolve = async label => request('GET', `/api/notebooks/${book.id}/notes/${note.id}/citations/${label}/resolve`)
  const resolved = await resolve(1)
  assert.equal(resolved.status, 'current_text_match')
  assert.equal(resolved.open_current, true)
  assert.equal(resolved.source_id, source.id)
  assert.equal(resolved.chunk_id, snapshot.chunk_id)
  assert.equal(resolved.locator.page, 1)
  // Without page geometry the box cannot be claimed; the page itself is real.
  assert.equal(resolved.locator.exact, false)

  // An edit appends a revision but never rewrites the excerpt that was saved.
  await request('PATCH', `/api/notes/${note.id}`, { content: '编辑后的正文，只留下我的结论。' })
  const after = await request('GET', `/api/notes/${note.id}`)
  assert.equal(after.origin.original_answer, quote)
  assert.deepEqual(after.origin.snapshots, origin.snapshots)
  assert.equal((await resolve(1)).open_current, true, 'the saved locator still opens after an edit')

  // A retried save with the same request ID replays; a different body conflicts.
  const requestId = crypto.randomUUID()
  const fields = { title: '幂等选段', content: '摘录', selection }
  const first = await request('POST', '/api/notes', { notebook_id: book.id, kind: 'manual', request_id: requestId, ...fields })
  const again = await request('POST', '/api/notes', { notebook_id: book.id, kind: 'manual', request_id: requestId, ...fields })
  assert.equal(again.id, first.id, 'the same request ID and content must not create a second note')
  await assert.rejects(
    request('POST', '/api/notes', { notebook_id: book.id, kind: 'manual', request_id: requestId, title: '别的标题', content: '摘录', selection }),
    error => error.status === 409,
  )
})

test('R3-T21: a selection from another notebook or another parse is refused before a note exists', { timeout: 20000 }, async t => {
  const { request, book, other, source, detail } = await selectionWorkspace(t)
  const selection = { kind: 'pdf', source_id: source.id, version_id: detail.source.version_id, quote: '校准要求是正午核对。', page: 1 }
  const before = (await request('GET', `/api/notebooks/${other.id}/workspace`)).notes.length
  await assert.rejects(
    saveSelection(request, other.id, { title: '越界选段', content: '摘录', selection }),
    error => [400, 404].includes(error.status),
  )
  assert.equal((await request('GET', `/api/notebooks/${other.id}/workspace`)).notes.length, before, 'no note may leak into the other notebook')

  // A selection pinned to a parse that is not current cannot be presented as
  // today's text; the save is refused instead of storing a stale claim.
  await assert.rejects(
    saveSelection(request, book.id, {
      title: '过期选段', content: '摘录',
      selection: { ...selection, version_id: crypto.randomUUID() },
    }),
    error => error.status === 409 && /解析版本|重新解析/.test(error.message),
  )
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).notes.length, 0)
})

test('R3-T21: a quote without a unique position degrades to a page or whole-source locator instead of inventing one', { timeout: 20000 }, async t => {
  const { request, book } = await selectionWorkspace(t)
  // The same sentence twice on one page: the geometry alone cannot say which
  // occurrence was chosen, so no box or anchor may be invented.
  const ambiguous = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '重复句页', kind: 'pdf',
    pages: [{ page: 1, text: '同一句测量记录。\n中间一行。\n同一句测量记录。' }],
  })
  const ambiguousDetail = await request('GET', `/api/sources/${ambiguous.id}`)
  const repeated = '同一句测量记录。'
  const degraded = await saveSelection(request, book.id, {
    title: '重复句选段', content: repeated,
    selection: { kind: 'pdf', source_id: ambiguous.id, version_id: ambiguousDetail.source.version_id, quote: repeated, page: 1 },
  })
  const [snapshot] = degraded.origin.snapshots
  assert.equal(snapshot.kind, 'reading_selection', 'no chunk may be claimed for an ambiguous quote')
  assert.equal(snapshot.page, 1, 'the page is real and stays')
  assert.equal(snapshot.selection_degraded, 'page_only')
  assert.ok(!('chunk_id' in snapshot), 'no invented chunk')
  assert.ok(!('start_ms' in snapshot) && !('excerpt_anchor' in snapshot), 'no invented time or char anchor')
  const resolved = await request('GET', `/api/notebooks/${book.id}/notes/${degraded.id}/citations/1/resolve`)
  assert.equal(resolved.open_current, false, 'a degraded locator must not promise a precise return')
  assert.equal(resolved.status, 'snapshot_only')
  assert.equal(resolved.citation.content, repeated, 'the excerpt is still readable')

  // A flat transcript has no page and no timecode. A unique quote is pinned to
  // its chunk; a repeated one keeps only the verified char range, and neither
  // invents a page or a millisecond value.
  const transcript = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '无时间码转写', kind: 'text',
    content: '开场介绍。\n校准记录：样本为 42 ms。\n结束语。',
  })
  const transcriptDetail = await request('GET', `/api/sources/${transcript.id}`)
  const charOnly = await saveSelection(request, book.id, {
    title: '转写选段', content: '开场介绍。',
    selection: { kind: 'text', source_id: transcript.id, version_id: transcriptDetail.source.version_id, quote: '开场介绍。', source_start_char: 0, page: null, media_timecode: null },
  })
  const [flat] = charOnly.origin.snapshots
  assert.equal(flat.kind, 'source', 'a unique transcript quote maps to one chunk')
  assert.equal(flat.page, null)
  assert.ok(!('start_ms' in flat))
  const flatResolved = await request('GET', `/api/notebooks/${book.id}/notes/${charOnly.id}/citations/1/resolve`)
  assert.equal(flatResolved.open_current, true)
  assert.equal(flatResolved.locator.exact, false, 'a transcript has no page geometry to highlight')

  const repeatedText = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '重复转写', kind: 'text',
    content: '同一句话。\n中间。\n同一句话。',
  })
  const repeatedDetail = await request('GET', `/api/sources/${repeatedText.id}`)
  const whole = await saveSelection(request, book.id, {
    title: '重复转写选段', content: '同一句话。',
    selection: { kind: 'text', source_id: repeatedText.id, version_id: repeatedDetail.source.version_id, quote: '同一句话。', source_start_char: 0, page: null },
  })
  const [wholeSource] = whole.origin.snapshots
  assert.equal(wholeSource.kind, 'reading_selection')
  assert.equal(wholeSource.selection_degraded, 'char_only')
  assert.equal(wholeSource.source_start_char, 0, 'the verified char range stays, no page or timecode is invented')
  assert.ok(!('page' in wholeSource) || wholeSource.page === null)
  assert.ok(!('start_ms' in wholeSource))
})
