import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'

export async function runVideoJob(req, kind, path, input, method = 'POST') {
  const body = { ...input, background: true, client_request_id: randomUUID() }
  const receipt = await req(method, path, body)
  assert.ok(receipt.job_id, 'background mode must acknowledge a job, without returning a synchronous result')
  const repeated = await req(method, path, body)
  assert.equal(repeated.job_id, receipt.job_id, 'replays refer to the same attempt')
  const job = await waitForJob(req, { id: receipt.job_id, status: 'queued' })
  assert.equal(job.status, 'completed', JSON.stringify(job))
  const ref = job.result.result_ref
  assert.equal(ref.kind, kind)
  assert.ok(ref.id && ref.revision_id)
  assert.equal((await req(method, path, body)).job_id, receipt.job_id)
  return { ref, body, jobId: receipt.job_id }
}

export function explainerJobTests({ reviewedDeck, stageNarration }) {
  const scenes = [{ narration: '浓度是 42 mM。', subtitle: '42 mM' }, { narration: '请看备注。', subtitle: '备注' }]
  test('R3-T29 video speech must fit the remaining allowance before the first paid request', { timeout: 30_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const req = app.core.request.bind(app.core)
    const provider = await mockProvider({ speechAudio: wav(16_000) })
    t.after(provider.close)
    await req('POST', '/api/providers', { name: 'speech', kind: 'openai', chat_model: 'test', base_url: provider.base_url, is_default: true })
    const deck = await reviewedDeck(req, app.dataDir)
    const usage = `/api/notebooks/${deck.notebook_id}/usage`
    await req('PATCH', usage, { request_limit: 1 })
    const path = `/api/slides/${deck.id}/video`
    await assert.rejects(req('POST', path, { scenes, speak: true }), e => e.code === 'usage_budget_exhausted')
    assert.equal(provider.calls.length, 0)
    const narration_audio = await stageNarration(app.dataDir, wav(16_000))
    const mixed = [scenes[0], { ...scenes[1], narration_audio }]
    const { jobId } = await runVideoJob(req, 'video', path, { scenes: mixed, speak: true })
    assert.equal((await req('GET', '/api/jobs/' + jobId + '/usage')).speech_requests, 1)
    assert.equal((await req('GET', usage)).speech_requests, 1)
    assert.equal(provider.calls.length, 1)
  })
  test('R3-T13 video jobs publish the matching render and scene once, including after reconnect', { timeout: 30_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const req = app.core.request.bind(app.core)
    const deck = await reviewedDeck(req, app.dataDir)
    const path = `/api/slides/${deck.id}/video`
    const { ref, body } = await runVideoJob(req, 'video', path, { scenes })
    await assert.rejects(req('POST', path, { ...body, speak: true }), e => e.status === 409)
    const url = '/api/videos/' + ref.id
    const current = await req('GET', url)
    assert.equal(current.deck_id, deck.id)
    assert.equal(current.final_sha256, ref.revision_id)
    const edited = await runVideoJob(req, 'video', url + '/scenes/2', {
      ...scenes[1], subtitle: '第二版备注', base_revision_id: current.scenes[1].revision_id,
    }, 'PATCH')
    assert.equal(edited.ref.id, ref.id)
    assert.notEqual(edited.ref.revision_id, ref.revision_id)
    assert.equal((await req('GET', url)).final_sha256, edited.ref.revision_id)
    await app.core.stop()
    const resumed = await startCore(app.dataDir)
    try {
      const retry = await resumed.core.request('POST', path, body)
      const saved = await resumed.core.request('GET', '/api/jobs/' + retry.job_id)
      assert.deepEqual(saved.result.result_ref, ref)
      assert.equal((await resumed.core.request('GET', url)).final_sha256, edited.ref.revision_id)
    } finally { await resumed.cleanup() }
  })

  test('R3-T13 video job cancelled during speech never requests the second line or publishes a render', { timeout: 30_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    let release
    let count = 0
    const barrier = new Promise(resolve => { release = resolve })
    const provider = await mockProvider({ speechAudio: async () => {
      count++
      await barrier
      return wav(16_000)
    } })
    t.after(provider.close)
    const req = app.core.request.bind(app.core)
    await req('POST', '/api/providers', { name: 'speech', kind: 'openai', chat_model: 'test', base_url: provider.base_url, is_default: true })
    const deck = await reviewedDeck(req, app.dataDir)
    let job
    try {
      job = await req('POST', `/api/slides/${deck.id}/video`, { scenes, speak: true, background: true, client_request_id: randomUUID() })
      assert.ok(job.job_id)
      for (let i=0; i<100 && !count; i++) await delay(30)
      assert.equal(count, 1)
      await req('POST', '/api/jobs/' + job.job_id + '/cancel', {})
    } finally { release() }
    const stopped = await waitForJob(req, { id: job.job_id, status: 'queued' })
    assert.equal(stopped.status, 'cancelled')
    await delay(250)
    assert.equal(count, 1)
    assert.equal((await req('GET', '/api/slides/' + deck.id)).video_id, null)
  })
}
