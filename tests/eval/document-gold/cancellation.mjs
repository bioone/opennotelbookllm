import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFileImports } from '../../../apps/desktop/electron/file-imports.cjs'
import { MAX_FILE_BYTES, readUtilityResult } from '../../../apps/desktop/electron/document-imports.cjs'
import { extractFile } from '../../../apps/desktop/electron/extract.mjs'

test('R3-T14: PDF workers stop before and after spawn and discard late messages', async () => {
  for (const beforeSpawn of [true, false]) {
    const instance = new EventEmitter()
    const controller = new AbortController()
    const events = []
    instance.postMessage = () => events.push('sent')
    instance.kill = () => events.push('stopped')
    const result = readUtilityResult(instance, 'scan.pdf', controller.signal, 1000)
    if (!beforeSpawn) instance.emit('spawn')
    controller.abort()
    if (beforeSpawn) instance.emit('spawn')
    instance.emit('message', { ok: true, data: { content: 'late result' } })
    instance.emit('exit', 1)
    await assert.rejects(result, { name: 'AbortError' })
    assert.deepEqual(events, beforeSpawn ? ['stopped'] : ['sent', 'stopped'])
  }
})

test('R3-T14: oversize and malformed PDF inputs fail without producing pages', { timeout: 10_000 }, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'on-extraction-limits-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const file = path.join(dataDir, 'broken.pdf')
  await writeFile(file, '%PDF-1.4\n%%EOF\n')
  await assert.rejects(extractFile(file), error => error.name === 'InvalidPDFException')
  await truncate(file, MAX_FILE_BYTES + 1)
  await assert.rejects(extractFile(file), /50 MB/)
})

test('R3-T14: only a confirmed cancellation interrupts its own extraction and frees the queue', { timeout: 8_000 }, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'on-extraction-cancel-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const directory = path.join(dataDir, 'import-staging')
  await mkdir(directory)
  const jobs = [0, 1, 2].map(() => ({
    id: randomUUID(), kind: 'source_import', status: 'queued', phase: 'extract',
  }))
  const [first, cancelledInQueue, last] = jobs
  const assets = jobs.map(job => job.id + '.pdf')
  for (const asset of assets) await writeFile(path.join(directory, asset), 'staged extraction fixture')
  const began = Promise.withResolvers()
  const read = [], published = []
  const imports = createFileImports({
    dataDir,
    request: async (method, url, body) => {
      const id = url.split('/')[3]
      if (method === 'GET') return { asset: id + '.pdf' }
      published.push([id, body])
      return { status: 'completed' }
    },
    extract: async (filename, signal) => {
      read.push(path.basename(filename))
      if (path.basename(filename) === assets[0]) {
        began.resolve(signal)
        return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      return { content: 'Second successful extraction' }
    },
  })
  jobs.forEach(imports.schedule)
  const signal = await began.promise
  assert.ok(signal instanceof AbortSignal, 'the worker must receive the per-job abort signal')
  const cancelled = job => ({ ...job, status: 'cancelled' })
  assert.equal(imports.confirmCancellation(first.id, { ...first, status: 'completed' }), false)
  assert.equal(imports.confirmCancellation(first.id, cancelled(last)), false)
  assert.equal(imports.confirmCancellation(cancelledInQueue.id, cancelled(cancelledInQueue)), true)
  assert.equal(signal.aborted, false)
  assert.equal(imports.confirmCancellation(first.id, cancelled(first)), true)
  assert.equal(signal.aborted, true)
  await imports.idle()
  assert.deepEqual(read, [assets[0], assets[2]])
  assert.deepEqual(published, [[last.id, { pages: [{ page: null, text: 'Second successful extraction' }], geometry: {} }]])
  assert.equal(imports.confirmCancellation(first.id, cancelled(first)), false)
})
