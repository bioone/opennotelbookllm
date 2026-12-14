import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { waitForJob } from '../fixtures.mjs'

export function registerArtifactJob(seed) {
  test('Studio documents: background requests share the same task, usage and immutable result', async t => {
    const { app, request, book, provider } = await seed()
    t.after(app.cleanup)
    t.after(provider.close)
    const route = '/api/notebooks/' + book.id + '/artifacts'
    const payload = { kind: 'study_guide', title: '技术方案', background: true, client_request_id: randomUUID() }
    const [first, again] = await Promise.all([request('POST', route, payload), request('POST', route, payload)])
    assert.ok(first.job_id)
    assert.equal(first.job_id, again.job_id)
    assert.equal(first.kind, 'artifact_generate')
    assert.equal(first.notebook_id, book.id)
    await assert.rejects(request('POST', route, { ...payload, kind: 'faq' }), error => error.status === 409)
    const jobRoute = '/api/jobs/' + first.job_id
    const job = await waitForJob(request, await request('GET', jobRoute))
    assert.equal(job.status, 'completed', job.error)
    const { artifact_id, revision_id } = job.result
    const detail = await request('GET', '/api/artifacts/' + artifact_id + '/revisions/' + revision_id)
    assert.equal(detail.revision.id, revision_id)
    assert.equal(detail.artifact.notebook_id, book.id)
    assert.equal((await request('GET', jobRoute + '/usage')).request_count, 1)
    assert.equal((await request('POST', route, payload)).job_id, job.id)
    assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 1)
  })
}
