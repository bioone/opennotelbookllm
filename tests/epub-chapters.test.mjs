import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { chapterFacts, chapterTitles, chapterTexts, makeEpub, sharedPhrase } from './epub-chapter-fixture.mjs'
import { binary, mockProvider, startCore, waitForJob } from './fixtures.mjs'
import { chineseBook } from './eval/document-gold/chinese-epub.mjs'

const extract = original => JSON.parse(execFileSync(binary, ['--extract-document', 'epub'], {
  input: original, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 20_000,
  env: {}, windowsHide: true,
}))

function chapterText(book, chapter) {
  return Array.from(book.content).slice(chapter.start_char, chapter.end_char).join('')
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('the existing EPUB fixture retains its flattened text and gains contiguous chapter ranges', async () => {
  const original = await readFile(new URL('./fixtures/document-import/open/chapters.epub', import.meta.url))
  const book = extract(original)
  assert.equal(book.content, 'Orchard first chapter\n\n最后一章：仓库')
  assert.equal(book.chapters?.length, 2)
  assert.deepEqual(book.chapters.map(chapter => chapter.ordinal), [0, 1])
  assert.equal(book.chapters[0].start_char, 0)
  assert.equal(book.chapters[0].end_char, book.chapters[1].start_char)
  assert.equal(book.chapters[1].end_char, Array.from(book.content).length)
  assert.deepEqual(book.chapters.map(chapter => chapterText(book, chapter).trim()), [
    'Orchard first chapter', '最后一章：仓库',
  ])
  assert.equal(book.epub_digest, digest(original))
})

async function testCore(t) {
  const app = await startCore()
  let reopened
  const request = (...args) => (reopened ?? app).core.request(...args)
  const reopen = async () => {
    await (reopened ?? app).core.stop()
    reopened = await startCore(app.dataDir)
  }
  t.after(async () => {
    try { await reopened?.cleanup() } finally { await app.cleanup() }
  })
  return { app, request, reopen }
}

async function sendFile({ app, request }, bookId, title, original, { extractAs = extract(original), embed = false } = {}) {
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const asset = `${randomUUID()}.epub`
  await writeFile(path.join(stage, asset), original)
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [bookId], items: [{ kind: 'file', name: `${title}.epub`, title, asset }], embed,
  })
  assert.equal(job.phase, 'extract')
  const payload = extractAs.error ? { error: extractAs.error } : {
    pages: [{ page: null, text: extractAs.content }], chapters: extractAs.chapters, epub_digest: extractAs.epub_digest,
  }
  const prepared = await request('POST', `/api/source-imports/${job.id}/file`, payload)
  return waitForJob(request, prepared)
}

async function addBook(request, name) {
  return request('POST', '/api/notebooks', { name })
}

test('R3-T14: Chinese EPUB nested contents use spine order and scalar offsets in saved chunks', async t => {
  const raw = chineseBook()
  const book = extract(raw)
  assert.equal(book.epub_digest, digest(raw))
  assert.deepEqual(book.chapters.map(c => c.title), ['开机检查', '校准流程', '现场复核'])
  assert.deepEqual(book.chapters.map(c => chapterText(book, c).trimEnd()), [
    '第一章🧪\n\n预热。', '校准\n\n样本🌊为 42 ms。', '第二章\n\n复核为 900 ms。',
  ])
  const f = await testCore(t)
  const notebook = await addBook(f.request, '中文章节定位')
  const job = await sendFile(f, notebook.id, '中文现场记录', raw)
  assert.equal(job.status, 'completed', job.error)
  const detail = await f.request('GET', '/api/sources/' + job.source_id)
  assert.deepEqual(detail.chapters, book.chapters)
  assert.equal(detail.chunks.length, 3)
  for (const [index, chunk] of detail.chunks.entries()) {
    const chapter = detail.chapters[index]
    assert.ok(chunk.start_char >= chapter.start_char && chunk.end_char <= chapter.end_char)
    assert.equal(Array.from(book.content).slice(chunk.start_char, chunk.end_char).join(''), chunk.content)
  }
})

test('EPUB navigation follows the spine and splits two headings in the same XHTML without text or Unicode drift', () => {
  const raw = makeEpub()
  const book = extract(raw)
  assert.equal(book.epub_digest, digest(raw))
  assert.deepEqual(book.chapters.map(chapter => chapter.title), chapterTitles)
  assert.deepEqual(book.chapters.map(chapter => chapter.ordinal), [0, 1, 2])
  assert.equal(book.chapters[2].end_char, Array.from(book.content).length)
  for (const [ordinal, chapter] of book.chapters.entries()) {
    assert.equal(chapter.start_char, ordinal ? book.chapters[ordinal - 1].end_char : 0)
    assert.ok(chapterText(book, chapter).includes(chapterTexts[ordinal]))
    assert.equal(chapterText(book, chapter).split(sharedPhrase).length, 2)
    const otherFacts = chapterFacts.filter((_, index) => index !== ordinal)
    assert(otherFacts.every(fact => !chapterText(book, chapter).includes(fact)))
  }
  const variant = extract(makeEpub({ secondLabel: 'Gate log revision' }))
  assert.equal(variant.content, book.content)
  assert.equal(variant.chapters[1].title, 'Gate log revision')
  assert.notEqual(variant.epub_digest, book.epub_digest)
})

test('EPUB ingestion uses the same chapter chunks for embedding, portable restore and physical file identity', { timeout: 30_000 }, async t => {
  const f = await testCore(t)
  const provider = await mockProvider()
  t.after(provider.close)
  await f.request('POST', '/api/providers', {
    name: 'EPUB index', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', embedding_model: 'fixture-embed', is_default: true,
  })
  const book = await addBook(f.request, 'EPUB authoring')
  const raw = makeEpub()
  const first = await sendFile(f, book.id, 'Survey log', raw, { embed: true })
  assert.equal(first.status, 'completed', first.error)
  const repeat = await sendFile(f, book.id, 'Renamed identical book', raw)
  assert.equal(repeat.status, 'completed', repeat.error)
  assert.equal(repeat.source_id, first.source_id)
  const filename = path.join(f.app.dataDir, 'assets', `${first.source_id}.epub`)
  assert.equal(digest(await readFile(filename)), digest(raw))
  const second = await sendFile(f, book.id, 'Book with revised directory', makeEpub({ secondLabel: 'Eastern gate log' }))
  assert.equal(second.status, 'completed', second.error)
  assert.notEqual(second.source_id, first.source_id)
  const detail = id => f.request('GET', `/api/sources/${id}`)
  const earliest = await detail(first.source_id)
  const revised = await detail(second.source_id)
  assert.equal(revised.content, earliest.content)
  assert.notDeepEqual(revised.chapters, earliest.chapters)
  assert.deepEqual(earliest.chapters.map(chapter => chapter.title), chapterTitles)
  assert.equal(earliest.chunks.length, 3)
  for (const chunk of earliest.chunks) {
    assert.equal(chunk.page, null)
    const chapter = earliest.chapters[chunk.ordinal]
    assert(chunk.start_char >= chapter.start_char && chunk.end_char <= chapter.end_char)
    assert.equal(chapterText(earliest, chunk), chunk.content)
  }
  const embedCalls = provider.calls.filter(call => call.path.endsWith('/embeddings'))
  assert.deepEqual(embedCalls.flatMap(call => call.body.input), earliest.chunks.map(chunk => chunk.content))

  const legacy = await f.request('POST', '/api/sources', { notebook_id: book.id, title: 'Legacy document', kind: 'document', content: earliest.content })
  const original = await f.request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(original.version, 18)
  const entry = original.sources.find(item => item.source.id === first.source_id)
  assert.deepEqual(entry.chapters, earliest.chapters)
  const target = await testCore(t)
  const imported = await target.request('POST', '/api/import', { bundle: original })
  const restored = (await target.request('GET', `/api/notebooks/${imported.id}/workspace`)).sources
  const restoredBefore = restored.find(item => item.title === earliest.source.title)
  const restoredAfter = restored.find(item => item.title === revised.source.title)
  assert.notEqual(restoredBefore.id, restoredAfter.id, 'one portable outline must not overwrite another')
  const restoredDetail = await target.request('GET', `/api/sources/${restoredBefore.id}`)
  assert.deepEqual(restoredDetail.chapters, earliest.chapters)
  const oldDetail = await target.request('GET', `/api/sources/${restored.find(item => item.title === legacy.title).id}`)
  assert.equal(oldDetail.content, earliest.content)
  assert.ok(!oldDetail.chapters?.length, 'flat historical data does not claim a chapter layout')
  const tampered = structuredClone(original)
  tampered.sources.find(item => item.source.id === first.source_id).chapters[1].start_char--
  await assert.rejects(target.request('POST', '/api/import', { bundle: tampered }), error => error.status === 400)
  assert.equal((await target.request('GET', '/api/notebooks')).length, 1)
  await f.reopen()
  assert.deepEqual((await detail(first.source_id)).chapters, earliest.chapters)
})

test('a changed EPUB snapshot or invalid chapter offsets never publish a source or call a model', { timeout: 20_000 }, async t => {
  const f = await testCore(t)
  const provider = await mockProvider()
  t.after(provider.close)
  await f.request('POST', '/api/providers', {
    name: 'EPUB validation', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', embedding_model: 'fixture-embed', is_default: true,
  })
  const book = await addBook(f.request, 'Checked staging')
  const raw = makeEpub(), extracted = extract(raw)
  const switched = await sendFile(f, book.id, 'Switched after extraction', makeEpub({ secondLabel: 'An altered directory' }), { extractAs: extracted, embed: true })
  assert.equal(switched.status, 'failed')
  assert.match(switched.error, /EPUB|原件|摘要/)
  const impossible = structuredClone(extracted)
  impossible.chapters.at(-1).end_char++
  const bad = await sendFile(f, book.id, 'Invalid offsets', raw, { extractAs: impossible, embed: true })
  assert.equal(bad.status, 'failed')
  assert.equal(provider.calls.length, 0)
  assert.deepEqual((await f.request('GET', `/api/notebooks/${book.id}/workspace`)).sources, [])
})

// R2-T05. A citation written against an EPUB chapter must round-trip after the
// source is unlinked: the bundle carries the chapter snapshot for the citation,
// the target restores it without silently re-attaching the source to the
// notebook, and both a legacy chunk citation and an anchored excerpt citation
// stay readable as snapshots.
test('R2-T05: a detached EPUB with historical citations round-trips without re-attaching the source', { timeout: 30_000 }, async t => {
  const f = await testCore(t)
  const book = await addBook(f.request, '解绑往返')
  const raw = makeEpub()
  const imported = await sendFile(f, book.id, 'Survey log', raw)
  assert.equal(imported.status, 'completed', imported.error)
  const sourceId = imported.source_id
  const detail = await f.request('GET', `/api/sources/${sourceId}`)
  const chunk = detail.chunks[0]

  // One answer cites the same chapter twice: a legacy chunk citation and an
  // anchored excerpt citation. Both are stored the way older answers stored
  // them, not through a live resolution.
  const session = await f.request('POST', '/api/sessions', { notebook_id: book.id, title: '旧引用' })
  const citations = [
    { label: 1, kind: 'source', chunk_id: chunk.id, source_id: sourceId, source_title: detail.source.title, page: chunk.page, content: chunk.content, content_hash: chunk.content_hash },
    { label: 2, kind: 'source', chunk_id: chunk.id, source_id: sourceId, source_title: detail.source.title, page: chunk.page, content: chunk.content, content_hash: chunk.content_hash, excerpt_anchor: { start_char: 0, record_hash: createHash('sha256').update(chunk.content).digest('hex') } },
  ]
  const db = new DatabaseSync(path.join(f.app.dataDir, 'notebook.sqlite3'))
  try {
    const insert = db.prepare('INSERT INTO messages(id,session_id,role,content,citations,created_at) VALUES(?,?,?,?,?,?)')
    insert.run(randomUUID(), session.id, 'user', '两份引用。', '[]', '2026-12-11T00:00:00Z')
    insert.run(randomUUID(), session.id, 'assistant', '有据回答 [1][2]', JSON.stringify(citations), '2026-12-11T00:00:01Z')
  } finally { db.close() }

  // Unlink the source from the notebook; the library copy and the chapters stay.
  await f.request('DELETE', `/api/notebooks/${book.id}/sources/${sourceId}`)
  const bundle = await f.request('GET', `/api/notebooks/${book.id}/export`)
  const entry = bundle.sources.find(item => item.source.id === sourceId)
  assert.equal(entry.linked, false)
  assert.deepEqual(entry.chapters, detail.chapters)

  const target = await testCore(t)
  const restored = await target.request('POST', '/api/import', { bundle })
  // The source is not a member of the restored notebook.
  assert.deepEqual((await target.request('GET', `/api/notebooks/${restored.id}/workspace`)).sources, [])
  // The chapter snapshot is still readable in the library.
  const kept = (await target.request('GET', '/api/sources')).items.find(item => item.title === detail.source.title)
  assert.ok(kept, 'the detached chapter snapshot must stay readable')
  assert.deepEqual((await target.request('GET', `/api/sources/${kept.id}`)).chapters, detail.chapters)
  // Both citations stay as snapshots, readable, with no live target.
  const check = new DatabaseSync(path.join(target.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const message = check.prepare("SELECT citations FROM messages m JOIN sessions s ON s.id=m.session_id WHERE s.notebook_id=? AND m.role='assistant'").get(restored.id)
    const parsed = JSON.parse(message.citations)
    assert.deepEqual(parsed.map(item => item.content), [chunk.content, chunk.content])
    assert.deepEqual(parsed.map(item => item.source_id), [null, null])
    assert.deepEqual(parsed.map(item => item.chunk_id), [null, null])
  } finally { check.close() }

  // A source deleted from the library entirely is the other end of the same
  // rule: the citation still travels as a snapshot and the import succeeds.
  await f.request('DELETE', `/api/sources/${sourceId}`)
  const withoutSource = await f.request('GET', `/api/notebooks/${book.id}/export`)
  assert.ok(!withoutSource.sources.some(item => item.source.id === sourceId))
  const second = await target.request('POST', '/api/import', { bundle: withoutSource })
  const moved = new DatabaseSync(path.join(target.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const message = moved.prepare("SELECT citations FROM messages m JOIN sessions s ON s.id=m.session_id WHERE s.notebook_id=? AND m.role='assistant'").get(second.id)
    const parsed = JSON.parse(message.citations)
    assert.deepEqual(parsed.map(item => item.content), [chunk.content, chunk.content])
    assert.deepEqual(parsed.map(item => item.source_id), [null, null])
  } finally { moved.close() }
})

// Phase-3 task-links, first slice: an EPUB selection is evidence. Saving it
// pins the chapter and the parse, an edit keeps the snapshot, and a re-parse
// downgrades the return path instead of pointing at changed text.
test('R3-T21: an EPUB selection saves a chapter-pinned note that survives an edit and a re-parse', { timeout: 30000 }, async t => {
  const f = await testCore(t)
  const book = await addBook(f.request, '选段与章节')
  const raw = makeEpub()
  const imported = await sendFile(f, book.id, '选段手册', raw)
  assert.equal(imported.status, 'completed', imported.error)
  const detail = await f.request('GET', `/api/sources/${imported.source_id}`)
  const chapter = detail.chapters[1]
  const slice = chapterText(detail, chapter)
  const local = slice.indexOf(sharedPhrase)
  assert.ok(local >= 0)
  // DOM offsets are UTF-16; the source counts Unicode scalars.
  const start = chapter.start_char + Array.from(slice.slice(0, local)).length

  const save = (notebookId, selection) => f.request('POST', '/api/notes', {
    notebook_id: notebookId, kind: 'manual', title: '东门选段', content: sharedPhrase,
    request_id: randomUUID(), selection,
  })
  const selection = {
    kind: 'epub', source_id: imported.source_id, version_id: detail.source.version_id,
    quote: sharedPhrase, chapter, source_start_char: start,
  }
  const note = await save(book.id, selection)
  assert.equal(note.has_origin, true)
  const [snapshot] = note.origin.snapshots
  assert.equal(snapshot.kind, 'source_excerpt')
  assert.equal(snapshot.epub_chapter.ordinal, 1)
  assert.equal(snapshot.epub_chapter.title, chapterTitles[1])
  assert.equal(snapshot.source_start_char, start)
  assert.equal(snapshot.version_id, detail.source.version_id)
  assert.equal(snapshot.source_content_hash, detail.source.content_hash, 'the note can prove the live book text still matches')
  assert.equal(snapshot.content, sharedPhrase)

  const resolve = () => f.request('GET', `/api/notebooks/${book.id}/notes/${note.id}/citations/1/resolve`)
  const live = await resolve()
  assert.equal(live.open_current, true)
  assert.equal(live.status, 'current_text_match')
  assert.equal(live.epub_chapter.ordinal, 1)
  assert.equal(live.source_start_char, start)

  // An edit appends history; the snapshot itself is never rebuilt from the body.
  await f.request('PATCH', `/api/notes/${note.id}`, { content: '改成我自己的结论。' })
  const edited = await f.request('GET', `/api/notes/${note.id}`)
  assert.equal(edited.origin.original_answer, sharedPhrase)
  assert.deepEqual(edited.origin.snapshots, note.origin.snapshots)
  assert.equal((await resolve()).open_current, true)

  // Another notebook may not claim this source as its own selection.
  const other = await addBook(f.request, '别的书')
  await assert.rejects(save(other.id, selection), error => [400, 404].includes(error.status))

  // The excerpt travels with a notebook bundle. Parse IDs are workspace-local,
  // so the imported copy keeps the snapshot readable but does not pretend the
  // moved parse is the one the selection was made in.
  const bundle = await f.request('GET', `/api/notebooks/${book.id}/export`)
  const target = await testCore(t)
  const restored = await target.request('POST', '/api/import', { bundle })
  const restoredWork = await target.request('GET', `/api/notebooks/${restored.id}/workspace`)
  const restoredSource = restoredWork.sources.find(item => item.title === '选段手册')
  const restoredNote = restoredWork.notes.find(item => item.title === note.title)
  const restoredDetail = await target.request('GET', `/api/notes/${restoredNote.id}`)
  assert.equal(restoredDetail.origin.original_answer, sharedPhrase)
  const [restoredSnapshot] = restoredDetail.origin.snapshots
  assert.equal(restoredSnapshot.kind, 'source_excerpt')
  assert.equal(restoredSnapshot.content, sharedPhrase)
  assert.equal(restoredSnapshot.content_hash, snapshot.content_hash)
  assert.deepEqual(restoredSnapshot.epub_chapter, snapshot.epub_chapter)
  assert.equal(restoredSnapshot.source_start_char, start)
  assert.equal(restoredSnapshot.source_id, restoredSource.id)
  assert.equal(restoredSnapshot.version_id, undefined, 'a parse ID never travels between workspaces')
  const restoredResolve = await target.request('GET', `/api/notebooks/${restored.id}/notes/${restoredNote.id}/citations/1/resolve`)
  assert.equal(restoredResolve.status, 'snapshot_only')
  assert.equal(restoredResolve.open_current, false)
  assert.equal(restoredResolve.citation.content, sharedPhrase)

  // Re-parse the book behind the same ID. The snapshot stays readable, but the
  // return path must say the parse moved instead of highlighting changed text.
  const db = new DatabaseSync(path.join(f.app.dataDir, 'notebook.sqlite3'))
  try {
    const prior = db.prepare('SELECT kind,content_hash,pages,chunks FROM source_versions WHERE id=?').get(detail.source.version_id)
    const next = randomUUID()
    db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(next, imported.source_id, prior.kind, 'f'.repeat(64), prior.pages, prior.chunks, new Date().toISOString())
    db.prepare('UPDATE sources SET version_id=? WHERE id=?').run(next, imported.source_id)
  } finally { db.close() }
  const stale = await resolve()
  assert.equal(stale.open_current, false)
  assert.equal(stale.status, 'snapshot_only')
  assert.match(stale.reason, /解析版本/)
  assert.equal(stale.citation.content, sharedPhrase, 'the saved excerpt is still readable')
  const kept = await f.request('GET', `/api/notes/${note.id}`)
  assert.deepEqual(kept.origin.snapshots, note.origin.snapshots, 'a re-parse never rewrites the saved snapshot')

  // Saving a selection pinned to the old parse is refused for the same reason.
  await assert.rejects(save(book.id, selection), error => error.status === 409 && /解析版本|重新解析/.test(error.message))
})
