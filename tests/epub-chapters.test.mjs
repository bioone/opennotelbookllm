import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { chapterFacts, chapterTitles, chapterTexts, makeEpub, sharedPhrase } from './epub-chapter-fixture.mjs'
import { binary, mockProvider, startCore, waitForJob } from './fixtures.mjs'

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
