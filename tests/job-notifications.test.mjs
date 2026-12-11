import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { binary, mockProvider, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const { CoreProcess } = require('../apps/desktop/electron/core-process.cjs')
const original = 'The Northbank report records a calibration delay of 42 ms.'
const later = 'EXCLUDED_LATER_SOURCE: the other site recorded 900 ms.'
const notificationPath = '/api/jobs/notifications'
const claimPath = `${notificationPath}/desktop-claim`
const pausePath = '/api/jobs/scheduler/pause'
const resumePath = '/api/jobs/scheduler/resume'
const stamp = delta => new Date(Date.now() + delta).toISOString()
const idPath = id => `/api/jobs/${id}`
const readPath = id => `${idPath(id)}/notification/read`

async function terminal(request, id) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const job = await request('GET', idPath(id))
    if (!['queued', 'running'].includes(job.status)) return job
    await delay(25)
  }
  assert.fail(`job ${id} did not reach a terminal state`)
}

async function fixture(t, { reply, credential } = {}) {
  const app = await startCore()
  let core = app.core
  t.after(async () => {
    try { if (core !== app.core) await core.stop() }
    finally { await app.cleanup() }
  })
  const remote = await mockProvider({ reply: reply ?? (() => '## Calibration\n\nThe delay was 42 ms. [1]') })
  t.after(remote.close)
  const request = (...args) => core.request(...args)
  const connection = await request('POST', '/api/providers', {
    name: 'Scheduled Studio fixture', kind: 'openai', base_url: remote.base_url,
    chat_model: 'studio-scheduled-model', is_default: true, ...(credential && { api_key: credential }),
  })
  const book = await request('POST', '/api/notebooks', { name: 'Scheduled workspace' })
  const artifactPath = `/api/notebooks/${book.id}/artifacts`
  const attach = (title, content) => request('POST', '/api/sources', { notebook_id: book.id, title, content, kind: 'text' })
  const source = await attach('Original calibration', original)
  const body = (not_before, options = {}) => ({ kind: 'report', title: 'Calibration result', not_before, idempotency_key: randomUUID(), ...options })
  const schedule = payload => request('POST', `${artifactPath}/schedule`, payload)
  const stop = () => core.stop()
  const reopen = async (deferScheduler = false) => {
    await core.stop()
    core = new CoreProcess(binary, app.dataDir, { deferScheduler })
    await core.start()
  }
  async function kill() {
    const exited = once(core.child, 'exit')
    assert(core.child.kill('SIGKILL'))
    await exited
  }
  const rawSchedule = payload => fetch(`http://127.0.0.1:${core.port}${artifactPath}/schedule`, {
    method: 'POST', headers: { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
  })
  return { remote, request, book, connection, source, artifactPath, attach, body, rawSchedule, schedule, reopen, stop, kill }
}

test('an actual report due while the desktop is closed runs once and leaves a durable exact-revision notification', { timeout: 30_000 }, async t => {
  const credential = 'mock-scheduling-credential'
  const f = await fixture(t, { credential })
  const due = stamp(3600)
  const payload = f.body(due)
  const response = await f.rawSchedule(payload)
  assert.equal(response.status, 202, await response.clone().text())
  const queued = await response.json()
  assert.equal(queued.status, 'queued')
  assert.equal(queued.phase, 'scheduled')
  assert.equal(queued.not_before, due)
  const repeated = await Promise.all(Array.from({ length: 3 }, () => f.schedule(payload)))
  assert(repeated.every(item => item.id === queued.id))
  await assert.rejects(f.schedule({ ...payload, kind: 'faq' }), error => error.status === 409)
  await assert.rejects(f.request('POST', `/api/notebooks/${f.book.id}/digest-job`, {
    not_before: due, idempotency_key: payload.idempotency_key,
  }), error => error.status === 409)
  await f.attach('Newly linked material', later)
  assert.equal((await f.request('GET', '/api/jobs/activity')).active, false, 'a future job does not block a timed workspace backup')
  assert.equal((await f.request('GET', notificationPath)).unread_count, 0)
  assert.equal(f.remote.calls.length, 0)
  await f.stop()
  assert(Date.now() < Date.parse(due), 'the workspace was closed before the deadline')
  await delay(Math.max(0, Date.parse(due) - Date.now()) + 40)

  await f.reopen(true)
  await delay(360)
  const overdue = await f.request('GET', idPath(queued.id))
  assert.equal(overdue.phase, 'scheduled', 'desktop startup holds the queue until provider credentials are restored')
  assert.equal(f.remote.calls.length, 0)
  await f.request('POST', '/api/providers', { ...f.connection, api_key: credential })
  await f.request('POST', resumePath, {})
  const completed = await terminal(f.request, queued.id)
  assert.equal(completed.status, 'completed', completed.error)
  assert.equal(f.remote.calls.length, 1)
  assert.match(f.remote.calls[0].body.messages.at(-1).content, /Northbank report/)
  assert.doesNotMatch(f.remote.calls[0].body.messages.at(-1).content, /EXCLUDED_LATER_SOURCE/)
  assert.equal(f.remote.calls[0].body.model, 'studio-scheduled-model')
  assert.equal((await f.schedule(payload)).id, queued.id)
  assert.equal((await f.request('GET', f.artifactPath)).length, 1)

  const { artifact_id, revision_id } = completed.result
  const revision = `/api/artifacts/${artifact_id}/revisions/${revision_id}`
  const initial = await f.request('GET', revision)
  assert.equal(initial.revision.id, revision_id)
  assert.equal(initial.evidence[0].content, original)
  const changed = await f.request('PATCH', `/api/artifacts/${artifact_id}/sections/${initial.sections[0].id}`, {
    base_revision_id: revision_id, heading: 'Edited later', body: 'This is a newer revision.',
  })
  assert.notEqual(changed.revision.id, revision_id)
  await f.reopen()
  const unread = await f.request('GET', notificationPath)
  assert.equal(unread.unread_count, 1)
  const notice = unread.notifications.find(entry => entry.job_id === queued.id)
  assert.equal(notice.read_at, null)
  assert.equal(notice.notebook_id, f.book.id)
  assert.deepEqual(notice.result, { artifact_id, revision_id })
  const desktop = await f.request('POST', claimPath, {})
  assert.deepEqual(desktop.notifications.map(item => item.job_id), [queued.id])
  assert.equal((await f.request('POST', claimPath, {})).notifications.length, 0)
  assert.equal((await f.request('GET', notificationPath)).unread_count, 1, 'system delivery does not consume the in-app unread state')
  assert.equal((await f.request('GET', revision)).sections[0].heading, initial.sections[0].heading)
  await f.request('POST', readPath(queued.id), {})
  await f.reopen()
  const read = await f.request('GET', notificationPath)
  assert.equal(read.unread_count, 0)
  assert.ok(read.notifications.find(item => item.job_id === queued.id)?.read_at)
  assert.equal((await f.request('POST', claimPath, {})).notifications.length, 0)
  assert.equal(f.remote.calls.length, 1)
})

test('an expired source scope fails before any model request and cancelled schedules stay cancelled', { timeout: 20_000 }, async t => {
  const f = await fixture(t)
  await f.request('POST', pausePath, {})
  const stale = await f.schedule(f.body(stamp(-1000), { kind: 'study_guide', source_ids: [f.source.id] }))
  const cancelled = await f.schedule(f.body(stamp(-1000), { kind: 'faq' }))
  assert.equal((await f.request('POST', `${idPath(cancelled.id)}/cancel`, {})).status, 'cancelled')
  const link = `/api/notebooks/${f.book.id}/sources/${f.source.id}`
  await f.request('DELETE', link)
  await f.request('POST', link, {})
  await f.request('POST', resumePath, {})
  const rejected = await terminal(f.request, stale.id)
  assert.equal(rejected.status, 'failed')
  assert.match(rejected.error, /资料|证据|范围/)
  assert.equal(f.remote.calls.length, 0)
  assert.equal((await f.request('GET', f.artifactPath)).length, 0)
  const feed = await f.request('GET', notificationPath)
  assert.equal(feed.unread_count, 2)
  assert.deepEqual(new Set(feed.notifications.map(item => item.status)), new Set(['failed', 'cancelled']))
  assert(feed.notifications.every(item => item.result === null))
  await assert.rejects(f.request('POST', readPath(randomUUID()), {}), error => error.status === 404)
  await f.request('POST', readPath(cancelled.id), {})
  await f.request('POST', readPath(cancelled.id), {})
  assert.equal((await f.request('GET', notificationPath)).unread_count, 1)
  assert.equal((await f.request('GET', idPath(cancelled.id))).status, 'cancelled')
})

test('a scheduled job interrupted after remote dispatch is reported as unknown and never silently replays', { timeout: 20_000 }, async t => {
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const f = await fixture(t, { reply: async () => {
    entered.resolve()
    await finish.promise
    return '## Response\n\nThe original note recorded 42 ms. [1]'
  } })
  try {
    const payload = f.body(stamp(-1000), { kind: 'faq' })
    const scheduled = await f.schedule(payload)
    await Promise.race([entered.promise, delay(8000, undefined, { ref: false }).then(() => assert.fail('provider was never called'))])
    const active = await f.request('GET', `${idPath(scheduled.id)}/steps`)
    assert(active.steps.some(item => item.kind === 'remote_unknown' && item.state === 'running'))
    await assert.rejects(f.request('POST', pausePath, {}), error => error.status === 409)
    await f.kill()
    finish.resolve()
    await f.reopen()
    const failed = await f.request('GET', idPath(scheduled.id))
    assert.equal(failed.status, 'failed')
    assert.equal(failed.remote_state, 'unknown')
    assert.equal(failed.resumable, false)
    const receipt = await f.request('GET', `${idPath(scheduled.id)}/steps`)
    assert(receipt.steps.some(item => item.state === 'unknown_remote'))
    assert.equal((await f.schedule(payload)).id, scheduled.id)
    await delay(340)
    assert.equal(f.remote.calls.length, 1)
    assert.equal((await f.request('GET', f.artifactPath)).length, 0)
    const notice = (await f.request('GET', notificationPath)).notifications.find(item => item.job_id === scheduled.id)
    assert.equal(notice.status, 'failed')
    assert.equal(notice.result, null)
  } finally { finish.resolve() }
})

test('scheduled study guides and FAQs publish the existing Studio types and a late cancelled reply publishes nothing', { timeout: 20_000 }, async t => {
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let hold = false
  const f = await fixture(t, { reply: async () => {
    if (hold) {
      entered.resolve()
      await finish.promise
    }
    return '## Calibration\n\nThe original log recorded 42 ms. [1]'
  } })
  try {
    const kinds = ['study_guide', 'faq']
    const jobs = await Promise.all(kinds.map(kind => f.schedule(f.body(stamp(-1000), { kind }))))
    for (const [index, job] of jobs.entries()) {
      const finished = await terminal(f.request, job.id)
      assert.equal(finished.status, 'completed', finished.error)
      const detail = await f.request('GET', `/api/artifacts/${finished.result.artifact_id}/revisions/${finished.result.revision_id}`)
      assert.equal(detail.artifact.kind, kinds[index])
      assert.equal(detail.evidence[0].content, original)
    }
    hold = true
    const slow = await f.schedule(f.body(stamp(-1000), { title: 'Late cancelled answer' }))
    await Promise.race([entered.promise, delay(8000, undefined, { ref: false }).then(() => assert.fail('provider was never called'))])
    assert.equal((await f.request('POST', `${idPath(slow.id)}/cancel`, {})).status, 'cancelled')
    finish.resolve()
    await delay(360)
    const cancelled = await f.request('GET', idPath(slow.id))
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.result, null)
    assert.equal((await f.request('GET', f.artifactPath)).length, 2)
    assert.equal(f.remote.calls.length, 3)
  } finally { finish.resolve() }
})

// R2-T21. A scheduled creation is keyed by its scope: the same scope under the
// same key is the same schedule, another scope is a different request instead
// of a silent reuse, and an explicit empty scope is refused.
test('R2-T21: a schedule signature follows the source scope and never silently widens it', { timeout: 20_000 }, async t => {
  const f = await fixture(t)
  await f.request('POST', pausePath, {})
  const second = await f.attach('Second calibration', 'B 的测量值。')
  const due = stamp(60_000)
  const key = randomUUID()
  const scoped = await f.schedule(f.body(due, { idempotency_key: key, source_ids: [f.source.id] }))
  assert.equal(scoped.phase, 'scheduled')
  const again = await f.schedule(f.body(due, { idempotency_key: key, source_ids: [f.source.id] }))
  assert.equal(again.id, scoped.id, 'the same scope under the same key is the same schedule')
  await assert.rejects(
    f.schedule(f.body(due, { idempotency_key: key, source_ids: [second.id] })),
    error => error.status === 409 && /幂等键/.test(error.message),
  )
  const other = await f.schedule(f.body(due, { idempotency_key: randomUUID(), source_ids: [second.id] }))
  assert.notEqual(other.id, scoped.id)
  await assert.rejects(
    f.schedule(f.body(due, { source_ids: [] })),
    error => error.status === 400 && /资料|范围/.test(error.message),
  )
})
