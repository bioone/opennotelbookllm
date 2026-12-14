import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'

const quote = 'PRIVATE_EVIDENCE 干燥环境下的响应稳定。'
async function studio(t, hold = false) {
  const app = await startCore()
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const provider = await mockProvider({ reply: async body => {
    if (body.messages[0].content.startsWith('你是播客台词编辑')) {
      return JSON.stringify({ lines: [{ speaker_id: 'speaker-host', text: 'PRIVATE_LINE 环境记录。', evidence_excerpt: '干燥环境下的响应稳定' }] })
    }
    if (!body.messages[0].content.startsWith('Mind map generation.')) return '## PRIVATE_OUTLINE 实验记录'
    const input = JSON.parse(body.messages.at(-1).content)
    arrived.resolve()
    if (hold) await release.promise
    return JSON.stringify({
      title: 'PRIVATE_REPLY 实验条件', summary: '', citations: [],
      children: [{
        title: '干燥环境', summary: '环境记录', children: [],
        citations: [{ ref: input.evidence[0].ref, quote }],
      }],
    })
  } })
  t.after(async () => {
    release.resolve()
    await app.cleanup()
    await provider.close()
  })
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '任务验收' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '实验记录', kind: 'text', content: quote,
  })
  await request('POST', '/api/providers', {
    name: '本机模型', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture',
    api_key: 'PRIVATE_KEY', is_default: true,
  })
  const maps = `/api/notebooks/${book.id}/mind-maps`
  const command = { title: 'PRIVATE_TITLE 对照', source_ids: [source.id] }
  const key = randomUUID()
  const start = (overrides = {}) => request('POST', maps, {
    ...command, background: true, client_request_id: key, ...overrides,
  })
  const detail = id => request('GET', `/api/jobs/${id}/steps`)
  const cancel = id => request('POST', `/api/jobs/${id}/cancel`, {})
  const wait = async id => waitForJob(request, await request('GET', `/api/jobs/${id}`))
  return { app, request, maps, book, command, start, wait, cancel, detail, provider, arrived, release }
}

test('T13 Studio: synchronous clients still get the entity; jobs and events contain only its reference', async t => {
  const fx = await studio(t)
  const map = await fx.request('POST', fx.maps, fx.command)
  assert.equal(map.title, fx.command.title)
  const { jobs } = await fx.request('GET', '/api/jobs/center')
  const job = jobs.find(row => row.kind === 'mind_map')
  assert.ok(job, 'a synchronous request must use the same durable workflow')
  assert.equal(job.status, 'completed')
  assert.equal(job.result.result_ref.id, map.id)
  const view = await fx.detail(job.id)
  assert.deepEqual(view.steps.map(step => step.state), ['completed'])
  assert.equal(view.events.at(-1).kind, 'job_completed')
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE_|127\.0\.0\.1|chat_model/)
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const stored = db.prepare('SELECT recipe,scope,result FROM jobs WHERE id=?').get(job.id)
    assert.doesNotMatch(JSON.stringify(stored), /PRIVATE_|127\.0\.0\.1|chat_model/)
  } finally { db.close() }
})

test('T13 Studio: a podcast outline and its existing speech job expose compatible result references', async t => {
  const fx = await studio(t)
  const route = `/api/notebooks/${fx.book.id}/podcasts`
  const command = {
    title: 'PRIVATE_TITLE 播客', briefing: quote, speaker_ids: ['speaker-host'],
    background: true, client_request_id: randomUUID(),
  }
  const receipt = await fx.request('POST', route, command)
  const outline = await fx.wait(receipt.job_id)
  assert.equal(outline.status, 'completed', outline.error)
  assert.equal(outline.result.result_ref.kind, 'podcast_outline')
  const episode = outline.result.result_ref.id
  const script = await waitForJob(fx.request, await fx.request('POST', route + '/' + episode + '/speak', {}))
  assert.equal(script.status, 'completed', script.error)
  assert.equal(script.result.episode_id, episode)
  assert.equal(script.result.result_ref.id, episode)
  assert.equal(script.result.result_ref.kind, 'podcast_speech')
  const history = await fx.detail(script.id)
  assert.deepEqual(history.steps.map(s => [s.step_key, s.state]), [['speech', 'completed']])
  assert.equal(history.events.at(-1).kind, 'job_completed')
  assert.doesNotMatch(JSON.stringify([history, await fx.detail(outline.id)]), /PRIVATE_/)
})

test('T13 Studio: concurrent submissions share the dispatch and cannot cancel a published entity', { timeout: 20_000 }, async t => {
  const fx = await studio(t, true)
  await assert.rejects(fx.start({ client_request_id: 'invalid' }), { status: 400 })
  await assert.rejects(fx.start({ background: 'true' }), { status: 400 })
  assert.equal(fx.provider.calls.length, 0)
  const [first, second] = await Promise.all([fx.start(), fx.start()])
  assert.ok(first.job_id)
  assert.equal(second.job_id, first.job_id)
  await fx.arrived.promise
  await assert.rejects(fx.start({ title: '另一份请求' }), { status: 409 })
  fx.release.resolve()
  const job = await fx.wait(first.job_id)
  assert.equal(job.status, 'completed', job.error)
  const retry = await fx.start()
  assert.equal(retry.job_id, job.id)
  assert.deepEqual(retry.result_ref, job.result.result_ref)
  assert.equal((await fx.cancel(job.id)).status, 'completed')
  assert.equal((await fx.request('GET', fx.maps)).length, 1)
  assert.equal(fx.provider.calls.length, 1)
})

test('T13 Studio: a queued or pre-dispatch operation is interrupted without claiming a paid request', async t => {
  const fx = await studio(t)
  await fx.app.core.stop()
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
  const queued = randomUUID()
  const local = randomUUID()
  try {
    const insert = db.prepare(`INSERT INTO jobs(id,kind,status,phase,notebook_id,created_at,updated_at)
      VALUES(?,'mind_map',?,?,?,'now','now')`)
    insert.run(queued, 'queued', 'queued', fx.book.id)
    insert.run(local, 'running', 'provider', fx.book.id)
    db.prepare(`INSERT INTO workflow_steps(id,job_id,step_key,kind,state,input_digest,started_at,updated_at)
      VALUES(?,?,'generate','remote_unknown','running','fixture','now','now')`).run(randomUUID(), local)
  } finally { db.close() }
  const restarted = await startCore(fx.app.dataDir)
  try {
    for (const id of [local, queued]) {
      const detail = await restarted.core.request('GET', `/api/jobs/${id}/steps`)
      assert.equal(detail.job.status, 'failed')
      assert.equal(detail.job.remote_state, 'none')
      assert.equal(detail.job.retryable, false)
      assert.equal(detail.events.at(-1)?.kind, 'job_interrupted')
      if (id === local) assert.equal(detail.steps[0].state, 'failed')
    }
    assert.equal(fx.provider.calls.length, 0)
  } finally { await restarted.cleanup() }
})

test('T13 Studio: cancellation wins over a delayed provider and is not a retry command', { timeout: 20_000 }, async t => {
  const fx = await studio(t, true)
  const job = await fx.start()
  await fx.arrived.promise
  assert.equal((await fx.cancel(job.job_id)).status, 'cancelled')
  fx.release.resolve()
  const view = await fx.detail(job.job_id)
  assert.equal(view.job.remote_state, 'unknown')
  assert.equal(view.steps[0].state, 'unknown_remote')
  assert.equal(view.events.at(-1).kind, 'job_cancelled')
  assert.equal((await fx.start()).status, 'cancelled')
  await assert.rejects(fx.request('POST', '/api/jobs/' + job.job_id + '/retry', {}), { status: 409 })
  assert.equal(fx.provider.calls.length, 1)
  assert.deepEqual(await fx.request('GET', fx.maps), [])
})

test('T13 Studio: a publication fault rolls back the map, its result and completion event', async t => {
  const fx = await studio(t)
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`CREATE TRIGGER fail_studio BEFORE UPDATE ON jobs
      WHEN NEW.kind='mind_map' AND NEW.status='completed'
      BEGIN SELECT RAISE(ABORT, 'PRIVATE_FAULT'); END;`)
    const job = await fx.wait((await fx.start()).job_id)
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    const view = await fx.detail(job.id)
    assert.equal(view.events.at(-1).kind, 'job_failed')
    assert.equal(view.events.some(e => e.kind === 'job_completed'), false)
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE_/)
    assert.deepEqual(await fx.request('GET', fx.maps), [])
  } finally { db.close() }
})

test('T13 Studio: restart during a model request preserves unknown status without replay', { timeout: 30_000 }, async t => {
  const fx = await studio(t, true)
  const { job_id: id } = await fx.start()
  await fx.arrived.promise
  await fx.app.core.stop()
  fx.release.resolve()
  const reopened = await startCore(fx.app.dataDir)
  try {
    const call = reopened.core.request.bind(reopened.core)
    const history = await call('GET', `/api/jobs/${id}/steps`)
    assert.equal(history.job.status, 'failed')
    assert.equal(history.job.remote_state, 'unknown')
    assert.equal(history.job.retryable, false)
    assert.equal(history.job.resumable, false)
    assert.equal(history.steps[0].state, 'unknown_remote')
    assert.equal(history.events.at(-1).kind, 'job_interrupted')
    await assert.rejects(call('POST', `/api/jobs/${id}/resume`, { confirm_unknown_remote: true }), { status: 409 })
    assert.equal(fx.provider.calls.length, 1)
    assert.deepEqual(await call('GET', fx.maps), [])
  } finally { await reopened.cleanup() }
})
