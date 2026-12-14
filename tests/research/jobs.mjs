import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { startCore, waitForJob } from '../fixtures.mjs'

const jobPath = id => `/api/jobs/${id}`
const reportPath = id => `/api/research-reports/${id}`
const answer = { blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [] }

export function registerReportJobChecks({ setup, typedFixture }) {
  test('R3-T13: repeated submission shares one job and rejects a changed command', async t => {
    const fx = await setup(t, () => answer)
    const command = { background: true, client_request_id: randomUUID(), budget: 1 }
    const [first, second] = await Promise.all([fx.start(command), fx.start(command)])
    assert.equal(second.job_id, first.job_id)
    const job = await waitForJob(fx.request, await fx.request('GET', jobPath(first.job_id)))
    assert.equal(job.status, 'completed')
    const receipt = await fx.start(command)
    assert.equal(receipt.status, 'completed')
    assert.deepEqual(receipt.result_ref, job.result.result_ref)
    await assert.rejects(fx.start({ ...command, budget: 2 }), { status: 409 })
    const workspace = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
    await fx.request('PATCH', '/api/sources/' + workspace.sources[0].id, { title: '已修改的资料标题' })
    await assert.rejects(fx.start(command), { status: 409 })
    assert.equal(fx.chatCalls().length, 1)
  })

  test('R3-T13: background submission, durable result, cursor replay and late cancellation', async t => {
    const fx = await setup(t, () => answer)
    const created = await fx.start({ background: true })
    assert.ok(created.job_id, 'the background request returns a durable job')
    const path = jobPath(created.job_id)
    const job = await waitForJob(fx.request, await fx.request('GET', path))
    assert.equal(job.kind, 'research_report')
    assert.equal(job.status, 'completed')
    assert.equal(job.result.report_id, created.report_id)
    assert.deepEqual(job.result.result_ref, { kind: 'research_report', id: created.report_id })
    const report = await fx.request('GET', reportPath(created.report_id))
    assert.equal(report.job_id, job.id)
    assert.equal(report.status, 'completed')
    assert.equal((await fx.request('POST', path + '/cancel')).status, 'completed')
    const history = await fx.request('GET', path + '/steps')
    assert.deepEqual(history.steps.map(step => [step.step_key, step.state]), [['synthesis:0', 'completed']])
    assert.doesNotMatch(JSON.stringify(history), /干燥条件|校准响应|传感器|报告模型|chat_model|example.org/)
    assert.equal(history.events.at(-1).kind, 'job_completed')
    const first = history.events[0].seq
    const events = await fx.request('GET', path + '/events?after_seq=' + first)
    assert.deepEqual(events.events, history.events.slice(1))
    assert.equal(events.next_after_seq, history.events.at(-1).seq)
    assert.deepEqual((await fx.request('GET', path + '/events?after_seq=' + events.next_after_seq)).events, [])
    await assert.rejects(fx.request('GET', path + '/events?after_seq=-1'), { status: 400 })
    assert.equal(fx.chatCalls().length, 1)
  })

  test('R3-T13: paging a long event stream never skips the undelivered tail', async t => {
    const fx = await setup(t, () => answer)
    const report = await fx.start({ budget: 1 })
    const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
    try {
      db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
        INSERT INTO job_events(job_id,kind,created_at) SELECT ?, 'fixture', 'now' FROM n`).run(report.job_id)
      const ids = db.prepare('SELECT seq FROM job_events WHERE job_id=? ORDER BY seq').all(report.job_id)
      const route = jobPath(report.job_id) + '/events'
      const first = await fx.request('GET', route)
      assert.equal(first.events.length, 200)
      assert.ok(first.has_more && first.next_after_seq < first.last_event_id)
      const second = await fx.request('GET', route + '?after_seq=' + first.next_after_seq)
      assert.equal(second.has_more, false)
      assert.deepEqual([...first.events, ...second.events].map(e => e.seq), ids.map(e => e.seq))
      assert.equal(fx.chatCalls().length, 1)
    } finally { db.close() }
  })

  test('R3-T13: cancellation while the provider is busy never publishes the late reply', { timeout: 30_000 }, async t => {
    const fx = await typedFixture(t)
    try {
      const pending = fx.start({ background: true })
      await fx.arrived.promise
      const accepted = await pending
      const path = jobPath(accepted.job_id)
      const list = await fx.request('GET', `/api/notebooks/${fx.book.id}/research-reports`)
      assert.equal(list.reports[0].job_id, accepted.job_id)
      const cancelled = await fx.request('POST', path + '/cancel')
      assert.equal(cancelled.status, 'cancelled')
      assert.equal(cancelled.remote_state, 'unknown')
      fx.release.resolve()
      const report = await fx.request('GET', reportPath(accepted.report_id))
      assert.equal(report.status, 'interrupted')
      assert.equal(report.stop_reason, 'cancelled')
      assert.equal(report.blocks, undefined)
      assert.deepEqual(report.candidates, [])
      const detail = await fx.request('GET', path + '/steps')
      assert.equal(detail.job.result, null)
      assert.equal(detail.steps[0].state, 'unknown_remote')
      assert.equal(detail.events.at(-1).kind, 'job_cancelled')
      await assert.rejects(fx.request('POST', path + '/retry', {}), { status: 409 })
      assert.equal(fx.provider.calls.length, 1)
    } finally { fx.release.resolve() }
  })

  test('R3-T13: a crash during a model call preserves unknown_remote and never replays it', { timeout: 30_000 }, async t => {
    const fx = await typedFixture(t)
    let restarted
    try {
      const accepted = await fx.start({ background: true })
      await fx.arrived.promise
      await fx.app.core.stop()
      fx.release.resolve()
      restarted = await startCore(fx.app.dataDir)
      const call = restarted.core.request.bind(restarted.core)
      const path = jobPath(accepted.job_id)
      const detail = await call('GET', path + '/steps')
      assert.equal(detail.job.status, 'failed')
      assert.equal(detail.job.remote_state, 'unknown')
      assert.equal(detail.job.retryable, false)
      assert.equal(detail.job.resumable, false)
      assert.equal(detail.steps[0].state, 'unknown_remote')
      assert.equal(detail.events.at(-1).kind, 'job_interrupted')
      assert.equal((await call('GET', reportPath(accepted.report_id))).status, 'interrupted')
      await assert.rejects(call('POST', path + '/resume', { confirm_unknown_remote: true }), { status: 409 })
      assert.equal(fx.provider.calls.length, 1)
    } finally {
      fx.release.resolve()
      if (restarted) await restarted.cleanup()
    }
  })

  test('R3-T13: deleting a notebook terminates its pending steps and removes the report', { timeout: 30_000 }, async t => {
    const fx = await typedFixture(t)
    try {
      const accepted = await fx.start({ background: true })
      await fx.arrived.promise
      await fx.request('DELETE', '/api/notebooks/' + fx.book.id)
      fx.release.resolve()
      const detail = await fx.request('GET', jobPath(accepted.job_id) + '/steps')
      assert.equal(detail.job.status, 'cancelled')
      assert.equal(detail.job.notebook_id, null)
      assert.equal(detail.steps[0].state, 'unknown_remote')
      assert.equal(detail.events.at(-1).kind, 'job_cancelled')
      await assert.rejects(fx.request('GET', reportPath(accepted.report_id)), { status: 404 })
    } finally { fx.release.resolve() }
  })

  test('R3-T13: failing the job commit rolls back both the report and candidates', async t => {
    const fx = await setup(t, input => input.evidence.some(item => item.kind === 'web')
      ? answer : { ...answer, gaps: [{ kind: 'unsupported', text: '湿润条件' }] })
    const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
    try {
      db.exec(`CREATE TRIGGER fail_research_job BEFORE UPDATE ON jobs
        WHEN NEW.kind='research_report' AND NEW.status='completed'
        BEGIN SELECT RAISE(ABORT,'publication fault'); END;`)
      await assert.rejects(fx.start({ budget: 1 }), { status: 500 })
      const row = db.prepare('SELECT id,status,report_json FROM research_reports').get()
      assert.equal(row.status, 'failed')
      assert.equal(row.report_json, '{}')
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM research_candidates WHERE report_id=?').get(row.id).n, 0)
      const detail = await fx.request('GET', jobPath(row.id) + '/steps')
      assert.equal(detail.job.status, 'failed')
      assert.equal(detail.events.at(-1).kind, 'job_failed')
      assert.doesNotMatch(JSON.stringify(detail), /publication fault|湿润条件|传感器/)
    } finally { db.close() }
  })
}
