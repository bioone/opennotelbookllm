import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, removeV39Chapters, removeV10Index, removeV11Identity, removeV12NoteOrigins, removeV13WebProvenance, removeV14SourceVersions, removeV15MediaKind, removeV48Connectors, removeV47Explainer, removeV46ResearchReports, removeV45MediaNote, removeV16PageGeometry, removeV17JobSteps, removeV18Artifacts, removeV19Research, removeV20SourceCells, removeV21PodcastLines, removeV22Slides, removeV23Videos, removeV24Learning, removeV25Playback, startCore } from './fixtures.mjs'

async function waitForJob(request, job) {
  for (let attempt = 0; attempt < 150; attempt++) {
    job = await request('GET', `/api/jobs/${job.id}`)
    if (!['queued', 'running'].includes(job.status)) return job
    await delay(20)
  }
  assert.fail(`job did not finish: ${JSON.stringify(job)}`)
}

async function seed(request, server, pages = 18) {
  const book = await request('POST', '/api/notebooks', { name: 'Job workspace' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Independent pages', kind: 'pdf',
    pages: Array.from({ length: pages }, (_, n) => ({ page: n + 1, text: `Binding result on page ${n + 1}.` })),
  })
  const provider = await request('POST', '/api/providers', {
    name: 'Job fixture', kind: 'openai', base_url: server.base_url, chat_model: 'fixture-chat',
    embedding_model: 'fixture-embed', api_key: 'fixture-job-credential-never-persist', is_default: true,
  })
  return { book, source, provider }
}

function readEmbeddings(app) {
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try { return db.prepare('SELECT chunk_id, fingerprint, dimensions, vector FROM embeddings ORDER BY chunk_id').all() }
  finally { db.close() }
}

test('failed embedding retains progress without replacing an earlier index; retry is explicit and deduplicated', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ beforeEmbed: body => {
    if (fail && body.input.length < 16) throw new Error('fixture rejects the second batch')
  } })
  t.after(provider.close)
  let fail = false
  const request = app.core.request.bind(app.core)
  const { book, source } = await seed(request, provider)
  const start = () => request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id })
  assert.equal((await waitForJob(request, await start())).status, 'completed')
  const previous = readEmbeddings(app)
  assert.equal(previous.length, 18)

  fail = true
  const failed = await waitForJob(request, await start())
  assert.equal(failed.status, 'failed')
  assert.deepEqual(readEmbeddings(app), previous)
  assert.match(failed.error, /HTTP 400/)
  assert.equal(failed.phase, 'provider')
  assert.deepEqual(failed.progress, { done: 1, total: 2 })
  assert.equal(failed.retryable, true)
  assert.equal(provider.calls.length, 4, 'no automatic model replay on failure')

  await assert.rejects(request('POST', `/api/jobs/${failed.id}/retry`, { provider_id: 'different-connection' }), /不接受参数/)
  assert.equal(provider.calls.length, 4)

  fail = false
  const retry = () => request('POST', `/api/jobs/${failed.id}/retry`, {})
  const [one, two] = await Promise.all([retry(), retry()])
  assert.equal(one.id, two.id)
  assert.notEqual(one.id, failed.id)
  assert.equal(one.retry_of, failed.id)
  const completed = await waitForJob(request, one)
  assert.equal(completed.status, 'completed', completed.error)
  assert.deepEqual(completed.progress, { done: 2, total: 2 })
  assert.equal((await retry()).id, one.id, 're-sending a receipt request cannot start another paid attempt')
  assert.equal(provider.calls.length, 6)
})

test('failed multi-template command retries the same templates and provider without publishing the first output', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  let fail = true
  const provider = await mockProvider({ reply: body => {
    if (fail && body.messages[0].content.includes('Second fixture instructions')) throw new Error('fixture stops second template')
    return 'Fixture insight'
  } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const { book, source } = await seed(request, provider, 1)
  const first = await request('POST', '/api/transformations', { name: 'First', title: 'First insight', prompt: 'First fixture instructions' })
  const second = await request('POST', '/api/transformations', { name: 'Second', title: 'Second insight', prompt: 'Second fixture instructions' })
  const endpoint = `/api/notebooks/${book.id}/sources/${source.id}/insights`
  const job = await request('POST', endpoint, { transformation_ids: [first.id, second.id] })
  const failed = await waitForJob(request, job)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(await request('GET', endpoint), [])
  assert.deepEqual(failed.progress, { done: 1, total: 2 })
  assert.match(failed.error, /Second insight.*HTTP 400/)

  // A new default must not silently send the original command to another provider.
  const unused = await mockProvider()
  t.after(unused.close)
  await request('POST', '/api/providers', { name: 'New default', kind: 'openai', base_url: unused.base_url, chat_model: 'unused', is_default: true })
  fail = false
  const retry = await request('POST', `/api/jobs/${failed.id}/retry`, {})
  assert.equal((await waitForJob(request, retry)).status, 'completed')
  assert.deepEqual((await request('GET', endpoint)).map(item => item.title).sort(), ['First insight', 'Second insight'])
  assert.equal(provider.calls.length, 4)
  assert.equal(unused.calls.length, 0)
})

test('retry rejects a failed job after its original membership was removed and recreated', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ beforeEmbed: () => { throw new Error('fixture failure') } })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const { book, source } = await seed(request, provider, 1)
  const failed = await waitForJob(request, await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id }))
  assert.equal(failed.status, 'failed')
  const member = `/api/notebooks/${book.id}/sources/${source.id}`
  await request('DELETE', member)
  await request('POST', member, {})
  await assert.rejects(request('POST', `/api/jobs/${failed.id}/retry`, {}), /关联已变化/)
  assert.equal(provider.calls.length, 1)
})

test('queued cancellation and unlink during a batch stop subsequent batches and publish no vectors', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let count = 0
  const provider = await mockProvider({ beforeEmbed: async () => {
    if (++count <= 2) {
      if (count === 2) entered.resolve()
      await release.promise
    }
  } })
  try {
    const request = app.core.request.bind(app.core)
    const { book, source } = await seed(request, provider)
    const create = title => request('POST', '/api/sources', { notebook_id: book.id, title, content: `Unique ${title} fixture` })
    const [second, queued, probe] = await Promise.all(['Second', 'Queued', 'Probe'].map(create))
    const start = item => request('POST', `/api/sources/${item.id}/embed`, { notebook_id: book.id })
    const first = await start(source)
    await assert.rejects(start(source), /已有/)
    const other = await start(second)
    await entered.promise
    const waiting = await start(queued)
    assert.equal((await request('GET', `/api/jobs/${waiting.id}`)).status, 'queued')
    assert.equal((await request('POST', `/api/jobs/${waiting.id}/cancel`)).status, 'cancelled')
    await request('DELETE', `/api/notebooks/${book.id}/sources/${source.id}`)
    assert.equal((await request('GET', `/api/jobs/${first.id}`)).status, 'cancelled')
    await request('POST', `/api/notebooks/${book.id}/sources/${source.id}`, {})
    assert.deepEqual(readEmbeddings(app), [])

    release.resolve()
    assert.equal((await waitForJob(request, other)).status, 'completed')
    assert.equal((await waitForJob(request, await start(probe))).status, 'completed')
    assert.equal(provider.calls.length, 3, 'no second batch after unlink; no request for the cancelled queue item')
    assert.equal(readEmbeddings(app).length, 2)
    assert.equal((await request('POST', `/api/jobs/${other.id}/cancel`)).status, 'completed')
  } finally { release.resolve(); await app.cleanup(); await provider.close() }
})

test('core termination after a partial paid job fails explicitly on restart without replay', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let holdSecond = true
  const provider = await mockProvider({ beforeEmbed: async body => {
    if (holdSecond && body.input.length < 16) { entered.resolve(); await release.promise }
  } })
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    const { book, source } = await seed(request, provider)
    const job = await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id })
    await entered.promise
    assert.deepEqual((await request('GET', `/api/jobs/${job.id}`)).progress, { done: 1, total: 2 })
    assert.deepEqual(readEmbeddings(app), [])
    const exited = once(app.core.child, 'exit')
    assert(app.core.child.kill('SIGKILL'))
    await exited
    holdSecond = false
    release.resolve()

    reopened = await startCore(app.dataDir)
    const read = reopened.core.request.bind(reopened.core)
    const failed = await read('GET', `/api/jobs/${job.id}`)
    assert.equal(failed.status, 'failed')
    assert.match(failed.error, /模型可能已收到请求.*未自动重试/)
    assert.deepEqual(failed.progress, { done: 1, total: 2 })
    assert.deepEqual(readEmbeddings(app), [])
    assert.equal(provider.calls.length, 2)
    assert.equal((await read('GET', '/api/providers'))[0].has_key, false)
    assert(!Object.hasOwn(failed, 'recipe') && !Object.hasOwn(failed, 'scope'))
    for (const name of (await readdir(app.dataDir)).filter(n => n.startsWith('notebook.sqlite3'))) {
      assert(!(await readFile(path.join(app.dataDir, name))).includes(Buffer.from('fixture-job-credential-never-persist')))
    }

    const next = await read('POST', `/api/jobs/${job.id}/retry`, {})
    assert.equal((await waitForJob(read, next)).status, 'completed')
    assert.equal(provider.calls.length, 4)
    assert.equal(readEmbeddings(app).length, 18)
  } finally { release.resolve(); await reopened?.cleanup(); await app.cleanup(); await provider.close() }
})

test('a publish transaction that rejects the second vector does not expose the first or mark the job complete', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider()
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const { book, source } = await seed(request, provider, 2)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`CREATE TRIGGER reject_second_vector BEFORE INSERT ON embeddings
      WHEN (SELECT COUNT(*) FROM embeddings) > 0 BEGIN SELECT RAISE(ABORT, 'test write failure'); END;`)
  } finally { db.close() }
  const job = await waitForJob(request, await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id }))
  assert.equal(job.status, 'failed')
  assert.equal(job.phase, 'publish')
  assert.match(job.error, /本地数据库操作失败/)
  assert.deepEqual(readEmbeddings(app), [])
})

test('v7 jobs reopen with their original IDs and no fabricated retry options', { timeout: 15_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'Legacy job workspace' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: 'Legacy source', content: 'Original local text.' })
  await app.core.stop()
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`BEGIN; ${removeV39Chapters} ${removeV10Index} ${removeV11Identity} ${removeV12NoteOrigins} ${removeV13WebProvenance} ${removeV14SourceVersions} ${removeV15MediaKind} ${removeV48Connectors} ${removeV47Explainer} ${removeV46ResearchReports} ${removeV45MediaNote} ${removeV16PageGeometry} ${removeV17JobSteps} ${removeV18Artifacts} ${removeV19Research} ${removeV20SourceCells} ${removeV21PodcastLines} ${removeV25Playback} ${removeV24Learning} ${removeV23Videos} ${removeV22Slides}
      DROP TABLE source_imports;
      DROP TABLE source_import_settings;
      DROP TABLE jobs;
      CREATE TABLE jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,error TEXT,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        notebook_id TEXT REFERENCES notebooks(id) ON DELETE SET NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      UPDATE schema_meta SET version=7;`)
    const insert = db.prepare("INSERT INTO jobs VALUES(?, 'embed', ?, NULL, ?, ?, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')")
    insert.run('legacy-complete', 'completed', source.id, book.id)
    insert.run('legacy-active', 'running', source.id, book.id)
    db.exec('COMMIT')
  } finally { db.close() }

  const restarted = await startCore(app.dataDir)
  try {
    const read = restarted.core.request.bind(restarted.core)
    const workspace = await read('GET', `/api/notebooks/${book.id}/workspace`)
    const jobs = Object.fromEntries(workspace.jobs.map(job => [job.id, job]))
    assert.equal(workspace.sources[0].id, source.id)
    assert.equal(jobs['legacy-complete'].status, 'completed')
    assert.equal(jobs['legacy-active'].status, 'failed')
    assert.equal(jobs['legacy-active'].retryable, false)
    assert.equal(jobs['legacy-active'].phase, 'legacy')
    assert.match(jobs['legacy-active'].error, /旧任务尚未完成/)
    await assert.rejects(read('POST', '/api/jobs/legacy-active/retry', {}), /只有仍有原资料和任务参数/)
  } finally { await restarted.cleanup() }
})
