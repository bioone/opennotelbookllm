import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import { mockProvider, root, startCore } from './fixtures.mjs'

async function finished(request, receipt) {
  for (let tries = 0; tries < 200; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`Import did not finish: ${receipt.id}`)
}

async function connect(request, model) {
  await request('POST', '/api/providers', {
    name: 'Import fixture', kind: 'openai', base_url: model.base_url, chat_model: 'fixture-chat',
    embedding_model: 'fixture-embed', api_key: 'fixture-import-key-do-not-persist', is_default: true,
  })
}

test('an import publishes shared text, chunks, and insights only after all selected work succeeds', { timeout: 15_000 }, async () => {
  const app = await startCore()
  let failing = true
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const model = await mockProvider({ reply: async payload => {
    assert.match(payload.messages.at(-1).content, /Only this item belongs in the request/)
    if (payload.messages[0].content.includes('Second selected prompt') && failing) {
      entered.resolve()
      await release.promise
      throw Error('fixture failure')
    }
    return 'Prepared insight'
  } })
  try {
    const request = app.core.request.bind(app.core)
    await connect(request, model)
    const [a, b, excluded] = await Promise.all(['First', 'Second', 'Excluded'].map(name => request('POST', '/api/notebooks', { name })))
    const [one, two] = await Promise.all(['First selected prompt', 'Second selected prompt'].map(prompt =>
      request('POST', '/api/transformations', { name: prompt, title: prompt, prompt })))
    const [receipt] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'text', title: 'Unpublished item', content: 'Only this item belongs in the request' }],
      notebook_ids: [a.id, b.id], transformation_ids: [one.id, two.id], embed: false,
    })
    await Promise.race([entered.promise, delay(4_000, undefined, { ref: false }).then(() => assert.fail('second transformation not dispatched'))])
    assert.deepEqual((await request('GET', `/api/jobs/${receipt.id}`)).progress, { done: 1, total: 2 })
    assert.deepEqual((await request('GET', '/api/sources')).items, [])
    release.resolve()
    const failed = await finished(request, receipt)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.retryable, true)
    assert.match(failed.error, /Second selected prompt.*HTTP 400/)
    assert.deepEqual((await request('GET', '/api/sources')).items, [])
    failing = false
    const retry = () => request('POST', `/api/jobs/${failed.id}/retry`, {})
    const [retried, duplicate] = await Promise.all([retry(), retry()])
    assert.equal(retried.id, duplicate.id)
    const done = await finished(request, retried)
    assert.equal(done.status, 'completed', done.error)
    assert.equal(done.retry_of, failed.id)
    const { source_id } = done.result
    const items = (await request('GET', '/api/sources')).items
    assert.equal(items.length, 1)
    assert.deepEqual([...items[0].notebook_ids].sort(), [a.id, b.id].sort())
    assert.equal(items[0].chunk_count, 1)
    const read = book => request('GET', `/api/notebooks/${book.id}/sources/${source_id}/insights`)
    assert.deepEqual((await read(a)).map(i => i.title).sort(), [one.title, two.title].sort())
    assert.deepEqual(await read(b), await read(a))
    await assert.rejects(read(excluded), /笔记本中的资料/)
    assert.equal(model.calls.length, 4)
  } finally { release.resolve(); await app.cleanup(); await model.close() }
})

test('import embedding honors persisted Ask, Always, and Never without publishing a failed index', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  let rejectEmbedding = false
  const model = await mockProvider({ beforeEmbed: () => {
    if (rejectEmbedding) throw Error('index rejected')
  } })
  t.after(model.close)
  const request = app.core.request.bind(app.core)
  const submit = async (title, options = {}) => {
    const [receipt] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'text', title, content: `Distinguished fixture: ${title}` }], ...options,
    })
    return finished(request, receipt)
  }
  assert.deepEqual(await request('GET', '/api/source-import-settings'), { default_embedding_option: 'ask' })
  assert.equal((await submit('Local-only without a connection')).status, 'completed')
  await connect(request, model)
  assert.equal((await submit('Use the Ask default')).status, 'completed')
  assert.equal((await submit('Explicitly skip', { embed: false })).status, 'completed')
  assert.equal(model.calls.length, 1)
  const mode = default_embedding_option => request('PATCH', '/api/source-import-settings', { default_embedding_option })
  await mode('always')
  rejectEmbedding = true
  const failed = await submit('No partial publication', { embed: false })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.source_id, null)
  assert.equal(model.calls.length, 2)
  assert.equal((await request('GET', '/api/sources')).items.length, 3)
  await mode('never')
  assert.equal((await submit('Never overrides true', { embed: true })).status, 'completed')
  assert.equal(model.calls.length, 2)
  rejectEmbedding = false
  const success = await finished(request, await request('POST', `/api/jobs/${failed.id}/retry`, {}))
  assert.equal(success.status, 'completed', success.error)
  assert.equal(model.calls.length, 3, 'retry preserves the original embedding choice')
  assert(model.calls.every(call => call.path === '/v1/embeddings'))

  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    assert.deepEqual(db.prepare('SELECT s.title FROM sources s JOIN chunks c ON c.source_id=s.id JOIN embeddings e ON e.chunk_id=c.id ORDER BY s.title').all().map(r => r.title), ['No partial publication', 'Use the Ask default'])
  } finally { db.close() }
  assert.deepEqual(await request('GET', '/api/source-import-settings'), { default_embedding_option: 'never' })
})

test('a link batch keeps per-item receipts and never stores an authenticated web URL', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const privateUrl = 'http://127.0.0.1:1/local'
  const [privateLink, localText, invalidLink] = await request('POST', '/api/source-imports', {
    items: [
      { kind: 'web', url: privateUrl },
      { kind: 'text', title: 'Unaffected sibling', content: 'One independ­ent item in the batch.' },
      { kind: 'web', url: 'https://someone:do-not-persist-url-password@example.com' },
    ], embed: false,
  })
  assert.equal(privateLink.batch_id, invalidLink.batch_id)
  assert.deepEqual([privateLink.position, localText.position, invalidLink.position], [0, 1, 2])
  const [failed, succeeded, invalid] = await Promise.all([privateLink, localText, invalidLink].map(job => finished(request, job)))
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /本机或内网/)
  assert.equal(succeeded.status, 'completed')
  assert.equal(invalid.status, 'failed')
  assert.match(invalid.error, /账户或密码/)
  assert.equal(invalid.retryable, false)
  assert.deepEqual((await request('GET', '/api/sources')).items.map(s => s.title), ['Unaffected sibling'])
  const history = await request('GET', '/api/source-imports')
  assert.deepEqual(history.map(j => j.id).sort(), [privateLink.id, localText.id, invalidLink.id].sort())
  assert(!JSON.stringify(history).includes('do-not-persist-url-password'))
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    assert.deepEqual(db.prepare('SELECT input FROM source_imports WHERE job_id=?').get(invalid.id).input, null)
  } finally { db.close() }
})

test('file import owns a staged snapshot and publishes bytes only with the successful job', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  let failing = true
  const model = await mockProvider({ beforeEmbed: () => { if (failing) throw Error('late index failure') } })
  t.after(model.close)
  await connect(request, model)
  const stage = path.join(app.dataDir, 'import-staging')
  const assets = path.join(app.dataDir, 'assets')
  const key = `${randomUUID()}.txt`
  const original = 'A real file snapshot\r\nThis must be retained byte-for-byte.'
  await mkdir(stage)
  await writeFile(path.join(stage, key), original)
  const [job] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'Selected file.txt', asset: key, title: 'Custom file title' }],
    embed: true,
  })
  assert.equal(job.phase, 'extract')
  assert.deepEqual((await request('GET', '/api/sources')).items, [])
  const prepare = async receipt => {
    const endpoint = `/api/source-imports/${receipt.id}/file`
    assert.deepEqual(await request('GET', endpoint), { asset: key })
    return request('POST', endpoint, { pages: [{ page: null, text: original }] })
  }
  const failed = await finished(request, await prepare(job))
  assert.equal(failed.status, 'failed')
  assert.deepEqual((await request('GET', '/api/sources')).items, [])
  assert.deepEqual(await readdir(assets).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e)), [])
  assert.equal(await readFile(path.join(stage, key), 'utf8'), original)
  failing = false

  const retry = await request('POST', `/api/jobs/${failed.id}/retry`, {})
  assert.equal(retry.phase, 'extract')
  const done = await finished(request, await prepare(retry))
  assert.equal(done.status, 'completed', done.error)
  const detail = await request('GET', `/api/sources/${done.source_id}`)
  assert.equal(detail.source.title, 'Custom file title')
  assert.equal(detail.content, original)
  const saved = path.join(assets, `${done.source_id}.txt`)
  assert.equal(await readFile(saved, 'utf8'), original)
  assert.deepEqual(await readdir(stage), [])
  await request('DELETE', `/api/sources/${done.source_id}`)
  await assert.rejects(readFile(saved), { code: 'ENOENT' })
})

test('global source reads expose committed insights even without a notebook', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const model = await mockProvider({ reply: () => 'Standalone generated summary' })
  t.after(model.close)
  const request = app.core.request.bind(app.core)
  await connect(request, model)
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'text', title: 'Standalone source', content: 'A library-only import with no links.' }],
    transformation_ids: ['builtin-dense-summary'], embed: false,
  })
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  const detail = await request('GET', `/api/sources/${done.source_id}`)
  assert.deepEqual(detail.source.notebook_ids, [])
  const entries = await request('GET', `/api/sources/${done.source_id}/insights`)
  assert.deepEqual(entries.map(x => [x.title, x.content]), [['Dense Summary', 'Standalone generated summary']])
})

test('atomic file publication removes the final copy if SQLite rejects the completion', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const asset = `${randomUUID()}.txt`
  const staged = path.join(app.dataDir, 'import-staging')
  await mkdir(staged)
  await writeFile(path.join(staged, asset), 'File saved only after receipt commit.')
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`CREATE TRIGGER reject_import_commit BEFORE UPDATE ON jobs
      WHEN NEW.kind='source_import' AND NEW.status='completed' BEGIN SELECT RAISE(ABORT,'fixture completion write failed'); END;`)
    const [receipt] = await request('POST', '/api/source-imports', { items: [{ kind: 'file', asset, name: 'File receipt.txt' }] })
    const failed = await finished(request, await request('POST', `/api/source-imports/${receipt.id}/file`, { pages: [{ page: null, text: 'File saved only after receipt commit.' }] }))
    assert.equal(failed.status, 'failed')
    assert.equal(failed.retryable, true)
    assert.equal(failed.phase, 'publish')
    assert.deepEqual(await readdir(path.join(app.dataDir, 'assets')), [])
    assert.deepEqual(await readdir(staged), [asset])
    for (const table of ['sources', 'chunks', 'source_insights', 'embeddings', 'notebook_sources']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0, table)
    }
    const cancelled = await request('POST', `/api/jobs/${receipt.id}/cancel`, {})
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.retryable, false)
    assert.deepEqual(await readdir(staged), [])
  } finally { db.close() }
})

test('reopening after interrupted file processing keeps retry input but removes unpublished originals and never replays a model', { timeout: 15_000 }, async () => {
  const app = await startCore()
  let reopened
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const model = await mockProvider({ beforeEmbed: async () => { entered.resolve(); await release.promise } })
  const request = app.core.request.bind(app.core)
  try {
    await connect(request, model)
    await request('PATCH', '/api/source-import-settings', { default_embedding_option: 'always' })
    const asset = `${randomUUID()}.txt`, original = 'File snapshot for explicit replay after a crash.'
    const staged = path.join(app.dataDir, 'import-staging'), assets = path.join(app.dataDir, 'assets')
    await mkdir(staged)
    await writeFile(path.join(staged, asset), original)
    const [receipt] = await request('POST', '/api/source-imports', { items: [{ kind: 'file', asset, name: 'Interrupted.txt' }] })
    await request('POST', `/api/source-imports/${receipt.id}/file`, { pages: [{ page: null, text: original }] })
    await entered.promise
    assert.deepEqual((await request('GET', '/api/sources')).items, [])
    const exit = once(app.core.child, 'exit')
    assert(app.core.child.kill('SIGKILL'))
    await exit
    release.resolve()

    // Model the narrow crash window after installing an original but before
    // SQLite commits, without manipulating the process or DB mid-commit.
    await mkdir(assets)
    await writeFile(path.join(assets, asset), original)
    reopened = await startCore(app.dataDir)
    const read = reopened.core.request.bind(reopened.core)
    assert.deepEqual(await read('GET', '/api/source-import-settings'), { default_embedding_option: 'always' })
    const [failed] = await read('GET', '/api/source-imports')
    assert.equal(failed.id, receipt.id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.retryable, true)
    assert.match(failed.error, /未自动重试/)
    assert.deepEqual((await read('GET', '/api/sources')).items, [])
    assert.equal(model.calls.length, 1)
    assert.equal(await readFile(path.join(staged, asset), 'utf8'), original)
    assert.deepEqual(await readdir(assets), [])
    for (const name of (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))) {
      assert(!(await readFile(path.join(app.dataDir, name))).includes(Buffer.from('fixture-import-key-do-not-persist')))
    }
    const retry = await read('POST', `/api/jobs/${failed.id}/retry`, {})
    const done = await finished(read, await read('POST', `/api/source-imports/${retry.id}/file`, { pages: [{ page: null, text: original }] }))
    assert.equal(done.status, 'completed', done.error)
    assert.equal(model.calls.length, 2)
  } finally { release.resolve(); await reopened?.cleanup(); await app.cleanup(); await model.close() }
})

test('a full retained import queue asks the user to discard before admitting more input', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const submit = count => request('POST', '/api/source-imports', {
    items: Array.from({ length: count }, (_, index) => ({ kind: 'web', url: `http://127.0.0.1/denied-${index}` })), embed: false,
  })
  await assert.rejects(submit(51), /1 至 50/)
  const groups = [await submit(50), await submit(50)]
  for (let tries = 0; tries < 200; tries++) {
    const jobs = await request('GET', '/api/source-imports')
    if (jobs.every(job => job.status === 'failed')) break
    await delay(20)
  }
  const retryable = (await request('GET', '/api/source-imports')).filter(job => job.retryable)
  assert.equal(retryable.length, 100)
  await assert.rejects(submit(1), /丢弃/)
  await request('POST', `/api/jobs/${groups[0][0].id}/cancel`, {})
  const [next] = await submit(1)
  assert.equal((await finished(request, next)).status, 'failed')
})

// T03-A. Two PDFs whose extracted text is byte-identical but whose figures differ
// must stay two traceable originals. Deduplication now keys on the raw bytes of
// the file this import actually publishes, not on the parsed page text.
const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'agent-handoff', 'fixtures')
const specimen = async name => ({
  name,
  bytes: await readFile(path.join(fixtures, name)),
})
const SAME_TEXT = 'Figure 1. Same extracted caption.'

test('PDF identity: same text with different graphics stays two sources with their own originals', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const stage = path.join(app.dataDir, 'import-staging')
  const assets = path.join(app.dataDir, 'assets')
  await mkdir(stage)
  const a = await specimen('same-text-bars-a.pdf')
  const b = await specimen('same-text-bars-b.pdf')
  const book = await request('POST', '/api/notebooks', { name: 'Same text, different figures' })

  // Publish both through the real file handoff, each with its own staging UUID.
  const publish = async ({ name, bytes }) => {
    const key = `${randomUUID()}.pdf`
    await writeFile(path.join(stage, key), bytes)
    const [job] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'file', name, asset: key }], notebook_ids: [book.id], embed: false,
    })
    assert.equal(job.phase, 'extract')
    const done = await finished(request, await request('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: 1, text: SAME_TEXT }],
    }))
    assert.equal(done.status, 'completed', done.error)
    return done.source_id
  }

  const idA = await publish(a)
  const idB = await publish(b)
  assert.notEqual(idA, idB, 'different originals were merged')

  // The public body hash is still the parsed-text digest, so both are equal.
  const [detailA, detailB] = await Promise.all([idA, idB].map(id => request('GET', `/api/sources/${id}`)))
  assert.equal(detailA.content, SAME_TEXT)
  assert.equal(detailA.content, detailB.content, 'precondition: equal extracted text')
  assert.equal(detailA.source.content_hash, detailB.source.content_hash)

  // Each source keeps its own chunks, and their IDs never overlap.
  const chunkIds = detail => detail.chunks.map(chunk => chunk.id)
  assert.ok(chunkIds(detailA).length > 0)
  assert.deepEqual(chunkIds(detailA).filter(id => chunkIds(detailB).includes(id)), [])

  // Reading each original by its own source ID returns its own bytes.
  const savedSha = async id => createHash('sha256').update(await readFile(path.join(assets, `${id}.pdf`))).digest('hex')
  const fixtureSha = ({ bytes }) => createHash('sha256').update(bytes).digest('hex')
  assert.equal(await savedSha(idA), fixtureSha(a), 'reader opened the wrong original for A')
  assert.equal(await savedSha(idB), fixtureSha(b), 'reader opened the wrong original for B')
  assert.notEqual(await savedSha(idA), await savedSha(idB))
  assert.deepEqual((await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.map(s => s.id).sort(), [idA, idB].sort())
})

test('PDF identity: a renamed copy reuses the canonical source and a pages-only request cannot impersonate it', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage)
  const a = await specimen('same-text-bars-a.pdf')
  const [n1, n2] = await Promise.all(['First', 'Second'].map(name => request('POST', '/api/notebooks', { name })))

  const publish = async (name, bytes, notebookId) => {
    const key = `${randomUUID()}.pdf`
    await writeFile(path.join(stage, key), bytes)
    const [job] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'file', name, asset: key }], notebook_ids: [notebookId], embed: false,
    })
    const done = await finished(request, await request('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: 1, text: SAME_TEXT }],
    }))
    assert.equal(done.status, 'completed', done.error)
    return done.source_id
  }

  const idA = await publish('original-name.pdf', a.bytes, n1.id)
  // Same bytes under a different name and a different staging UUID.
  const renamed = await publish('same-bytes-another-name.pdf', a.bytes, n2.id)
  assert.equal(renamed, idA, 'identical original was duplicated')
  assert.deepEqual((await request('GET', `/api/sources/${idA}`)).source.notebook_ids.sort(), [n1.id, n2.id].sort())

  // A pages-only PDF carries no verified bytes, so equal text must not bind it
  // to the physical original.
  const snapshot = await request('POST', '/api/sources', {
    notebook_id: n1.id, title: 'Parsed snapshot only', kind: 'pdf',
    pages: [{ page: 1, text: SAME_TEXT }],
  })
  assert.notEqual(snapshot.id, idA, 'a text snapshot impersonated a verified original')
  assert.deepEqual((await request('GET', '/api/sources')).items.length, 2)
})

// T03-A / A04. Retry, failure and interruption boundaries around the hashed
// snapshot and the published original.
const pdfFixture = async name => readFile(path.join(fixtures, name))
const PDF_TEXT = 'Figure 1. Same extracted caption.'

test('A04: an embedding failure leaves no final original, and the retry publishes the same bytes', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  let failing = true
  const model = await mockProvider({ beforeEmbed: () => { if (failing) throw Error('late index failure') } })
  t.after(model.close)
  const request = app.core.request.bind(app.core)
  await connect(request, model)
  const stage = path.join(app.dataDir, 'import-staging')
  const assets = path.join(app.dataDir, 'assets')
  await mkdir(stage)
  const bytes = await pdfFixture('same-text-bars-a.pdf')
  const key = `${randomUUID()}.pdf`
  await writeFile(path.join(stage, key), bytes)

  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'bars-a.pdf', asset: key }], embed: true,
  })
  const handoff = id => request('POST', `/api/source-imports/${id}/file`, { pages: [{ page: 1, text: PDF_TEXT }] })
  const failed = await finished(request, await handoff(receipt.id))
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)
  // Nothing was published, and no hashed snapshot was left behind.
  assert.deepEqual(await readdir(assets).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e)), [])
  assert.deepEqual((await readdir(stage)).filter(name => name.endsWith('.snapshot')), [])
  // The staged input survives so the retry can use it.
  assert.equal(await readFile(path.join(stage, key)).then(b => b.equals(bytes)), true)

  failing = false
  const retry = await request('POST', `/api/jobs/${failed.id}/retry`, {})
  const done = await finished(request, await handoff(retry.id))
  assert.equal(done.status, 'completed', done.error)
  // The published original is exactly the staged bytes, and the stage is clean.
  assert.equal(await readFile(path.join(assets, `${done.source_id}.pdf`)).then(b => b.equals(bytes)), true)
  assert.deepEqual(await readdir(stage), [])
  assert.deepEqual(await readdir(assets), [`${done.source_id}.pdf`])
})

test('A04: two concurrent retries of one failed job return the same receipt', { timeout: 20_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const model = await mockProvider({ beforeEmbed: () => { throw Error('late index failure') } })
  t.after(model.close)
  const request = app.core.request.bind(app.core)
  await connect(request, model)
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage)
  const bytes = await pdfFixture('same-text-bars-b.pdf')
  const key = `${randomUUID()}.pdf`
  await writeFile(path.join(stage, key), bytes)
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'bars-b.pdf', asset: key }], embed: true,
  })
  const failed = await finished(request, await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: [{ page: 1, text: PDF_TEXT }],
  }))
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)

  // A double click must not create two jobs from one parent.
  const [first, second] = await Promise.all([
    request('POST', `/api/jobs/${failed.id}/retry`, {}),
    request('POST', `/api/jobs/${failed.id}/retry`, {}),
  ])
  assert.equal(first.id, second.id, 'concurrent retries must return one receipt')
  const jobs = await request('GET', '/api/source-imports')
  assert.equal(jobs.filter(job => job.retry_of === failed.id).length, 1)
})

test('A04: an interruption after commit keeps the original and reclaims leftover staging', { timeout: 20_000 }, async t => {
  const app = await startCore()
  let reopened
  t.after(async () => { await reopened?.cleanup(); await app.cleanup() })
  const request = app.core.request.bind(app.core)
  const stage = path.join(app.dataDir, 'import-staging')
  const assets = path.join(app.dataDir, 'assets')
  await mkdir(stage)
  const bytes = await pdfFixture('same-text-bars-a.pdf')
  const key = `${randomUUID()}.pdf`
  await writeFile(path.join(stage, key), bytes)
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'bars-a.pdf', asset: key }], embed: false,
  })
  const done = await finished(request, await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: [{ page: 1, text: PDF_TEXT }],
  }))
  assert.equal(done.status, 'completed', done.error)
  const original = path.join(assets, `${done.source_id}.pdf`)
  assert.equal(await readFile(original).then(b => b.equals(bytes)), true)
  await app.core.stop()

  // Model the window after the SQLite commit but before staging cleanup: the
  // staged copy and its hashed snapshot are still on disk.
  await writeFile(path.join(stage, key), bytes)
  await writeFile(path.join(stage, `${key}.snapshot`), bytes)
  assert.equal((await readdir(stage)).length, 2)

  reopened = await startCore(app.dataDir)
  const read = reopened.core.request.bind(reopened.core)
  // The committed original must survive, and the leftover staging must be gone.
  assert.equal(await readFile(original).then(b => b.equals(bytes)), true)
  assert.deepEqual(await readdir(stage), [])
  assert.deepEqual((await read('GET', '/api/sources')).items.map(item => item.id), [done.source_id])
})

// T02-A. Sending a recording off the machine is a policy decision. A local
// counting server stands in for a remote destination, so the policy has to
// classify it as remote even though it happens to run on this host.
function nonLoopbackAddress() {
  const addresses = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address)
    }
  }
  return addresses[0]
}

async function countingServer() {
  let hits = 0
  const server = createServer((_req, res) => {
    hits += 1
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ text: '逐字转录的正文。' }))
  })
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  return {
    get hits() { return hits },
    port: server.address().port,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

const AUDIO_FIXTURE = 'crates/notebook-audio-preprocess/tests/fixtures/mono-bare.mp3'

test('T02-A: local-only policy sends no audio to a remote destination, and an explicit allow sends exactly one', { timeout: 30000 }, async t => {
  const address = nonLoopbackAddress()
  assert.ok(address, 'this machine needs a non-loopback address to simulate a remote destination')
  const remote = await countingServer()
  t.after(remote.close)
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const base = `http://${address}:${remote.port}/v1`
  await request('POST', '/api/providers', {
    name: 'Remote STT', kind: 'openai', base_url: base, chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '音频外发' })
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const audio = await readFile(path.join(root, AUDIO_FIXTURE))
  // A staged copy belongs to one import, so each attempt stages its own.
  const submit = async () => {
    const asset = `${randomUUID()}.wav`
    await writeFile(path.join(stage, asset), audio)
    const [receipt] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'file', name: '录音.wav', asset }], notebook_ids: [book.id], embed: false,
    })
    await request('POST', `/api/source-imports/${receipt.id}/file`, { transcribe: true })
    return finished(request, receipt)
  }

  // Default policy: only destinations on this machine.
  assert.deepEqual(await request('GET', '/api/egress-policy'), { audio_egress_policy: 'local_only' })
  const refused = await submit()
  assert.equal(refused.status, 'failed')
  assert.match(refused.error, /仅本机/)
  // The remote endpoint must have seen nothing at all.
  assert.equal(remote.hits, 0, 'a local-only policy must send no request to a remote destination')
  assert.deepEqual((await request('GET', '/api/sources')).items, [])

  // Explicitly allowing remote egress lets exactly one request through.
  assert.deepEqual(await request('PATCH', '/api/egress-policy', { audio_egress_policy: 'allow_remote' }), {
    audio_egress_policy: 'allow_remote',
  })
  const allowed = await submit()
  assert.equal(allowed.status, 'completed', allowed.error)
  assert.equal(remote.hits, 1, 'an explicit allow must send exactly one request')
  const source = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources[0]
  assert.equal((await request('GET', `/api/sources/${source.id}`)).content, '逐字转录的正文。')

  // An unknown policy value is refused rather than silently accepted.
  await assert.rejects(request('PATCH', '/api/egress-policy', { audio_egress_policy: 'anything' }), /local_only 或 allow_remote/)
})

test('T02-A: a loopback destination stays usable under the local-only policy', { timeout: 30000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  let hits = 0
  const server = createServer((_req, res) => {
    hits += 1
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ text: '本机转录。' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  await request('POST', '/api/providers', {
    name: 'Local STT', kind: 'openai', base_url: `http://127.0.0.1:${server.address().port}/v1`,
    chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '本机转写' })
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const asset = `${randomUUID()}.wav`
  await writeFile(path.join(stage, asset), await readFile(path.join(root, AUDIO_FIXTURE)))
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: '录音.wav', asset }], notebook_ids: [book.id], embed: false,
  })
  await request('POST', `/api/source-imports/${receipt.id}/file`, { transcribe: true })
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  assert.equal(hits, 1, 'a loopback destination is local and needs no explicit allow')
})

// T04-A. An anchor names where on a rotated page a phrase sits, and survives zoom.
test('T04-A: a rotated page anchors the right occurrence and the box survives scaling', { timeout: 30000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '锚点' })
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const asset = `${randomUUID()}.pdf`
  await writeFile(path.join(stage, asset), await readFile(path.join(root, 'agent-handoff/fixtures/rotated-two-words.pdf')))
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'rotated.pdf', asset }], notebook_ids: [book.id], embed: false,
  })
  // The real extractor supplies the glyph boxes alongside the page text.
  const { extractFile } = await import('../apps/desktop/electron/extract.mjs')
  const extracted = await extractFile(path.join(stage, asset))
  await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: extracted.pages.map(page => ({ page: page.page, text: page.text })),
    geometry: Object.fromEntries(extracted.pages.filter(page => page.geometry).map(page => [String(page.page), page.geometry])),
  })
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  const source = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources[0]

  const first = await request('GET', `/api/sources/${source.id}/anchors?page=1&phrase=signal&occurrence=0`)
  const second = await request('GET', `/api/sources/${source.id}/anchors?page=1&phrase=signal&occurrence=1`)
  // The same word twice on one page must produce two different anchors.
  assert.equal(first.page, 1)
  assert.equal(first.occurrence, 0)
  assert.equal(second.occurrence, 1)
  assert.notDeepEqual([first.x, first.y], [second.x, second.y])
  // Normalized, so a renderer can multiply by whatever size it drew.
  for (const value of [first.x, first.y, first.width, first.height]) {
    assert.ok(value > 0 && value < 1, `out of normalized range: ${value}`)
  }
  // A third occurrence and an absent phrase do not exist.
  await assert.rejects(request('GET', `/api/sources/${source.id}/anchors?page=1&phrase=signal&occurrence=2`), /没有这个短语/)
  await assert.rejects(request('GET', `/api/sources/${source.id}/anchors?page=1&phrase=absent`), /没有这个短语/)
  // A page with no stored geometry cannot be anchored, and says so.
  await assert.rejects(request('GET', `/api/sources/${source.id}/anchors?page=9&phrase=signal`), /页内定位/)
})

// T11-D. An address that serves a PDF is no longer refused with "download it
// first": the core fetches it once, stages the bytes, and the desktop extracts
// its pages exactly as it does for a picked file — so the identity is the digest
// of those bytes.
//
// The fetch itself cannot appear in this suite. The public fetcher refuses every
// non-public address, so a loopback fixture is impossible by design, and a test
// that only reached the network would not be a test. `providers.rs` pins the
// classification (what a content type and an address mean) with unit tests; this
// test owns everything after the bytes exist, starting from exactly the state a
// successful fetch leaves behind. The address is a dead port on purpose: if the
// extraction pass ever fetched again, the job would fail instead of completing.
test('T11-D: a web item whose PDF is already staged publishes by byte identity without fetching again', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const stage = path.join(app.dataDir, 'import-staging')
  const assets = path.join(app.dataDir, 'assets')
  await mkdir(stage, { recursive: true })
  const bytes = await pdfFixture('same-text-bars-a.pdf')
  const key = `${randomUUID()}.pdf`
  await writeFile(path.join(stage, key), bytes)
  const address = 'http://127.0.0.1:1/paper.pdf'
  const book = await request('POST', '/api/notebooks', { name: 'PDF 链接' })

  // Begin with an ordinary staged file, then rewrite the item into the state the
  // fetch leaves behind: a web item whose bytes are already staged.
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name: 'paper.pdf', asset: key }], notebook_ids: [book.id], embed: false,
  })
  assert.equal(receipt.phase, 'extract')
  assert.deepEqual(await request('GET', `/api/source-imports/${receipt.id}/file`), { asset: key })
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE source_imports SET input=? WHERE job_id=?').run(
      JSON.stringify({ kind: 'web', url: address, title: '链接标题', staged: key }), receipt.id)
  } finally { db.close() }

  // The real extractor reads the staged bytes, exactly as it would a picked file.
  const { extractFile } = await import('../apps/desktop/electron/extract.mjs')
  const extracted = await extractFile(path.join(stage, key))
  const done = await finished(request, await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: extracted.pages.map(page => ({ page: page.page, text: page.text })),
    geometry: Object.fromEntries(extracted.pages.filter(page => page.geometry).map(page => [String(page.page), page.geometry])),
  }))
  assert.equal(done.status, 'completed', done.error)
  const source = (await request('GET', `/api/sources/${done.source_id}`)).source
  // A fetched PDF is a PDF source, and the address it came from is kept.
  assert.equal(source.kind, 'pdf')
  assert.equal(source.title, '链接标题')
  assert.equal(source.url, address)
  // The published original is exactly the staged bytes, and the stage is clean.
  assert.equal(await readFile(path.join(assets, `${done.source_id}.pdf`)).then(b => b.equals(bytes)), true)
  assert.deepEqual(await readdir(stage), [])
  assert.deepEqual(await readdir(assets), [`${done.source_id}.pdf`])
})

// R2-T01. Two addresses that serve the same words are two provenances, not
// one source: identity is the canonical requested URL, the final address is
// review information kept beside it, and a repeat import of the same address
// still deduplicates. The fetch reaches a loopback fixture through the
// debug-only transport map, so the production public-address guard is never
// weakened: an address that is not in the map (including a plain loopback one)
// still goes through the real resolution path and is refused.
test('R2-T01: two web addresses with the same body stay two sources with requested/final provenance', { timeout: 30_000 }, async t => {
  const body = 'The exact same fixture text is published by two distinct sources.'
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://fixture-alpha.example/landing' })
      res.end()
      return
    }
    if (req.url === '/landing' || req.url === '/body') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<html><head><title>同一个标题</title></head><body><p>${body}</p></body></html>`)
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const mapPath = path.join(os.tmpdir(), `on-web-fixture-${randomUUID()}.json`)
  await writeFile(mapPath, JSON.stringify({
    'https://fixture-alpha.example/paper': `${origin}/redirect`,
    'https://fixture-alpha.example/landing': `${origin}/landing`,
    'https://fixture-beta.example/body': `${origin}/body`,
  }))
  const previous = process.env.ON_WEB_FIXTURE_MAP
  process.env.ON_WEB_FIXTURE_MAP = mapPath
  const app = await startCore()
  t.after(async () => {
    await app.cleanup()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    if (previous === undefined) delete process.env.ON_WEB_FIXTURE_MAP
    else process.env.ON_WEB_FIXTURE_MAP = previous
    await rm(mapPath, { force: true })
  })
  const request = app.core.request.bind(app.core)

  const [alpha, beta] = await request('POST', '/api/source-imports', {
    items: [
      { kind: 'web', url: 'https://fixture-alpha.example/paper' },
      { kind: 'web', url: 'https://fixture-beta.example/body' },
    ], embed: false,
  })
  const [firstDone, secondDone] = await Promise.all([alpha, beta].map(job => finished(request, job)))
  assert.equal(firstDone.status, 'completed', firstDone.error)
  assert.equal(secondDone.status, 'completed', secondDone.error)

  const sources = (await request('GET', '/api/sources')).items
  assert.equal(sources.length, 2, JSON.stringify(sources.map(source => [source.title, source.url, source.final_url])))
  const first = sources.find(source => source.url === 'https://fixture-alpha.example/paper')
  const second = sources.find(source => source.url === 'https://fixture-beta.example/body')
  assert.ok(first && second, 'the requested address is the stored provenance')
  assert.notEqual(first.id, second.id, 'the same body under two addresses is two sources')
  assert.equal(first.content_hash, second.content_hash, 'the body is the same, only the provenance differs')
  assert.equal(first.final_url, 'https://fixture-alpha.example/landing', 'the redirect landing is kept apart from the requested address')
  assert.equal(second.final_url, 'https://fixture-beta.example/body')
  assert.equal(firstDone.result.url, 'https://fixture-alpha.example/paper')
  assert.equal(firstDone.result.final_url, 'https://fixture-alpha.example/landing')

  // Each source owns its own searchable chunks; the shared body did not collapse them.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const chunked = db.prepare('SELECT s.url, COUNT(c.id) AS n FROM sources s LEFT JOIN chunks c ON c.source_id=s.id GROUP BY s.id ORDER BY s.url').all()
    assert.deepEqual(chunked.map(row => [row.url, row.n > 0]), [
      ['https://fixture-alpha.example/paper', true],
      ['https://fixture-beta.example/body', true],
    ])
  } finally { db.close() }

  // The same address stays the same source.
  const [again] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'web', url: 'https://fixture-alpha.example/paper' }], embed: false,
  })
  const repeated = await finished(request, again)
  assert.equal(repeated.status, 'completed', repeated.error)
  assert.equal(repeated.result.created, false)
  assert.equal((await request('GET', '/api/sources')).items.length, 2)

  // A failed sibling publishes nothing, and the fixture map does not weaken the
  // real guard: an unmapped loopback address is still refused by the fetcher.
  const [repeat, denied] = await request('POST', '/api/source-imports', {
    items: [
      { kind: 'web', url: 'https://fixture-beta.example/body' },
      { kind: 'web', url: 'http://127.0.0.1:9/local' },
    ], embed: false,
  })
  const [repeatDone, deniedDone] = await Promise.all([finished(request, repeat), finished(request, denied)])
  assert.equal(repeatDone.status, 'completed', repeatDone.error)
  assert.equal(deniedDone.status, 'failed')
  assert.match(deniedDone.error, /本机或内网/)
  assert.equal((await request('GET', '/api/sources')).items.length, 2, 'a denied sibling publishes nothing')
})

// R2-T03. A fetched video page carries its media with its body: the caption
// track, its timings and the fallback note are committed in the same publish,
// and a refresh that finds a description or an ordinary page clears the old
// track instead of leaving it beside the new text. A failed refresh keeps the
// last complete snapshot, body and media together.
test('R2-T03: a batch web import commits the caption track with the body, and a refresh replaces or clears it', { timeout: 60_000 }, async t => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n第一句字幕。\n\n00:00:04.000 --> 00:00:06.000\n第二句字幕。\n'
  let mode = 'caption'
  const server = createServer((req, res) => {
    if (req.url === '/watch') {
      if (mode === 'fail') { res.writeHead(500); res.end('fixture failure'); return }
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (mode === 'caption') {
        res.end('<html><body><script>var ytInitialPlayerResponse = {"videoDetails":{"title":"夹具视频","shortDescription":"简介文本。"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"languageCode":"zh-Hans","baseUrl":"https://youtube.com/captions?v=fixture&fmt=vtt"}]}}};</script></body></html>')
      } else if (mode === 'description') {
        res.end('<html><body><script>var ytInitialPlayerResponse = {"videoDetails":{"title":"夹具视频","shortDescription":"只有简介，没有字幕。"}};</script></body></html>')
      } else {
        res.end('<html><head><title>普通页面</title></head><body><p>这是一张普通页面。MODE_ORDINARY</p></body></html>')
      }
      return
    }
    if (req.url === '/captions') {
      res.setHeader('content-type', 'text/vtt; charset=utf-8')
      res.end(vtt)
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const mapPath = path.join(os.tmpdir(), `on-web-fixture-${randomUUID()}.json`)
  await writeFile(mapPath, JSON.stringify({
    'https://youtube.com/watch?v=fixture': `${origin}/watch`,
    'https://youtube.com/captions?v=fixture&fmt=vtt': `${origin}/captions`,
  }))
  const previous = process.env.ON_WEB_FIXTURE_MAP
  process.env.ON_WEB_FIXTURE_MAP = mapPath
  const app = await startCore()
  t.after(async () => {
    await app.cleanup()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    if (previous === undefined) delete process.env.ON_WEB_FIXTURE_MAP
    else process.env.ON_WEB_FIXTURE_MAP = previous
    await rm(mapPath, { force: true })
  })
  const request = app.core.request.bind(app.core)
  const refresh = async sourceId => {
    const receipt = await request('POST', `/api/sources/${sourceId}/reprocess`, {})
    return finished(request, receipt)
  }

  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'web', url: 'https://youtube.com/watch?v=fixture' }], embed: false,
  })
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  const sourceId = done.source_id || done.result.source_id
  const caption = await request('GET', `/api/sources/${sourceId}`)
  assert.equal(caption.source.media_kind, 'caption')
  assert.deepEqual(caption.source.media_cues, [
    { start_ms: 1000, end_ms: 3000, text: '第一句字幕。' },
    { start_ms: 4000, end_ms: 6000, text: '第二句字幕。' },
  ])
  assert.equal(caption.source.media_note, null)
  assert.ok(caption.content.includes('第一句字幕。'))

  // The new caption replaces the old track, timings included.
  mode = 'caption'
  const again = await refresh(sourceId)
  assert.equal(again.status, 'completed', again.error)

  // A description: the timings are gone, and the kind says what arrived.
  mode = 'description'
  const described = await refresh(sourceId)
  assert.equal(described.status, 'completed', described.error)
  const afterDescription = await request('GET', `/api/sources/${sourceId}`)
  assert.equal(afterDescription.source.media_kind, 'description')
  assert.equal(afterDescription.source.media_cues, null)
  assert.ok(afterDescription.content.includes('只有简介'))

  // An ordinary page: the media columns are cleared with the body.
  mode = 'ordinary'
  const ordinary = await refresh(sourceId)
  assert.equal(ordinary.status, 'completed', ordinary.error)
  const afterOrdinary = await request('GET', `/api/sources/${sourceId}`)
  assert.equal(afterOrdinary.source.media_kind, null)
  assert.equal(afterOrdinary.source.media_cues, null)
  assert.equal(afterOrdinary.source.media_note, null)
  assert.ok(afterOrdinary.content.includes('MODE_ORDINARY'))

  // Back to a real caption, then a failed fetch: the last complete snapshot
  // (body and media together) stays readable.
  mode = 'caption'
  const recovered = await refresh(sourceId)
  assert.equal(recovered.status, 'completed', recovered.error)
  const before = await request('GET', `/api/sources/${sourceId}`)
  mode = 'fail'
  const failed = await refresh(sourceId)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(await request('GET', `/api/sources/${sourceId}`), before, 'a failed refresh must not mix generations')
})
