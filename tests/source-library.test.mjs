import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rmdir, symlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mockProvider, removeV39Chapters, removeV10Index, removeV11Identity, removeV12NoteOrigins, removeV13WebProvenance, removeV14SourceVersions, removeV15MediaKind, removeV48Connectors, removeV47Explainer, removeV46ResearchReports, removeV45MediaNote, removeV16PageGeometry, removeV17JobSteps, removeV18Artifacts, removeV19Research, removeV20SourceCells, removeV21PodcastLines, removeV22Slides, removeV23Videos, removeV24Learning, removeV25Playback, startCore } from './fixtures.mjs'

const endpoint = (source) => `/api/sources/${source.id}`
const workspace = (book) => `/api/notebooks/${book.id}/workspace`
const membership = (book, source) => `/api/notebooks/${book.id}/sources/${source.id}`
const create = (request, book, fields) => request('POST', '/api/sources', { notebook_id: book.id, ...fields })

test('global library searches and pages across notebooks, including unlinked sources', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const a = await request('POST', '/api/notebooks', { name: 'A' })
  const b = await request('POST', '/api/notebooks', { name: 'B' })
  const kept = await create(request, a, { title: '资料 研究 Unicode', content: 'literal 100% result' })
  const other = await create(request, b, { title: '网页', kind: 'web', url: 'https://example.org', content: '研究另一份资料' })
  assert.equal((await request('GET', `/api/sources?notebook_id=${b.id}`)).items[0].id, other.id)
  const page = await request('GET', '/api/sources?limit=1')
  assert.equal(page.items.length, 1)
  assert.equal(page.next_offset, 1)
  const next = await request('GET', '/api/sources?limit=1&offset=1')
  assert.notEqual(page.items[0].id, next.items[0].id)
  assert.equal(next.next_offset, null)
  assert.deepEqual((await request('GET', '/api/sources?q=unicode&kind=text')).items.map(s => s.id), [kept.id])
  assert.deepEqual((await request('GET', '/api/sources?q=100%25')).items.map(s => s.id), [kept.id])
  assert(!('content' in page.items[0]))
  await assert.rejects(request('GET', '/api/sources?kind=unknown'))
  await request('DELETE', membership(a, kept))
  assert.deepEqual((await request('GET', '/api/sources?notebook_id=unlinked')).items.map(s => s.id), [kept.id])
  assert.deepEqual((await request('GET', endpoint(kept))).source.notebook_ids, [])
  assert.deepEqual((await request('GET', workspace(a))).sources, [])
})

test('bulk linking is atomic and idempotent; metadata is shared without replacing content', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const books = await Promise.all(['A', 'B', 'C'].map(name => request('POST', '/api/notebooks', { name })))
  const [a,b,c] = books
  const source = await create(request, a, { title: 'Old title', content: 'Original material for all notebooks.' })
  const links = `${endpoint(source)}/notebooks`
  await assert.rejects(request('POST', links, { notebook_ids: [b.id, 'missing-target'] }), /笔记本/)
  assert.deepEqual((await request('GET', workspace(b))).sources, [])
  for (let attempt = 0; attempt < 2; attempt++) {
    const shared = await request('POST', links, { notebook_ids: [b.id, c.id, b.id] })
    assert.deepEqual(shared.notebook_ids, books.map(book => book.id).sort())
  }
  const next = await request('PATCH', endpoint(source), { title: 'New title', topics: ['  研究分类 ', 'draft', 'draft'] })
  assert.deepEqual(next.topics, ['研究分类', 'draft'])
  assert.equal(next.content_hash, source.content_hash)
  assert.equal((await request('GET', `/api/sources?q=${encodeURIComponent('研究分类')}`)).items[0].id, source.id)
  for (const book of books) {
    assert.equal((await request('GET', workspace(book))).sources[0].title, 'New title')
  }
  await assert.rejects(request('PATCH', endpoint(source), { title: ' ', topics: [] }))
  await assert.rejects(request('PATCH', endpoint(source), { topics: ['\0'] }))
  await assert.rejects(request('PATCH', endpoint(source), { title: 'Rejected together', api_key: 'fixture-only' }), /仅可编辑/)
  assert.deepEqual((await request('GET', endpoint(source))).source.topics, next.topics)
  assert.equal((await request('GET', endpoint(source))).source.title, 'New title')
  assert.equal((await request('GET', endpoint(source))).content, 'Original material for all notebooks.')
  await request('DELETE', membership(a, source))
  assert.deepEqual((await request('GET', endpoint(source))).source.notebook_ids, [b.id,c.id].sort())
})

test('undoing a title edit does not replay invalidated history in either chat mode', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider()
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'A' })
  const source = await create(request, book, { title: 'Mode history', content: 'Evidence from an isolated source.' })
  await request('POST', '/api/providers', { name: 'Fixture', base_url: provider.base_url, kind: 'openai', chat_model: 'fixture', is_default: true })
  const scoped = `/api/notebooks/${book.id}/sources/${source.id}/chat/sessions`
  const solo = await request('POST', scoped, { title: 'Source chat' })
  const notebook = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'Notebook chat' })
  await request('POST', `${scoped}/${solo.id}/messages`, { message: 'P05_OLD_SOURCE_TURN' })
  await request('POST', '/api/chat', { session_id: notebook.id, message: 'P05_OLD_NOTEBOOK_TURN', mode: 'context' })
  await request('PATCH', endpoint(source), { title: 'Temporary title' })
  await request('PATCH', endpoint(source), { title: source.title })
  await request('POST', `${scoped}/${solo.id}/messages`, { message: 'Follow-up source question' })
  await request('POST', '/api/chat', { session_id: notebook.id, message: 'Follow-up notebook question', mode: 'context' })
  for (const call of provider.calls.slice(-2)) assert(!/P05_OLD_/.test(JSON.stringify(call.body.messages)))
  assert.equal((await request('GET', `${scoped}/${solo.id}`)).turns[0].question, 'P05_OLD_SOURCE_TURN')
  assert.equal((await request('GET', `/api/sessions/${notebook.id}`)).messages[0].content, 'P05_OLD_NOTEBOOK_TURN')
})

test('native backup restores topics on a fresh source without overwriting an existing shared copy', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'A' })
  const source = await create(request, book, { title: 'Keep metadata', content: 'Unique backup content.' })
  await request('PATCH', endpoint(source), { topics: ['backup topic'] })
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  await request('PATCH', endpoint(source), { topics: ['local topic'] })
  await request('POST', '/api/import', { bundle })
  assert.deepEqual((await request('GET', endpoint(source))).source.topics, ['local topic'])
  await request('DELETE', endpoint(source))
  const restored = await request('POST', '/api/import', { bundle })
  assert.deepEqual((await request('GET', workspace(restored))).sources[0].topics, ['backup topic'])
})

test('global deletion preserves historical evidence and removes only owned local originals', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider()
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const a = await request('POST', '/api/notebooks', { name: 'A' })
  const b = await request('POST', '/api/notebooks', { name: 'B' })
  const source = await create(request, a, { title: 'Original title', kind: 'pdf', pages: [{ page: 1, text: 'Distinct historical research evidence.' }] })
  const other = await create(request, b, { title: 'Other source', content: 'Independent material.' })
  await request('POST', `${endpoint(source)}/notebooks`, { notebook_ids: [b.id] })
  await request('POST', '/api/providers', { name: 'Fixture', base_url: provider.base_url, kind: 'openai', chat_model: 'fixture', is_default: true })
  const session = await request('POST', '/api/sessions', { notebook_id: b.id, title: 'Historical turn' })
  const note = await request('POST', '/api/notes', { notebook_id: b.id, title: 'Independent note', content: 'Retained when a source is deleted.' })
  const scoped = `/api/notebooks/${b.id}/sources/${source.id}/chat/sessions`
  const solo = await request('POST', scoped, { title: 'Source-owned turn' })
  await request('POST', '/api/chat', { session_id: session.id, message: 'Distinct historical research evidence?', source_ids: [source.id], mode: 'context' })
  await request('PATCH', endpoint(source), { title: 'Renamed after answer' })
  const archive = await mkdir(path.join(app.dataDir, 'assets'), { recursive: true }).then(() => path.join(app.dataDir, 'assets'))
  const owned = path.join(archive, `${source.id}.pdf`)
  const locked = path.join(archive, `${source.id}.txt`)
  const untouched = path.join(archive, `${other.id}.txt`)
  const external = path.join(app.dataDir, `${source.id}.pdf`)
  await writeFile(owned, 'owned bytes')
  await mkdir(locked) // a non-regular entry must not be removed recursively
  await writeFile(untouched, 'other bytes')
  await writeFile(external, 'user bytes')
  await request('DELETE', membership(a, source))
  assert.equal(await readFile(owned, 'utf8'), 'owned bytes')
  assert.deepEqual(await request('DELETE', endpoint(source)), { ok: true, cleanup_pending: true })
  await assert.rejects(request('GET', endpoint(source)), /资料不存在/)
  await assert.rejects(readFile(owned), { code: 'ENOENT' })
  assert.equal(await readFile(untouched, 'utf8'), 'other bytes')
  assert.equal(await readFile(external, 'utf8'), 'user bytes')
  assert.deepEqual((await request('GET', workspace(b))).sources.map(s => s.id), [other.id])
  assert.deepEqual((await request('GET', workspace(b))).notes.map(item => item.id), [note.id])
  await assert.rejects(request('GET', `${scoped}/${solo.id}`), /不存在|未关联/)
  const saved = (await request('GET', `/api/sessions/${session.id}`)).messages[1].citations[0]
  assert.equal(saved.content, 'Distinct historical research evidence.')
  assert.equal(saved.source_title, 'Original title')
  const backup = await request('GET', `/api/notebooks/${b.id}/export`)
  assert.equal(backup.version, 17)
  assert(!backup.sources.some(item => item.source.id === source.id))
  const restored = await request('POST', '/api/import', { bundle: backup })
  const imported = (await request('GET', workspace(restored))).sessions[0]
  // A version ID names a parse in this workspace, so a bundle read elsewhere
  // keeps the excerpt but not the ID.
  const { version_id: _workspaceOnly, ...portable } = saved
  assert.deepEqual((await request('GET', `/api/sessions/${imported.id}`)).messages[1].citations[0], { ...portable, source_id: null, chunk_id: null })
  const bad = structuredClone(backup)
  bad.sessions[0].messages[1].citations[0].content = 'tampered'
  await assert.rejects(request('POST', '/api/import', { bundle: bad }), /引用/)
  await rmdir(locked)
  await writeFile(locked, 'file released for retry')
  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try { await assert.rejects(readFile(locked), { code: 'ENOENT' }) }
  finally { await reopened.cleanup() }
})

test('web refresh uses the saved URL, rejects private destinations, and preserves committed content on failure', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'A' })
  const source = await create(request, book, { kind: 'web', title: 'Offline copy', content: 'Committed text', url: 'http://127.0.0.1:9/' })
  const before = await request('GET', endpoint(source))
  await assert.rejects(request('POST', `${endpoint(source)}/reprocess`, { url: 'https://example.org' }), /不接受参数/)
  const jobPath = `${endpoint(source)}/reprocess`
  assert.equal(await request('GET', jobPath), null)
  const receipt = await request('POST', jobPath, {})
  assert.equal(receipt.kind, 'refresh')
  assert.equal(receipt.status, 'queued')
  let latest
  for (let i = 0; i < 50; i++) {
    latest = await request('GET', jobPath)
    if (latest.status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(latest.id, receipt.id)
  assert.equal(latest.status, 'failed')
  assert.equal(latest.phase, 'fetch')
  assert.match(latest.error, /内网地址/)
  assert.deepEqual(await request('GET', endpoint(source)), before)
  const text = await create(request, book, { title: 'Text', content: 'Not a web source' })
  await assert.rejects(request('POST', `${endpoint(text)}/reprocess`, {}), /网页/)
})

test('import into the global library does not require a notebook', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const item = await request('POST', '/api/sources', { title: '未归档的资料', content: 'Library-only material' })
  const duplicate = await request('POST', '/api/sources', { title: 'Duplicate', content: 'Library-only material' })
  assert.equal(duplicate.id, item.id)
  assert.deepEqual(item.notebook_ids, [])
  assert.deepEqual(await request('GET', '/api/notebooks'), [])
  await assert.rejects(request('POST', '/api/sources', { notebook_id: 'missing', title: 'Not allowed', content: 'Library-only material' }), /笔记本/)
})

test('cleanup refuses a redirected workspace assets directory', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const source = await request('POST', '/api/sources', { title: 'No redirect', content: 'A workspace record, not a path.' })
  const elsewhere = path.join(app.dataDir, 'outside-assets')
  await mkdir(elsewhere)
  const userFile = path.join(elsewhere, `${source.id}.txt`)
  await writeFile(userFile, 'retain this')
  await symlink(elsewhere, path.join(app.dataDir, 'assets'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await request('DELETE', endpoint(source)), { ok: true, cleanup_pending: true })
  assert.equal(await readFile(userFile, 'utf8'), 'retain this')
})

test('a v6 SQLite workspace reopens as v11 without changing its source IDs, links, chunks or originals', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const a = await request('POST', '/api/notebooks', { name: 'A' })
  const b = await request('POST', '/api/notebooks', { name: 'B' })
  const source = await create(request, a, { title: 'Pre-upgrade source', content: 'Previously stored content.' })
  await request('POST', `${endpoint(source)}/notebooks`, { notebook_ids: [b.id] })
  const before = await request('GET', endpoint(source))
  const assets = path.join(app.dataDir, 'assets')
  await mkdir(assets)
  const file = path.join(assets, `${source.id}.txt`)
  await writeFile(file, before.content)
  await app.core.stop()
  // Reconstruct the exact v6 table shape with SQLite's DDL, not a mocked migration call.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`BEGIN; ${removeV39Chapters} ${removeV10Index} ${removeV11Identity} ${removeV12NoteOrigins} ${removeV13WebProvenance} ${removeV14SourceVersions} ${removeV15MediaKind} ${removeV48Connectors} ${removeV47Explainer} ${removeV46ResearchReports} ${removeV45MediaNote} ${removeV16PageGeometry} ${removeV17JobSteps} ${removeV18Artifacts} ${removeV19Research} ${removeV20SourceCells} ${removeV21PodcastLines} ${removeV25Playback} ${removeV24Learning} ${removeV23Videos} ${removeV22Slides} DROP TABLE pending_source_file_cleanup; DROP INDEX idx_sources_updated;
      DROP INDEX idx_notebook_sources_reverse; ALTER TABLE sources DROP COLUMN updated_at;
      ALTER TABLE sources DROP COLUMN topics; ALTER TABLE sources DROP COLUMN evidence_revision;
      DROP TABLE source_imports; DROP TABLE source_import_settings;
      DROP TABLE jobs;
      UPDATE schema_meta SET version=6; COMMIT;`)
  } finally { db.close() }
  const opened = await startCore(app.dataDir)
  try {
    const after = await opened.core.request('GET', endpoint(source))
    // A v6 workspace kept no parse records, so its upgraded source names no current
    // parse. Everything it did keep has to come back unchanged.
    const { version_id: beforeParse, ...beforeSource } = before.source
    const { version_id: afterParse, ...afterSource } = after.source
    assert.equal(afterParse, null)
    assert.deepEqual({ ...after, source: afterSource }, { ...before, source: beforeSource })
    assert.equal(await readFile(file, 'utf8'), before.content)
  } finally { await opened.cleanup() }
  const check = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try { assert.equal(check.prepare('SELECT version FROM schema_meta').get().version, 52) }
  finally { check.close() }
})

// T03-B. A web source is identified by its provenance, not by its words.
async function webWorkspace(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  return { app, request }
}

const addWeb = (request, book, url, text) =>
  request('POST', '/api/sources', { notebook_id: book.id, title: '网页资料', kind: 'web', url, content: text })

test('T03-B: two addresses serving the same words stay two sources', { timeout: 15000 }, async t => {
  const { request } = await webWorkspace(t)
  const book = await request('POST', '/api/notebooks', { name: '出处' })
  const text = '同一段正文，出现在两个不同地址。'
  const first = await addWeb(request, book, 'https://example.org/a', text)
  const second = await addWeb(request, book, 'https://example.org/b', text)
  assert.notEqual(first.id, second.id, 'different addresses must not be merged')
  assert.equal((await request('GET', `/api/sources/${first.id}`)).content, text)
  assert.equal((await request('GET', `/api/sources/${second.id}`)).content, text)
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.length, 2)
})

test('T03-B: the same address imported twice reuses one source', { timeout: 15000 }, async t => {
  const { request } = await webWorkspace(t)
  const book = await request('POST', '/api/notebooks', { name: '出处' })
  const first = await addWeb(request, book, 'https://example.org/page', '第一版正文。')
  // Same address, different words: the provenance is the same, so it is one source.
  const again = await addWeb(request, book, 'https://example.org/page', '第二版正文。')
  assert.equal(again.id, first.id, 'the same address must reuse its source')
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.length, 1)
})

test('T03-B: URL normalization decides whether two addresses are one provenance', { timeout: 15000 }, async t => {
  const { request } = await webWorkspace(t)
  const book = await request('POST', '/api/notebooks', { name: '归一化' })
  const base = await addWeb(request, book, 'https://Example.ORG/page', '正文。')
  // Host case, a default port and a fragment do not change what is fetched.
  for (const variant of ['https://example.org/page', 'https://example.org:443/page', 'https://example.org/page#section']) {
    const same = await addWeb(request, book, variant, '正文。')
    assert.equal(same.id, base.id, `${variant} should be the same provenance`)
  }
  // The path, the query and a trailing slash are significant.
  for (const variant of ['https://example.org/page/', 'https://example.org/page?x=1', 'https://example.org/other']) {
    const different = await addWeb(request, book, variant, '正文。')
    assert.notEqual(different.id, base.id, `${variant} should be a different provenance`)
  }
})

test('T03-B: a non-http address and a malformed URL are refused', { timeout: 15000 }, async t => {
  const { request } = await webWorkspace(t)
  const book = await request('POST', '/api/notebooks', { name: '拒绝' })
  await assert.rejects(addWeb(request, book, 'ftp://example.org/a', '正文。'), /仅支持 http 与 https/)
  await assert.rejects(addWeb(request, book, 'not a url', '正文。'), /URL 无效/)
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.length, 0)
})

test('T03-B: the requested address is stored and the final address is recorded separately', { timeout: 15000 }, async t => {
  const { request } = await webWorkspace(t)
  const book = await request('POST', '/api/notebooks', { name: '请求与最终' })
  const created = await addWeb(request, book, 'https://example.org/requested', '正文。')
  const detail = await request('GET', `/api/sources/${created.id}`)
  // `url` is the address the user asked for, which is what a refresh replays.
  assert.equal(detail.source.url, 'https://example.org/requested')
  // `final_url` records where the fetch landed, when it is known.
  assert.ok(detail.source.final_url === null || typeof detail.source.final_url === 'string')
})

// Review fix. A credentialed address must never become a stored provenance or
// an identity, not only be refused at fetch time.
test('FIX: a web address carrying credentials is refused before anything is stored', { timeout: 15000 }, async t => {
  const { request } = await webWorkspace(t)
  const book = await request('POST', '/api/notebooks', { name: '凭据' })
  await assert.rejects(
    request('POST', '/api/sources', {
      notebook_id: book.id, title: '带凭据', kind: 'web',
      url: 'https://user:secret@example.org/page', content: '正文。',
    }),
    /用户名或密码/,
  )
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.length, 0)
})

// T05-A. A public video can yield a timed caption track or only its description.
// The two must stay distinguishable, and a description must never offer
// per-sentence time jumping.
async function mediaSource(app, request, book, mediaKind, cues, note = null) {
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '公开视频', kind: 'web', url: `https://example.org/${mediaKind}`, content: '正文。',
  })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE sources SET media_kind=?, media_cues=?, media_note=? WHERE id=?').run(
      mediaKind, cues ? JSON.stringify(cues) : null, note, source.id,
    )
  } finally { db.close() }
  return source
}

test('T05-A: a caption source keeps its timings and a description source has none', { timeout: 15000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '媒体来源' })
  const cues = [
    { start_ms: 1000, end_ms: 3000, text: '第一句。' },
    { start_ms: 4000, end_ms: 6000, text: '第二句。' },
  ]
  const caption = await mediaSource(app, request, book, 'caption', cues)
  const description = await mediaSource(app, request, book, 'description', null)

  const captionDetail = await request('GET', `/api/sources/${caption.id}`)
  assert.equal(captionDetail.source.media_kind, 'caption')
  assert.deepEqual(captionDetail.source.media_cues, cues)

  const descriptionDetail = await request('GET', `/api/sources/${description.id}`)
  assert.equal(descriptionDetail.source.media_kind, 'description')
  // No timings at all, so nothing may offer a per-sentence jump.
  assert.equal(descriptionDetail.source.media_cues, null)

  // An ordinary page is neither, and must not be labelled as a video.
  const page = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '普通网页', kind: 'web', url: 'https://example.org/plain', content: '正文。',
  })
  const pageDetail = await request('GET', `/api/sources/${page.id}`)
  assert.equal(pageDetail.source.media_kind, null)
  assert.equal(pageDetail.source.media_cues, null)
  assert.equal(pageDetail.source.media_note, null)
})

// T05-B. A failed caption expectation must leave an explanation of its own, so
// the reader can say why the text is not a transcript instead of claiming there
// never was a track.
test('T05-B: a failed caption track leaves an explanation next to the media kind', { timeout: 15000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '媒体说明' })

  const failed = '字幕轨下载失败（地址可能已失效）；正文为视频简介，不是完整转写。'
  const description = await mediaSource(app, request, book, 'description', null, failed)
  const detail = await request('GET', `/api/sources/${description.id}`)
  assert.equal(detail.source.media_kind, 'description')
  assert.equal(detail.source.media_note, failed)
  assert.equal(detail.source.media_cues, null)

  const noTimings = '字幕没有时间点；可以查看全文，但不能逐句跳转。'
  const transcript = await mediaSource(app, request, book, 'caption', null, noTimings)
  assert.equal((await request('GET', `/api/sources/${transcript.id}`)).source.media_note, noTimings)

  // A track that parsed with timings needs no fallback note.
  const caption = await mediaSource(app, request, book, 'caption', [{ start_ms: 0, end_ms: 1000, text: '甲。' }])
  assert.equal((await request('GET', `/api/sources/${caption.id}`)).source.media_note, null)
})

// R2-T02. The notebook JSON exchange follows the same identity rule as the live
// entry points: a web source is its requested address, so two addresses that
// serve the same words stay two sources and each restored citation keeps
// pointing at its own source. When the workspace's current text for one address
// has moved on, the bundle's older body is restored as its own snapshot instead
// of silently replacing what the workspace has now, and re-importing the same
// bundle stays one snapshot per body.
test('R2-T02: a notebook bundle keeps web addresses apart and restores a moved body as its own snapshot', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '身份交换' })
  const body = '同一篇正文：样本 A 的测量值是 42 mM。'
  const alpha = await create(request, book, { title: '发布者甲', kind: 'web', url: 'https://alpha.example/paper', content: body })
  const beta = await create(request, book, { title: '发布者乙', kind: 'web', url: 'https://beta.example/paper', content: body })
  assert.notEqual(alpha.id, beta.id)

  // One answer cites both sources, so a collapse would cross the two citations.
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: '引用不串' })
  const chunk = {}
  for (const [name, source] of [['alpha', alpha], ['beta', beta]]) chunk[name] = (await request('GET', endpoint(source))).chunks[0]
  const citations = [
    { label: 1, chunk_id: chunk.alpha.id, source_id: alpha.id, source_title: alpha.title, page: null, content: chunk.alpha.content, content_hash: chunk.alpha.content_hash },
    { label: 2, chunk_id: chunk.beta.id, source_id: beta.id, source_title: beta.title, page: null, content: chunk.beta.content, content_hash: chunk.beta.content_hash },
  ]
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const insert = db.prepare('INSERT INTO messages(id,session_id,role,content,citations,created_at) VALUES(?,?,?,?,?,?)')
    insert.run(randomUUID(), session.id, 'user', '两份资料各引一次。', '[]', '2026-12-11T00:00:00Z')
    insert.run(randomUUID(), session.id, 'assistant', '两条引用 [1][2]', JSON.stringify(citations), '2026-12-11T00:00:01Z')
  } finally { db.close() }
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)

  // Two addresses with the same words restore as two sources.
  const imported = await request('POST', '/api/import', { bundle })
  const restored = await request('GET', workspace(imported))
  assert.deepEqual(restored.sources.map(s => s.url).sort(), ['https://alpha.example/paper', 'https://beta.example/paper'])
  const byUrl = new Map(restored.sources.map(s => [s.url, s]))
  assert.notEqual(byUrl.get('https://alpha.example/paper').id, byUrl.get('https://beta.example/paper').id, 'the two addresses must stay two sources')

  // The restored answer's citations follow their own source, never both to one.
  const check = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const message = check.prepare("SELECT citations FROM messages m JOIN sessions s ON s.id=m.session_id WHERE s.notebook_id=? AND m.role='assistant'").get(imported.id)
    const parsed = JSON.parse(message.citations)
    const urlOf = check.prepare('SELECT url FROM sources WHERE id=?')
    assert.deepEqual(parsed.map(c => urlOf.get(c.source_id).url), ['https://alpha.example/paper', 'https://beta.example/paper'])
    assert.deepEqual(parsed.map(c => c.content), citations.map(c => c.content))
    for (const source of restored.sources) {
      const detail = await request('GET', endpoint(source))
      assert.ok(detail.chunks.length > 0)
      assert.ok(detail.chunks.every(item => item.source_id === source.id))
    }
  } finally { check.close() }

  // The workspace's current text for alpha moves on. The bundle still carries
  // the older body: importing it keeps both, and the current text is untouched.
  const moved = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try { moved.prepare('UPDATE sources SET content=?, content_hash=? WHERE id=?').run('刷新后的新正文。', 'f'.repeat(64), alpha.id) } finally { moved.close() }
  const later = await request('POST', '/api/import', { bundle })
  const snapshotView = await request('GET', workspace(later))
  const snapshot = snapshotView.sources.find(s => s.url === 'https://alpha.example/paper')
  assert.ok(snapshot, JSON.stringify(snapshotView.sources.map(s => s.url)))
  assert.notEqual(snapshot.id, alpha.id, 'the moved body is a second snapshot, not the current source')
  assert.equal((await request('GET', endpoint(alpha))).content, '刷新后的新正文。', 'the workspace current text must not be overwritten')
  assert.equal((await request('GET', endpoint(snapshot))).content, body, 'the bundle body stays readable as its own snapshot')

  // Re-importing the same bundle stays one snapshot per body.
  const total = (await request('GET', '/api/sources')).items.length
  const third = await request('POST', '/api/import', { bundle })
  assert.equal((await request('GET', workspace(third))).sources.length, 2)
  assert.equal((await request('GET', '/api/sources')).items.length, total)

  // An older bundle that carries no address for a web entry still imports,
  // conservatively identified by its body instead of being rejected.
  const legacy = structuredClone(bundle)
  legacy.sources.find(item => item.source.url === 'https://beta.example/paper').source.url = null
  const legacyImport = await request('POST', '/api/import', { bundle: legacy })
  const legacySources = (await request('GET', workspace(legacyImport))).sources
  assert.ok(legacySources.length >= 1)

  // A broken bundle publishes nothing: no half notebook is left behind.
  const notebooks = (await request('GET', '/api/notebooks')).length
  const broken = structuredClone(bundle)
  broken.sources[0].content = '被改过的正文'
  await assert.rejects(request('POST', '/api/import', { bundle: broken }), /正文与页面内容不一致/)
  assert.equal((await request('GET', '/api/notebooks')).length, notebooks, 'a failed import must not leave a notebook')
})

// R2-T03. A caption track's kind, timings and fallback note travel with the
// body through the notebook exchange. The import validates the coordinates and
// the order, and refuses a track whose text is not in the body it claims to
// caption, so restored cues can never be paired with unrelated text.
test('R2-T03: the caption track and its timings survive the notebook exchange, and a bad track is refused', { timeout: 30_000 }, async t => {
  const app = await startCore()
  const clean = await startCore()
  t.after(app.cleanup)
  t.after(clean.cleanup)
  const request = app.core.request.bind(app.core)
  const target = clean.core.request.bind(clean.core)
  const book = await request('POST', '/api/notebooks', { name: '媒体交换' })
  const body = '[00:01] 第一句。\n[00:04] 第二句。'
  const source = await create(request, book, { title: '视频资料', kind: 'web', url: 'https://video.example/watch?v=fixture', content: body })
  const cues = [
    { start_ms: 1000, end_ms: 3000, text: '第一句。' },
    { start_ms: 4000, end_ms: 6000, text: '第二句。' },
  ]
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE sources SET final_url=?, media_kind=?, media_cues=?, media_note=? WHERE id=?').run(
      'https://video.example/landing', 'caption', JSON.stringify(cues), '字幕来自夹具。', source.id,
    )
  } finally { db.close() }
  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)

  // A clean workspace restores the whole snapshot, not only the text.
  const imported = await target('POST', '/api/import', { bundle })
  const restored = (await target('GET', workspace(imported))).sources[0]
  const detail = await target('GET', endpoint(restored))
  assert.equal(detail.source.final_url, 'https://video.example/landing')
  assert.equal(detail.source.media_kind, 'caption')
  assert.deepEqual(detail.source.media_cues, cues, 'the time points must arrive intact')
  assert.equal(detail.source.media_note, '字幕来自夹具。')
  assert.equal(detail.content, body)

  // Timings that run backwards are refused, not imported.
  const backwards = structuredClone(bundle)
  backwards.sources.find(item => item.source.id === source.id).source.media_cues = [{ start_ms: 6000, end_ms: 1000, text: '倒置。' }]
  await assert.rejects(target('POST', '/api/import', { bundle: backwards }), /时间点/)

  // A cue whose text is not in the body it claims to caption is refused.
  const mismatched = structuredClone(bundle)
  mismatched.sources.find(item => item.source.id === source.id).source.media_cues = [{ start_ms: 0, end_ms: 1000, text: '不在正文里的句子。' }]
  await assert.rejects(target('POST', '/api/import', { bundle: mismatched }), /正文/)

  // Only a caption track may carry timed cues.
  const described = structuredClone(bundle)
  described.sources.find(item => item.source.id === source.id).source.media_kind = 'description'
  await assert.rejects(target('POST', '/api/import', { bundle: described }), /字幕/)

  // No refused import left a second notebook behind.
  assert.equal((await target('GET', '/api/notebooks')).length, 1)
})
