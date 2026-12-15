import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startCore } from './fixtures.mjs'

async function waitForJob(request, job) {
  for (let attempt = 0; attempt < 200; attempt++) {
    job = await request('GET', `/api/jobs/${job.id}`)
    if (!['queued', 'running'].includes(job.status)) return job
    await delay(25)
  }
  assert.fail(`job did not finish: ${JSON.stringify(job)}`)
}

async function seed(request) {
  const book = await request('POST', '/api/notebooks', { name: 'Digest workspace' })
  await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Paper A', kind: 'text', content: '样本 A 的测量值是 42 mM。',
  })
  await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Paper B', kind: 'text', content: '样本 B 的测量值是 7 mM。',
  })
  return book
}

test('T10-A: a killed digest reuses the finished local step and publishes exactly once', { timeout: 20_000 }, async () => {
  const previous = process.env.ON_TEST_PAUSE_BEFORE_PUBLISH_MS
  process.env.ON_TEST_PAUSE_BEFORE_PUBLISH_MS = '4000'
  const app = await startCore()
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    const book = await seed(request)
    const job = await request('POST', `/api/notebooks/${book.id}/digest-job`, { idempotency_key: 'digest-once' })
    const again = await request('POST', `/api/notebooks/${book.id}/digest-job`, { idempotency_key: 'digest-once' })
    assert.equal(again.id, job.id, 'the same idempotency key returns the original receipt')

    const steps = async () => (await request('GET', `/api/jobs/${job.id}/steps`)).steps
    for (let attempt = 0; attempt < 80 && !(await steps()).some(step => step.step_key === 'collect_manifest' && step.state === 'completed'); attempt++) {
      await delay(25)
    }
    assert.equal((await steps()).find(step => step.step_key === 'collect_manifest').state, 'completed')

    const exited = once(app.core.child, 'exit')
    assert(app.core.child.kill('SIGKILL'))
    await exited

    reopened = await startCore(app.dataDir)
    const read = reopened.core.request.bind(reopened.core)
    const failed = await read('GET', `/api/jobs/${job.id}`)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.resumable, true)
    assert.match(failed.error, /已完成步骤已保留/)
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notebook_digests').get().n, 0) }
    finally { db.close() }

    const resumed = await read('POST', `/api/jobs/${job.id}/resume`, {})
    assert.equal(resumed.retry_of, job.id)
    const done = await waitForJob(read, resumed)
    assert.equal(done.status, 'completed', done.error)
    assert.deepEqual(done.result.reused_steps, ['collect_manifest'])
    const detail = await read('GET', `/api/jobs/${resumed.id}/steps`)
    assert.equal(detail.events.some(event => event.kind === 'step_reused'), true)
    const published = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try { assert.equal(published.prepare('SELECT COUNT(*) AS n FROM notebook_digests').get().n, 1) }
    finally { published.close() }

    await assert.rejects(read('POST', `/api/jobs/${resumed.id}/resume`, {}), /已完成发布/)
    const replay = await read('POST', `/api/jobs/${job.id}/resume`, {})
    assert.equal(replay.id, resumed.id, 'resuming the same interrupted job cannot start a second attempt')
  } finally {
    if (previous === undefined) delete process.env.ON_TEST_PAUSE_BEFORE_PUBLISH_MS
    else process.env.ON_TEST_PAUSE_BEFORE_PUBLISH_MS = previous
    await reopened?.cleanup()
    await app.cleanup()
  }
})

test('T10-A: an unknown remote step stays paused until the user confirms it', { timeout: 20_000 }, async () => {
  const app = await startCore()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { mockProvider } = await import('./fixtures.mjs')
  const provider = await mockProvider({ beforeEmbed: async () => { entered.resolve(); await release.promise } })
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: 'Remote pause' })
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: 'Pages', kind: 'text', content: 'One short page.',
    })
    await request('POST', '/api/providers', {
      name: 'Embed fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'chat',
      embedding_model: 'embed', api_key: 'fixture-secret', is_default: true,
    })
    const job = await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id })
    await entered.promise
    const exited = once(app.core.child, 'exit')
    assert(app.core.child.kill('SIGKILL'))
    await exited
    release.resolve()

    reopened = await startCore(app.dataDir)
    const read = reopened.core.request.bind(reopened.core)
    const failed = await read('GET', `/api/jobs/${job.id}`)
    assert.equal(failed.remote_state, 'unknown')
    const steps = (await read('GET', `/api/jobs/${job.id}/steps`)).steps
    assert.equal(steps.some(step => step.state === 'unknown_remote'), true)
    await assert.rejects(read('POST', `/api/jobs/${job.id}/resume`, {}), /状态未知/)
    const center = await read('GET', '/api/jobs/center')
    assert.equal(center.jobs.find(item => item.id === job.id).step_summary.unknown_remote, 1)
  } finally {
    release.resolve()
    await provider.close()
    await reopened?.cleanup()
    await app.cleanup()
  }
})

test('T10-A: deferred jobs wait for their clock, survive restart, and never run after cancel', { timeout: 20_000 }, async () => {
  const app = await startCore()
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    const book = await seed(request)
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const scheduled = await request('POST', `/api/notebooks/${book.id}/digest-job`, { not_before: future })
    assert.equal(scheduled.status, 'queued')
    assert.equal(scheduled.phase, 'scheduled')
    await delay(300)
    assert.equal((await request('GET', `/api/jobs/${scheduled.id}`)).status, 'queued')

    await app.core.stop()
    reopened = await startCore(app.dataDir)
    const read = reopened.core.request.bind(reopened.core)
    const stillWaiting = await read('GET', `/api/jobs/${scheduled.id}`)
    assert.equal(stillWaiting.status, 'queued')
    assert.equal(stillWaiting.phase, 'scheduled')
    assert.equal((await read('POST', `/api/jobs/${scheduled.id}/cancel`, {})).status, 'cancelled')

    const due = new Date(Date.now() - 1000).toISOString()
    const missed = await read('POST', `/api/notebooks/${book.id}/digest-job`, { not_before: due })
    const completed = await waitForJob(read, missed)
    assert.equal(completed.status, 'completed', completed.error)
    assert.equal((await read('GET', `/api/jobs/${scheduled.id}`)).status, 'cancelled')
  } finally {
    await reopened?.cleanup()
    await app.cleanup()
  }
})

// G40 / audit P1 #5: the digest job stored a publication but there was no read
// route, so no desktop surface could show the result it wrote. The read route
// returns exactly the stored summary and is notebook-scoped.
test('T26: the latest published digest is readable with its stored sources and summary', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await seed(request)
    assert.deepEqual(await request('GET', `/api/notebooks/${book.id}/digest`), { digest: null })
    await assert.rejects(
      request('GET', '/api/notebooks/00000000-0000-0000-0000-000000000000/digest'),
      error => error.status === 404,
    )

    const job = await request('POST', `/api/notebooks/${book.id}/digest-job`, {})
    const done = await waitForJob(request, job)
    assert.equal(done.status, 'completed', done.error)

    const { digest } = await request('GET', `/api/notebooks/${book.id}/digest`)
    assert.ok(digest, 'the completed publication must be readable')
    assert.equal(digest.id, done.result.digest_id)
    assert.equal(digest.root_job_id, job.id)
    assert.equal(digest.job_id, job.id)
    assert.equal(digest.notebook_id, book.id)
    assert.match(digest.digest_hash, /^[0-9a-f]{64}$/)
    assert.ok(Number.isFinite(Date.parse(digest.published_at)), 'published_at must be a stored timestamp')
    assert.equal(digest.summary.source_count, 2)
    assert.equal(digest.summary.chunk_count, 2)
    assert.ok(digest.summary.total_chars > 0)
    assert.deepEqual(digest.summary.sources.map(source => source.title).sort(), ['Paper A', 'Paper B'])
    assert.equal(digest.summary.sources.every(source => source.chunk_count === 1 && source.char_count > 0), true)
  } finally {
    await app.cleanup()
  }
})
