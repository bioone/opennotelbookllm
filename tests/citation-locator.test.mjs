// T08-B. Opening a citation from a saved note must land on the exact place in
// the page, not just the page number. The resolver now names the phrase it
// located and which occurrence of it, and the box it returns has to agree with
// the anchor endpoint the reader draws from.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { root, startCore, mockProvider } from './fixtures.mjs'

const ROTATED = 'agent-handoff/fixtures/rotated-two-words.pdf'
const GEOMETRY_MISMATCH = 'geometry-mismatch.pdf'
const NO_GEOMETRY = 'no-geometry.pdf'

async function finished(request, receipt) {
  for (let tries = 0; tries < 300; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`import did not finish: ${receipt.id}`)
}

// Stage the bytes the way the desktop main process does, extract the glyph boxes
// with the real extractor, and hand both back to the core.
async function importWithGeometry(app, book, name, bytes, { pages, geometry } = {}) {
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const asset = `${randomUUID()}${path.extname(name)}`
  await writeFile(path.join(stage, asset), bytes)
  const request = app.core.request.bind(app.core)
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name, asset }], notebook_ids: [book.id], embed: false,
  })
  let payload = { pages, geometry }
  if (!pages) {
    const { extractFile } = await import('../apps/desktop/electron/extract.mjs')
    const extracted = await extractFile(path.join(stage, asset))
    payload = {
      pages: extracted.pages.map(page => ({ page: page.page, text: page.text })),
      geometry: Object.fromEntries(extracted.pages.filter(page => page.geometry).map(page => [String(page.page), page.geometry])),
    }
  }
  await request('POST', `/api/source-imports/${receipt.id}/file`, payload)
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  const sources = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources
  return sources.find(item => item.title === name)
}

async function citedAnswer(request, book, source, question) {
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: question })
  const answer = await request('POST', '/api/chat', { session_id: session.id, message: question, source_ids: [source.id] })
  assert.equal(answer.message.citations.length, 1, JSON.stringify(answer.message.citations))
  return { session, answer, citation: answer.message.citations[0] }
}

async function citedNote(request, book, source, question) {
  const { session, answer, citation } = await citedAnswer(request, book, source, question)
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answer.message.id}/save-as-note`, {
    title: `${question} 的笔记`, request_id: randomUUID(),
  })
  const resolve = await request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${citation.label}/resolve`)
  return { session, answer, saved, citation, resolve }
}

test('G29: a chat citation opens its committed source phrase within its own notebook', { timeout: 60_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '见测量基准点。[1]' })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Chat locator fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '引用所属笔记本' })
  const other = await request('POST', '/api/notebooks', { name: '独立笔记本' })
  const source = await importWithGeometry(app, book, 'rotated-two-words.pdf', await readFile(path.join(root, ROTATED)))
  const { session, answer, citation } = await citedAnswer(request, book, source, 'signal 出现在哪里？')
  const resolve = (bookId, messageId, label) =>
    request('GET', `/api/notebooks/${bookId}/messages/${messageId}/citations/${label}/resolve`)
  const opened = await resolve(book.id, answer.message.id, citation.label)
  assert.equal(opened.message_id, answer.message.id)
  assert.equal(opened.open_current, true)
  assert.equal(opened.verified_original, true)
  assert.equal(opened.open_version, true)
  assert.deepEqual(opened.citation, citation)
  assert.deepEqual([opened.locator.exact, opened.locator.page, opened.locator.phrase, opened.locator.occurrence], [true, 1, 'signal', 0])
  const anchor = await request('GET', `/api/sources/${source.id}/anchors?page=1&phrase=signal&occurrence=0`)
  for (const key of ['x', 'y', 'width', 'height']) assert.equal(opened.locator.box[key], anchor[key])

  const { messages } = await request('GET', `/api/sessions/${session.id}`)
  const user = messages.find(message => message.role === 'user')
  for (const [bookId, messageId, label] of [
    [other.id, answer.message.id, citation.label],
    [book.id, user.id, citation.label],
    [book.id, answer.message.id, citation.label + 1],
  ]) {
    await assert.rejects(resolve(bookId, messageId, label), error => error.status === 404)
  }
  await request('DELETE', `/api/notebooks/${book.id}/sources/${source.id}`)
  const detached = await resolve(book.id, answer.message.id, citation.label)
  assert.equal(detached.open_current, false)
  assert.equal(detached.open_version, false)
  assert.deepEqual(detached.citation, citation)
})

test('T08-B: a saved citation resolves to the phrase and occurrence of the cited text', { timeout: 60_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '同一基准点上可以核对读数。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Locator fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '页内定位' })
  const source = await importWithGeometry(app, book, 'rotated-two-words.pdf', await readFile(path.join(root, ROTATED)))
  assert.ok(source, 'the rotated fixture was not imported')

  const { citation, resolve } = await citedNote(request, book, source, 'signal 出现在哪里？')
  assert.equal(citation.page, 1)
  // The managed original is byte-verified for a file import, so this citation
  // may claim both the original and a place inside it.
  assert.equal(resolve.status, 'verified_original')
  assert.equal(resolve.open_current, true)
  const { locator } = resolve
  assert.equal(locator.page, 1)
  assert.equal(locator.exact, true, 'this page carries glyph boxes for the cited chunk')
  // The phrase is taken from the cited text, not from the question, and it is
  // the exact string the page's glyph text is searched for.
  assert.equal(locator.phrase, 'signal')
  assert.equal(locator.occurrence, 0)
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(locator.box[key] > 0 && locator.box[key] < 1, `${key} is not normalized: ${locator.box[key]}`)
  }
  // Two independent paths must agree: the resolver's box is the anchor endpoint's
  // box for the phrase and occurrence it named.
  const anchor = await request('GET', `/api/sources/${source.id}/anchors?page=${locator.page}&phrase=${encodeURIComponent(locator.phrase)}&occurrence=${locator.occurrence}`)
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(locator.box[key] - anchor[key]) < 1e-9, `${key}: ${locator.box[key]} vs ${anchor[key]}`)
  }
  // The same page holds this word twice, so naming the occurrence is not
  // decoration: the next occurrence is a different box.
  const next = await request('GET', `/api/sources/${source.id}/anchors?page=${locator.page}&phrase=${encodeURIComponent(locator.phrase)}&occurrence=${locator.occurrence + 1}`)
  assert.notDeepEqual([anchor.x, anchor.y], [next.x, next.y], 'both occurrences share one box, so the locator proves nothing')
  assert.ok(locator.box.width < 1 && locator.box.height < 1, 'the box must cover one line, not the whole page')
})

test('T08-B: a page that cannot pin the cited text reports an inexact locator and why', { timeout: 60_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '同一基准点上可以核对读数。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Locator fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '定位降级' })

  // Glyph boxes exist, but they do not carry the cited words. The page number is
  // unchanged, so a locator that worked from the page alone would be wrong here.
  const mismatched = await importWithGeometry(app, book, GEOMETRY_MISMATCH,
    Buffer.from('%PDF-1.4\n%% geometry that does not carry the cited caption\n'),
    {
      pages: [{ page: 1, text: 'signal signal' }],
      geometry: { 1: { rotate: 0, width: 200, height: 120, items: [{ text: 'a different caption', x: 10, y: 20, width: 60, height: 10 }] } },
    })
  assert.ok(mismatched, 'the mismatched fixture was not imported')
  const first = await citedNote(request, book, mismatched, 'signal signal 在哪里？')
  assert.equal(first.resolve.open_current, true, 'the text still matches, only the box is unavailable')
  assert.equal(first.resolve.locator.page, 1)
  assert.equal(first.resolve.locator.exact, false)
  assert.equal(first.resolve.locator.phrase, null)
  assert.equal(first.resolve.locator.occurrence, null)
  assert.equal(first.resolve.locator.box, null)
  assert.ok(first.resolve.locator.reason, 'an inexact locator must say why')

  // No glyph boxes at all: a different reason, and still no invented position.
  const bare = await importWithGeometry(app, book, NO_GEOMETRY,
    Buffer.from('%PDF-1.4\n%% pages without any in-page boxes\n'),
    { pages: [{ page: 1, text: 'a bare caption without boxes' }] })
  assert.ok(bare, 'the pages-only fixture was not imported')
  const second = await citedNote(request, book, bare, 'a bare caption without boxes 在哪里？')
  assert.equal(second.resolve.locator.exact, false)
  assert.equal(second.resolve.locator.box, null)
  assert.notEqual(second.resolve.locator.reason, first.resolve.locator.reason,
    'a page without boxes and a page whose boxes disagree are different honest answers')
})

test('T08-B: an exact box is a claim about the current page, not about the saved answer', { timeout: 60_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => '同一基准点上可以核对读数。[1]' })
  t.after(provider.close)
  const request = (method, url, body) => app.core.request(method, url, body)
  await request('POST', '/api/providers', {
    name: 'Locator fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '定位与代次' })
  const source = await importWithGeometry(app, book, 'rotated-two-words.pdf', await readFile(path.join(root, ROTATED)))
  const { session, saved, citation } = await citedNote(request, book, source, 'signal 出现在哪里？')

  // With the origin chat gone the membership generation can no longer be proven,
  // but the current page still really carries that text at that place.
  await request('DELETE', `/api/sessions/${session.id}`)
  const resolve = await request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${citation.label}/resolve`)
  assert.equal(resolve.open_current, true)
  assert.equal(resolve.generation_proven, false, 'a deleted chat proves no generation')
  assert.equal(resolve.locator.exact, true)
  assert.equal(resolve.locator.phrase, 'signal')
})
