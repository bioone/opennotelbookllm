// T09-B. Editable notes keep their edit history, and one note exports as a
// standalone file that carries the evidence it was written from.
//
// What this file asserts, and what it deliberately does not:
//   * a save appends a revision; an earlier revision's row (id, hash, text,
//     timestamp) is byte-identical after later edits and after a restore;
//   * a save that stores nothing new adds nothing, and a blank body is never
//     versioned — a title-only note has no revision at all;
//   * restoring appends a new revision and refuses a stale base with 409;
//   * the export carries the saved excerpt and states the live check per source,
//     and a source that left the notebook or was re-parsed reads as a snapshot
//     rather than as today's text;
//   * a hand-written note carries no source marker at all;
//   * a bundle carries real history (v19) and refuses history it cannot carry.
//
// It does not prove anything about a real re-parse through the network: this
// machine cannot fetch a public address, so the "re-parsed" case is produced by
// removing the cited passage the way a new parse publishes a new chunk set.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import test from 'node:test'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')

const history = (request, noteId) => request('GET', `/api/notes/${noteId}/revisions`)
const restore = (request, noteId, body) => request('POST', `/api/notes/${noteId}/restore`, body)
const exported = (request, noteId) => request('GET', `/api/notes/${noteId}/export-markdown`)

async function manualNote(request) {
  const book = await request('POST', '/api/notebooks', { name: '修订记录' })
  const note = await request('POST', '/api/notes', {
    notebook_id: book.id, title: '第一版标题', content: '第一版正文。',
  })
  return { book, note }
}

// Fail a statement *after* the note row has changed. Use a separate observer
// so an error response alone cannot disguise a partially committed edit.
for (const [method, failure] of [
  ['POST', 'BEFORE INSERT ON note_revisions'],
  ['PATCH', 'BEFORE INSERT ON note_revisions'],
  ['DELETE', 'BEFORE UPDATE OF updated_at ON notebooks'],
]) {
  test(`note transaction: ${method} rolls back the note, history and notebook timestamp`, async () => {
    const app = await startCore()
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      const request = app.core.request.bind(app.core)
      const { book, note } = await manualNote(request)
      const snapshot = () => ({
        notes: db.prepare('SELECT * FROM notes ORDER BY id').all(),
        revisions: db.prepare('SELECT * FROM note_revisions ORDER BY id').all(),
        notebook: db.prepare('SELECT updated_at FROM notebooks WHERE id=?').get(book.id),
      })
      const before = snapshot()
      db.exec(`CREATE TRIGGER fail_note_write ${failure} BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
      const url = method === 'POST' ? '/api/notes' : `/api/notes/${note.id}`
      const body = method === 'DELETE' ? undefined : { notebook_id: book.id, title: '新标题', content: '不应保存的正文' }
      await assert.rejects(request(method, url, body), error => error.status === 500)
      assert.deepEqual(snapshot(), before)
      db.exec('DROP TRIGGER fail_note_write')
      await request(method, url, body)
      assert.notDeepEqual(snapshot().notes, before.notes)
    } finally {
      db.close()
      await app.cleanup()
    }
  })
}

test('note transaction: stale edits and deletes fail after an update or history restore', async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, note } = await manualNote(request)
    const url = `/api/notes/${note.id}`
    const first = (await history(request, note.id)).current_revision_id
    const list = async () => (await request('GET', `/api/notebooks/${book.id}/workspace`)).notes
    const conflict = error => error.status === 409 && /已有新版本/.test(error.message)
    const saved = await request('PATCH', url, { base_revision_id: first, content: '新正文' })
    await assert.rejects(request('PATCH', url, { base_revision_id: first, content: '旧窗口' }), conflict)
    await assert.rejects(request('DELETE', url, { base_revision_id: first }), conflict)
    assert.equal(note.current_revision_id, first)
    assert.notEqual(saved.current_revision_id, first)
    assert.equal((await list())[0].current_revision_id, saved.current_revision_id)
    assert.equal((await request('GET', url)).current_revision_id, saved.current_revision_id)
    const restored = await restore(request, note.id, { revision_id: first, base_revision_id: saved.current_revision_id })
    await assert.rejects(request('PATCH', url, { base_revision_id: saved.current_revision_id, title: '错误覆盖' }), conflict)
    assert.deepEqual(await history(request, note.id), restored)
    assert.equal((await list())[0].content, note.content)
    await request('DELETE', url, { base_revision_id: restored.current_revision_id })
    assert.deepEqual(await list(), [])
  } finally { await app.cleanup() }
})

test('note transaction: an explicit null base only matches an unversioned note', async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book } = await manualNote(request)
    const note = await request('POST', '/api/notes', { notebook_id: book.id, title: '空白笔记' })
    const url = `/api/notes/${note.id}`
    const saved = await request('PATCH', url, { base_revision_id: null, content: '第一次保存' })
    await assert.rejects(request('PATCH', url, { base_revision_id: null, content: '过期窗口' }), error => error.status === 409)
    await assert.rejects(request('DELETE', url, { base_revision_id: null }), error => error.status === 409)
    for (const invalid of ['', 1, {}]) {
      await assert.rejects(request('PATCH', url, { base_revision_id: invalid, content: '格式错误' }), error => error.status === 400)
      await assert.rejects(request('DELETE', url, { base_revision_id: invalid }), error => error.status === 400)
    }
    assert.equal(note.current_revision_id, null)
    assert.equal(typeof saved.current_revision_id, 'string')
    assert.deepEqual(await request('GET', url), saved)
  } finally { await app.cleanup() }
})

test('T09-B: every save appends a revision and no later save rewrites an earlier one', async () => {
  const app = await startCore()
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    const { note } = await manualNote(request)
    const first = await history(request, note.id)
    assert.deepEqual([first.current_revision, first.truncated], [1, false])
    assert.deepEqual(
      first.revisions.map(item => [item.revision, item.is_current, item.origin_kind, item.title, item.content]),
      [[1, true, 'user', '第一版标题', '第一版正文。']],
    )
    assert.equal(first.revisions[0].content_hash, sha('第一版正文。'))
    assert.equal(first.current_revision_id, first.revisions[0].id)

    // A body change appends version 2; saving the same body again stores nothing
    // new, so it must not forge a third revision.
    await request('PATCH', `/api/notes/${note.id}`, { content: '第二版正文。' })
    await request('PATCH', `/api/notes/${note.id}`, { content: '第二版正文。' })
    const second = await history(request, note.id)
    assert.deepEqual(second.revisions.map(item => [item.revision, item.content]),
      [[2, '第二版正文。'], [1, '第一版正文。']])
    assert.deepEqual(second.revisions.map(item => item.is_current), [true, false])
    assert.equal(second.current_revision, 2)
    assert.deepEqual(
      [second.revisions[1].id, second.revisions[1].content_hash, second.revisions[1].created_at, second.revisions[1].title],
      [first.revisions[0].id, first.revisions[0].content_hash, first.revisions[0].created_at, '第一版标题'],
      'the older revision must stay exactly as it was written',
    )

    // A title-only change is a change too: the revision carries the title.
    await request('PATCH', `/api/notes/${note.id}`, { title: '第三版标题' })
    const third = await history(request, note.id)
    assert.deepEqual(third.revisions.map(item => [item.revision, item.title, item.content]), [
      [3, '第三版标题', '第二版正文。'],
      [2, '第一版标题', '第二版正文。'],
      [1, '第一版标题', '第一版正文。'],
    ])
    assert.equal(new Set(third.revisions.map(item => item.id)).size, 3)
    assert.equal((await request('GET', `/api/notes/${note.id}`)).content, '第二版正文。')

    // Deleting the note takes its history with it.
    await request('DELETE', `/api/notes/${note.id}`)
    await assert.rejects(history(request, note.id), error => error.status === 404)
  } finally { await app.cleanup() }
})

test('T09-B: a blank body leaves no revision and cannot blank a note', async () => {
  const app = await startCore()
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    const book = await request('POST', '/api/notebooks', { name: '空正文' })
    // A note with a title and no body is an existing, supported state (library
    // search returns one), and it has nothing to version.
    const empty = await request('POST', '/api/notes', { notebook_id: book.id, title: '只有标题', content: '' })
    assert.deepEqual(await history(request, empty.id), {
      note_id: empty.id, current_revision: null, current_revision_id: null, truncated: false, revisions: [],
    })

    const note = await request('POST', '/api/notes', { notebook_id: book.id, title: '有正文', content: '有正文。' })
    await assert.rejects(
      request('PATCH', `/api/notes/${note.id}`, { content: '  \n ' }),
      /笔记正文不能为空/,
    )
    assert.equal((await request('GET', `/api/notes/${note.id}`)).content, '有正文。')
    assert.deepEqual((await history(request, note.id)).revisions.map(item => item.revision), [1])

    // The first real body of a title-only note starts its history at version one.
    await request('PATCH', `/api/notes/${empty.id}`, { content: '后来写的正文。' })
    const started = await history(request, empty.id)
    assert.deepEqual(started.revisions.map(item => [item.revision, item.content, item.is_current]),
      [[1, '后来写的正文。', true]])
  } finally { await app.cleanup() }
})

test('T09-B: restoring appends a new revision and refuses a stale base', async () => {
  const app = await startCore()
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    const { book, note } = await manualNote(request)
    await request('PATCH', `/api/notes/${note.id}`, { content: '第二版正文。' })
    await request('PATCH', `/api/notes/${note.id}`, { content: '第三版正文。' })
    const before = await history(request, note.id)
    const [third, second, first] = before.revisions

    const restored = await restore(request, note.id, { revision_id: first.id, base_revision_id: third.id })
    assert.deepEqual(restored.revisions.map(item => [item.revision, item.content, item.is_current]), [
      [4, '第一版正文。', true],
      [3, '第三版正文。', false],
      [2, '第二版正文。', false],
      [1, '第一版正文。', false],
    ])
    assert.equal((await request('GET', `/api/notes/${note.id}`)).content, '第一版正文。')
    assert.deepEqual(
      restored.revisions.slice(1).map(item => [item.id, item.content_hash, item.created_at]),
      before.revisions.map(item => [item.id, item.content_hash, item.created_at]),
      'a restore must not rewrite the history it copies from',
    )

    // A window that still shows the pre-restore revision is refused, not applied.
    await assert.rejects(
      restore(request, note.id, { revision_id: second.id, base_revision_id: third.id }),
      error => error.status === 409 && /已有新版本/.test(error.message),
    )
    // The current revision is not a restore target, and it is not a silent no-op.
    await assert.rejects(
      restore(request, note.id, { revision_id: restored.current_revision_id, base_revision_id: restored.current_revision_id }),
      /已是当前版本/,
    )
    // An unknown revision, and a revision that belongs to another note, are 404.
    await assert.rejects(
      restore(request, note.id, { revision_id: 'no-such-revision', base_revision_id: restored.current_revision_id }),
      error => error.status === 404,
    )
    const other = await request('POST', '/api/notes', { notebook_id: book.id, title: '别的笔记', content: '别的正文。' })
    const foreign = (await history(request, other.id)).revisions[0]
    await assert.rejects(
      restore(request, note.id, { revision_id: foreign.id, base_revision_id: restored.current_revision_id }),
      error => error.status === 404,
    )
    assert.deepEqual((await history(request, note.id)).revisions.map(item => item.revision), [4, 3, 2, 1])
    assert.equal((await history(request, other.id)).revisions.length, 1, 'a refused restore must not touch the other note')
  } finally { await app.cleanup() }
})

/** The sentence the answer actually cites; the first chunk carries it. */
const CITED_SENTENCE = '潮位计在正午报告读数，校准要求是零点核对。'
/** A sentence that lives in the next 1400-character chunk and is never cited. */
const UNCITED_SENTENCE = '另一处记录以黄昏潮位为基准，与本笔记的引用无关。'

/** A note saved from a committed answer, so its evidence is real stored material. */
async function answeredNote(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '校准要求见资料。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'T09-B 模型', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-t09b', is_default: true, source_chat_context_tokens: 16384,
  })
  const book = await request('POST', '/api/notebooks', { name: '导出笔记本' })
  // Three parts: the cited sentence, filler that keeps it inside the first
  // chunk, and an uncited sentence that lands in the next chunk, so the export
  // can be checked for carrying the excerpt and not the whole source.
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '潮位计记录', kind: 'text',
    content: CITED_SENTENCE + '值班记录还写明风浪、能见度与船位，供潮位订正时参考。'.repeat(60) + UNCITED_SENTENCE,
  })
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '校准会话' })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: '校准要求是什么？', source_context: { [source.id]: 'full' },
  })
  assert.equal(answer.message.citations.length, 1, JSON.stringify(answer.message.citations))
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answer.message.id}/save-as-note`, {
    title: '校准要求', request_id: crypto.randomUUID(),
  })
  return { app, request, book, source, answer, note: saved.note, provider };
}

test('T09-B: the export carries the saved excerpt and says when only a snapshot remains', async t => {
  const { app, request, book, source, note } = await answeredNote(t)
  const current = await exported(request, note.id)
  assert.equal(current.origin_kind, 'answer')
  assert.equal(current.revision, 1)
  assert.equal(current.sources.length, 1)
  const [entry] = current.sources
  assert.deepEqual(
    [entry.label, entry.kind, entry.id, entry.page, entry.state],
    [1, 'source', source.id, null, 'current_text_match'],
  )
  assert.equal(entry.hash, sha(entry.excerpt))
  assert.equal(entry.sentence, '当前原文与保存时的摘录逐字一致。')
  assert.equal(current.markdown.match(/<!-- note:source /g).length, 1)
  assert.ok(current.markdown.includes(
    `<!-- note:source id="${source.id}" version_id="${entry.version_id}" hash="${entry.hash}" page="" ` +
    `label="1" kind="source" title="潮位计记录" state="current_text_match" -->`,
  ), current.markdown)
  assert.ok(current.markdown.includes(entry.excerpt), 'the saved excerpt must be in the file')
  assert.ok(current.markdown.includes('本文件只包含保存笔记时保留的证据摘录，不含资料的当前原文'))
  assert.ok(current.markdown.includes('<!-- note:revision '), 'the file names the revision it exported')

  // The source leaves the notebook: the file keeps the snapshot and says so.
  await request('DELETE', `/api/notebooks/${book.id}/sources/${source.id}`)
  const moved = await exported(request, note.id)
  assert.equal(moved.sources[0].state, 'unavailable')
  assert.equal(moved.sources[0].sentence, '导出只包含保存时的摘录：资料已不在当前笔记本中。')
  assert.equal(moved.sources[0].excerpt, entry.excerpt)
  assert.ok(moved.markdown.includes('导出只包含保存时的摘录：资料已不在当前笔记本中。'), moved.markdown)
  assert.ok(moved.markdown.includes('state="unavailable"'))
  assert.ok(!moved.markdown.includes('当前原文与保存时的摘录逐字一致'), 'a missing live text must not read as verified')

  // Relinking alone changes nothing about what the file claims.
  await request('POST', `/api/notebooks/${book.id}/sources/${source.id}`, {})
  const relinked = await exported(request, note.id)
  assert.equal(relinked.sources[0].state, 'current_text_match')

  // A new parse publishes a new chunk set, so the passage the note cited is gone.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('DELETE FROM chunks WHERE id=?').run(entry.chunk_id)
  } finally { db.close() }
  const reparsed = await exported(request, note.id)
  assert.equal(reparsed.sources[0].state, 'snapshot_only')
  assert.equal(reparsed.sources[0].sentence, '导出只包含保存时的摘录：原片段已不存在。')
  assert.equal(reparsed.sources[0].excerpt, entry.excerpt)
  assert.ok(reparsed.markdown.includes('导出只包含保存时的摘录：原片段已不存在。'))
  assert.ok(reparsed.markdown.includes('state="snapshot_only"'))
  assert.ok(reparsed.markdown.includes(CITED_SENTENCE), 'the saved excerpt stays readable')
  assert.ok(!reparsed.markdown.includes(UNCITED_SENTENCE), 'the file carries the excerpt, not the whole source')
})

test('T09-B: a hand-written note carries no source and no snapshot claim', async () => {
  const app = await startCore()
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    const { note } = await manualNote(request)
    const payload = await exported(request, note.id)
    assert.deepEqual(payload.sources, [])
    assert.equal(payload.origin_kind, 'user')
    assert.equal((await request('GET', `/api/notes/${note.id}`)).origin, null)
    assert.ok(!payload.markdown.includes('<!-- note:source'), payload.markdown)
    assert.ok(!payload.markdown.includes('## 引用来源'), payload.markdown)
    assert.ok(!payload.markdown.includes('导出只包含保存时的摘录'), 'a written note makes no claim about evidence')
    assert.match(payload.markdown, /<!-- note:revision note_id="[^"]*" revision="1" kind="manual" origin="user" -->/)
    assert.ok(payload.markdown.includes('第一版正文。'))
  } finally { await app.cleanup() }
})

test('T09-B: a note copied from an insight and one written by a template record where they came from', async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => '分析结论：先核对零点。' })
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    await request('POST', '/api/providers', {
      name: 'T09-B 记录模型', kind: 'openai', base_url: provider.base_url,
      chat_model: 'fixture-t09b-record', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: '来源类型' })
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '仪器日志', kind: 'text', content: '仪器日志记录了零点核对。',
    })
    const template = await request('POST', '/api/transformations', { name: '核对分析', prompt: '列出核对步骤。' })
    const insights = `/api/notebooks/${book.id}/sources/${source.id}/insights`
    const job = await waitForJob(request, await request('POST', insights, { transformation_id: template.id }))
    assert.equal(job.status, 'completed', job.error)
    const [insight] = await request('GET', insights)
    const copied = await request('POST', `${insights}/${insight.id}/save-as-note`, {})
    const copiedHistory = await history(request, copied.id)
    assert.deepEqual(copiedHistory.revisions.map(item => [item.revision, item.origin_kind]), [[1, 'insight']])
    const copiedExport = await exported(request, copied.id)
    assert.deepEqual([copiedExport.origin_kind, copiedExport.sources], ['insight', []], 'a copy of an insight cites no source passage')
    assert.match(copiedExport.markdown, /origin="insight"/)

    const ran = await request('POST', `/api/transformations/${template.id}/run`, { notebook_id: book.id, source_ids: [source.id] })
    const ranHistory = await history(request, ran.id)
    assert.deepEqual(ranHistory.revisions.map(item => [item.revision, item.origin_kind]), [[1, 'artifact']])
    assert.match((await exported(request, ran.id)).markdown, /origin="artifact"/)
  } finally { await app.cleanup(); await provider.close() }
})

test('T09-B: a bundle carries real note history and refuses history it cannot carry', async () => {
  const app = await startCore()
  const clean = await startCore()
  try {
    const request = (method, url, body) => app.core.request(method, url, body)
    const { book, note } = await manualNote(request)
    await request('PATCH', `/api/notes/${note.id}`, { content: '第二版正文。' })
    const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
    assert.equal(bundle.version, 19, 'a bundle that carries edit history must say so')
    const [carried] = bundle.notes
    assert.deepEqual(carried.revisions.map(item => [item.revision, item.title, item.content, item.origin_kind]), [
      [1, '第一版标题', '第一版正文。', 'user'],
      [2, '第一版标题', '第二版正文。', 'user'],
    ])
    assert.ok(carried.revisions.every(item => !('id' in item)), 'workspace-local revision IDs must not travel')

    const restored = await clean.core.request('POST', '/api/import', { bundle })
    const workspace = await clean.core.request('GET', `/api/notebooks/${restored.id}/workspace`)
    const imported = workspace.notes[0]
    const importedHistory = await clean.core.request('GET', `/api/notes/${imported.id}/revisions`)
    assert.deepEqual(importedHistory.revisions.map(item => [item.revision, item.content, item.is_current]), [
      [2, '第二版正文。', true],
      [1, '第一版正文。', false],
    ])
    assert.notEqual(importedHistory.revisions[0].id, carried.revisions[0].id, 'the imported copy gets its own row IDs')

    // A second export of the imported note keeps carrying its history; the
    // never-edited case (no new field in the bundle) is checked just below with
    // a freshly written note, whose baseline the importer rebuilds itself.
    const plain = await clean.core.request('GET', `/api/notebooks/${restored.id}/export`)
    const plainNote = plain.notes.find(item => item.title === '第一版标题')
    assert.deepEqual(
      plainNote.revisions.map(item => [item.revision, item.content, item.origin_kind]),
      [[1, '第一版正文。', 'user'], [2, '第二版正文。', 'user']],
      'an imported note exports the same history it arrived with',
    )
    const oneBook = await clean.core.request('POST', '/api/notebooks', { name: '单版本笔记本' })
    const single = await clean.core.request('POST', '/api/notes', { notebook_id: oneBook.id, title: '单版本', content: '只写了一次。' })
    const oneBundle = await clean.core.request('GET', `/api/notebooks/${oneBook.id}/export`)
    assert.ok(oneBundle.version < 19, `a one-revision note must not raise the format (${oneBundle.version})`)
    assert.equal(oneBundle.notes.find(item => item.title === '单版本').revisions, undefined)
    const again = await startCore()
    try {
      const second = await again.core.request('POST', '/api/import', { bundle: oneBundle })
      const notes = (await again.core.request('GET', `/api/notebooks/${second.id}/workspace`)).notes
      const recovered = notes.find(item => item.title === '单版本')
      assert.ok(recovered)
      const rebuilt = await again.core.request('GET', `/api/notes/${recovered.id}/revisions`)
      assert.deepEqual(rebuilt.revisions.map(item => [item.revision, item.content, item.is_current]), [[1, '只写了一次。', true]])
    } finally { await again.cleanup() }
    const singleHistory = await clean.core.request('GET', `/api/notes/${single.id}/revisions`)
    assert.deepEqual([singleHistory.current_revision, singleHistory.revisions.length], [1, 1])

    // History that disagrees with the note body, repeats a version number, or
    // arrives in an older format is refused, and the refused import is rolled back.
    const notebooksBefore = (await clean.core.request('GET', '/api/notebooks')).length
    const tampered = structuredClone(bundle)
    tampered.notes[0].revisions[1].content = '被改写的正文。'
    await assert.rejects(
      clean.core.request('POST', '/api/import', { bundle: tampered }),
      /导入的笔记版本与笔记正文不一致/,
    )
    const repeated = structuredClone(bundle)
    repeated.notes[0].revisions[1].revision = 1
    await assert.rejects(clean.core.request('POST', '/api/import', { bundle: repeated }), /版本号无效/)
    const older = structuredClone(bundle)
    older.version = 18
    await assert.rejects(clean.core.request('POST', '/api/import', { bundle: older }), /需要 v19/)
    assert.equal((await clean.core.request('GET', '/api/notebooks')).length, notebooksBefore)
  } finally { await app.cleanup(); await clean.cleanup() }
})

test('T09-B: a workspace from before v42 gets one baseline revision per note', async t => {
  const app = await startCore()
  const dataDir = app.dataDir
  const request = (method, url, body) => app.core.request(method, url, body)
  const { note } = await manualNote(request)
  await request('PATCH', `/api/notes/${note.id}`, { content: '升级前最后一次编辑。' })
  assert.equal((await history(request, note.id)).revisions.length, 2)
  // Stop without removing the workspace: the test rewinds its schema below.
  await app.core.stop()

  // Rewind the file to the shape a v41 workspace had: no revision table, no
  // current-revision pointer. The edit history above is gone with the table.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec('DROP TABLE note_revisions; ALTER TABLE notes DROP COLUMN current_revision; UPDATE schema_meta SET version=41;')
    assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 41)
  } finally { db.close() }

  const upgraded = await startCore(dataDir)
  t.after(async () => { await upgraded.cleanup(); await rm(dataDir, { recursive: true, force: true }) })
  try {
    const version = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
    try {
      assert.equal(version.prepare('SELECT version FROM schema_meta').get().version, 53)
    } finally { version.close() }
    const reopened = (method, url, body) => upgraded.core.request(method, url, body)
    const list = await history(reopened, note.id)
    assert.deepEqual([list.current_revision, list.revisions.length], [1, 1])
    assert.deepEqual(
      [list.revisions[0].content, list.revisions[0].is_current, list.revisions[0].origin_kind],
      ['升级前最后一次编辑。', true, 'user'],
      'the upgrade records the note as it stands; it does not invent the history a file never had',
    )
    // The upgraded workspace keeps working: the next edit appends version two.
    await reopened('PATCH', `/api/notes/${note.id}`, { content: '升级后继续写。' })
    assert.deepEqual((await history(reopened, note.id)).revisions.map(item => item.revision), [2, 1])
  } finally { await upgraded.cleanup() }
})

test('T09-B: an upgrade keeps the evidence an old saved answer was written from', async t => {
  const { app, request, source, note } = await answeredNote(t)
  const dataDir = app.dataDir
  // Stop without removing the workspace: the test rewinds its schema below.
  // The helper's after-hook removes the directory once the test is done.
  await app.core.stop()
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec('DROP TABLE note_revisions; ALTER TABLE notes DROP COLUMN current_revision; UPDATE schema_meta SET version=41;')
  } finally { db.close() }
  const upgraded = await startCore(dataDir)
  try {
    const reopened = (method, url, body) => upgraded.core.request(method, url, body)
    const list = await history(reopened, note.id)
    assert.deepEqual(list.revisions.map(item => [item.revision, item.origin_kind]), [[1, 'answer']])
    const payload = await exported(reopened, note.id)
    assert.equal(payload.sources.length, 1)
    assert.equal(payload.sources[0].id, source.id)
    assert.equal(payload.sources[0].state, 'current_text_match')
    assert.ok(payload.markdown.includes(`<!-- note:source id="${source.id}"`))
  } finally { await upgraded.cleanup() }
})
