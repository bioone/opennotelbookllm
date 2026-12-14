import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { waitForJob } from './fixtures.mjs'

// The task response must resolve to a durable artifact from the same
// notebook, with one model dispatch and no private answer data in the log.
export async function publishedStudioJob(request, path, body, kind, expectedRevision) {
  const command = { ...body, background: true, client_request_id: randomUUID() }
  const submitted = await request('POST', path, command)
  assert.ok(submitted.job_id)
  const jobPath = `/api/jobs/${submitted.job_id}`
  const job = await waitForJob(request, await request('GET', jobPath))
  assert.equal(job.status, 'completed', job.error)
  const reference = job.result.result_ref
  assert.equal(reference.kind, kind)
  assert.equal(reference.revision_id ?? null, expectedRevision == null ? null : String(expectedRevision))
  const location = path.endsWith('/regenerate') ? path.slice(0, -'/regenerate'.length) : `${path}/${reference.id}`
  const detail = await request('GET', location)
  assert.equal(detail.id, reference.id)
  assert.equal(detail.revision, expectedRevision)
  const usage = await request('GET', jobPath + '/usage')
  assert.equal(usage.request_count, 1)
  const [dispatch] = usage.requests
  assert.equal(dispatch.status, 'completed')
  assert.deepEqual([dispatch.capability, dispatch.input_tokens, dispatch.output_tokens, dispatch.usage_source],
    ['chat', 100, 30, 'provider'])
  if (detail.context_plan) {
    assert.equal(dispatch.window_tokens, detail.context_plan.window)
    assert.equal(dispatch.output_limit, detail.context_plan.output_reserve)
  }
  const history = await request('GET', jobPath + '/steps')
  assert.equal(history.events.at(-1).kind, 'job_completed')
  assert.doesNotMatch(JSON.stringify([history, usage]), /correct_option_ids|accepted_answers|questions_json|evidence_anchor/)
  if (!path.endsWith('/regenerate')) {
    const repeated = await request('POST', path, command)
    assert.equal(repeated.job_id, job.id)
    assert.deepEqual(repeated.result_ref, reference)
    await assert.rejects(request('POST', path, { ...command, title: '另一个标题' }), { status: 409 })
  }
  return detail
}
