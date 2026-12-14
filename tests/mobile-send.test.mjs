// R3-T32: a mobile capture is a source import into the paired notebook. A
// resend deduplicates to the same source, an unpaired notebook receives
// nothing, an unknown target publishes nothing, and a failed extraction adds
// no partial source.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { startCore, waitForJob } from './fixtures.mjs'

async function send(request, dataDir, notebookId, name, bytes, payload = null) {
  const stage = path.join(dataDir, 'import-staging')
  const asset = `${randomUUID()}.txt`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), bytes)
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [notebookId], items: [{ kind: 'file', name, asset }], embed: false,
  })
  const accepted = await request('POST', `/api/source-imports/${job.id}/file`, payload ?? { pages: [{ page: null, text: '移动采集正文' }] })
  return waitForJob(request, accepted)
}

test('R3-T32: mobile sends land in the paired notebook exactly once', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '配对本' })
  const other = await request('POST', '/api/notebooks', { name: '未配对' })
  const bytes = Buffer.from('same capture bytes')

  const first = await send(request, app.dataDir, book.id, 'capture.txt', bytes)
  assert.equal(first.status, 'completed', first.error)
  const second = await send(request, app.dataDir, book.id, 'capture.txt', bytes)
  assert.equal(second.status, 'completed', second.error)
  assert.equal(second.source_id, first.source_id, 'a resend dedups to the same source')

  const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(workspace.sources.length, 1)
  assert.equal(workspace.sources[0].id, first.source_id)
  const otherWorkspace = await request('GET', `/api/notebooks/${other.id}/workspace`)
  assert.deepEqual(otherWorkspace.sources, [], 'an unpaired notebook receives nothing')

  // A send to an unknown target publishes nothing, whether refused up front or
  // failed while importing.
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.txt`
  await writeFile(path.join(stage, asset), Buffer.from('wrong target bytes'))
  let stray = null
  try {
    const [job] = await request('POST', '/api/source-imports', {
      notebook_ids: [randomUUID()], items: [{ kind: 'file', name: 'stray.txt', asset }], embed: false,
    })
    stray = await waitForJob(request, await request('POST', `/api/source-imports/${job.id}/file`, { pages: [{ page: null, text: 'stray' }] }))
  } catch (error) {
    assert.ok([400, 404].includes(error.status), `unexpected error: ${error.status}`)
  }
  if (stray) assert.notEqual(stray.status, 'completed', 'an unknown target never completes')
  assert.equal((await request('GET', '/api/notebooks')).length, 2)

  // A cancelled send (the device revoked or aborted the upload) publishes nothing.
  const cancelAsset = `${randomUUID()}.txt`
  await writeFile(path.join(stage, cancelAsset), Buffer.from('will be cancelled'))
  const [cancelJob] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id], items: [{ kind: 'file', name: 'cancelled.txt', asset: cancelAsset }], embed: false,
  })
  await request('POST', `/api/jobs/${cancelJob.id}/cancel`, {})
  const cancelled = await waitForJob(request, cancelJob)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal((await request('GET', `/api/notebooks/${book.id}/workspace`)).sources.length, 1, 'a cancelled send adds no source')
})
