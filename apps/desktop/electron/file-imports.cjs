'use strict'

const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { DOCUMENT_EXTENSIONS, SCAN_EXTENSIONS, MAX_FILE_BYTES } = require('./document-imports.cjs')

const AUDIO_EXTENSIONS = Object.freeze(['wav', 'mp3'])
const FILE_EXTENSIONS = Object.freeze(['pdf', 'txt', 'md', 'markdown', ...DOCUMENT_EXTENSIONS, ...SCAN_EXTENSIONS, ...AUDIO_EXTENSIONS])
const EXTENSIONS = new Set(FILE_EXTENSIONS.map(extension => `.${extension}`))
const AUDIO_EXT_SET = new Set(AUDIO_EXTENSIONS.map(extension => `.${extension}`))
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const assetKey = new RegExp(`^${UUID}\\.(?:${FILE_EXTENSIONS.join('|')})$`)
const jobId = new RegExp(`^${UUID}$`)

function extractionError(error, filename) {
  if (error.extractionFailure) return error.extractionFailure
  const message = error.message || ''
  if (/超时/.test(message)) return 'timeout'
  if (/UTF-8/.test(message)) return 'encoding'
  if (/没有|扫描件/.test(message)) return 'empty'
  if (/超过|50 MB/.test(message)) return 'too_large'
  return filename?.endsWith('.pdf') ? 'pdf' : 'unreadable'
}

function createFileImports({ dataDir, pick, extract, request }) {
  let selection, submitting = false
  let paused = false
  let queue = Promise.resolve()
  const scheduled = new Map()

  async function staging(create = false) {
    const directory = path.join(dataDir, 'import-staging')
    if (create) await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    const expected = path.join(await fs.realpath(dataDir), 'import-staging')
    if (!(await fs.lstat(directory)).isDirectory() || await fs.realpath(directory) !== expected) {
      throw new Error('导入暂存目录不可用。')
    }
    return directory
  }

  async function pickFiles() {
    if (submitting) throw new Error('正在保存当前选择，请稍后再试。')
    const result = await pick()
    if (result.canceled || !result.filePaths.length) return null
    return acceptFiles(result.filePaths)
  }

  async function acceptFiles(filePaths) {
    if (submitting) throw new Error('正在保存当前选择，请稍后再试。')
    if (!Array.isArray(filePaths) || !filePaths.length) return null
    if (filePaths.length > 50) throw new Error('一次最多导入 50 个文件。')
    if (!filePaths.every(file => typeof file === 'string' && file.length > 0 && path.isAbsolute(file))) {
      throw new Error('无效的本地文件路径。')
    }
    selection = { id: randomUUID(), paths: filePaths }
    return { id: selection.id, names: selection.paths.map(file => path.basename(file)) }
  }

  async function importFiles(id, options) {
    if (submitting || !selection || id !== selection.id) throw new Error('文件选择已失效，请重新选择。')
    const { notebook_ids, transformation_ids, embed, title } = options || {}
    const validIds = (values, maximum) => Array.isArray(values) && values.length <= maximum && values.every(v => typeof v === 'string' && v.length <= 100)
    if (!validIds(notebook_ids, 100) || !validIds(transformation_ids, 32) || typeof embed !== 'boolean' ||
        (title !== undefined && (typeof title !== 'string' || [...title].length > 500))) throw new Error('导入选项无效。')
    const files = selection.paths
    submitting = true
    const staged = []
    try {
      const directory = await staging(true)
      const items = []
      for (const filename of files) {
        const name = path.basename(filename)
        const extension = path.extname(filename).toLowerCase()
        const asset = `${randomUUID()}${extension}`
        const target = path.join(directory, asset)
        let copied = false
        try {
          const info = await fs.stat(filename)
          if (!EXTENSIONS.has(extension) || !info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('unsupported file')
          await fs.copyFile(filename, target, constants.COPYFILE_EXCL)
          copied = true
          if ((await fs.stat(target)).size > MAX_FILE_BYTES) throw new Error('oversize file')
          staged.push(target)
          items.push({ kind: 'file', asset, name, ...(files.length === 1 && title ? { title } : {}) })
        } catch {
          if (copied) await fs.unlink(target).catch(() => {})
          items.push({ kind: 'unreadable_file', name })
        }
      }
      const jobs = await request('POST', '/api/source-imports', { notebook_ids, transformation_ids, embed, items })
      selection = undefined
      for (const job of jobs) {
        schedule(job)
        if (job.status === 'failed' && items[job.position]?.asset) {
          await fs.unlink(path.join(directory, items[job.position].asset)).catch(() => {})
        }
      }
      return jobs
    } catch (error) {
      if (error.status >= 400 && error.status < 500) await Promise.all(staged.map(file => fs.unlink(file).catch(() => {})))
      else {
        // On a lost response, admission may have committed. Never delete its
        // staged bytes or automatically resubmit; recover any queued handoffs.
        selection = undefined
        void request('GET', '/api/source-imports').then(jobs => jobs.forEach(schedule)).catch(() => {})
      }
      throw error
    } finally { submitting = false }
  }

  function schedule(job) {
    if (paused || job?.kind !== 'source_import' || job.status !== 'queued' || job.phase !== 'extract' ||
        !jobId.test(job.id) || scheduled.has(job.id)) return
    const controller = new AbortController()
    scheduled.set(job.id, controller)
    // One detached desktop owner. Do not queue 50 extracted page arrays in
    // memory; wait for Rust to finish each item before extracting the next.
    queue = queue.then(() => processFile(job.id, controller.signal)).catch(() => {}).finally(() => scheduled.delete(job.id))
  }

  // A click can race successful publication. Only the core's committed
  // cancellation of this exact import can interrupt its local worker.
  function confirmCancellation(id, receipt) {
    if (receipt?.id !== id || receipt.kind !== 'source_import' || receipt.status !== 'cancelled') return false
    const controller = scheduled.get(id)
    if (!controller || controller.signal.aborted) return false
    controller.abort()
    return true
  }

  // An address that served a PDF is staged by the core rather than by the
  // picker, so this process never saw a submission to schedule from. Nothing
  // here learns an asset key: it asks the core which items are waiting for
  // extraction and runs the same handoff a picked file would use. Safe to call
  // at any time, and the only thing that recovers such an item after a restart.
  async function reconcile() {
    if (paused) return
    const jobs = await request('GET', '/api/source-imports')
    if (Array.isArray(jobs)) jobs.forEach(schedule)
  }

  async function processFile(id, signal) {
    if (paused || signal.aborted) return
    const endpoint = `/api/source-imports/${id}/file`
    const input = await request('GET', endpoint)
    if (!input || signal.aborted) return
    let payload, filename
    try {
      if (!assetKey.test(input.asset)) throw new Error('invalid staged key')
      filename = path.join(await staging(), input.asset)
      if (!(await fs.lstat(filename)).isFile()) throw new Error('invalid staged file')
      const extension = path.extname(filename).toLowerCase()
      if (AUDIO_EXT_SET.has(extension)) {
        payload = { transcribe: true }
      } else {
        if (paused || signal.aborted) return
        const extracted = await extract(filename, signal)
        if (paused || signal.aborted) return
        const pages = extracted.pages ?? [{ page: null, text: extracted.content }]
        // Glyph boxes travel as their own page-numbered map, so the parsed-text
        // shape the core already accepts is untouched.
        const geometry = {}
        for (const page of pages) {
          if (page.geometry && page.page !== null && page.page !== undefined) geometry[String(page.page)] = page.geometry
        }
        payload = { pages: pages.map(page => ({ page: page.page, text: page.text })), geometry }
        if (Array.isArray(extracted.cells) && extracted.cells.length) payload.cells = extracted.cells
        if (typeof extracted.image_digest === 'string') payload.image_digest = extracted.image_digest
        if (extension === '.epub') {
          payload.chapters = extracted.chapters
          payload.epub_digest = extracted.epub_digest
        }
        if (Buffer.byteLength(JSON.stringify(payload)) > 32 * 1024 * 1024) payload = { error: 'too_large' }
      }
    } catch (error) { payload = { error: extractionError(error, filename) } }
    if (paused || signal.aborted) return
    let result
    try { result = await request('POST', endpoint, payload) }
    catch {
      if (paused || signal.aborted) return
      // The first handoff may have committed. This only records failure if
      // Rust still awaits extraction; it cannot undo an accepted handoff.
      result = await request('POST', endpoint, { error: 'unreadable' })
    }
    while (result.status === 'queued' || result.status === 'running') {
      await delay(350)
      if (paused || signal.aborted) return
      result = await request('GET', `/api/jobs/${id}`)
    }
  }

  return { pickFiles, acceptFiles, importFiles, schedule, reconcile, confirmCancellation,
    pause: () => { paused = true }, resume: () => { paused = false }, idle: () => queue }
}

module.exports = { createFileImports, FILE_EXTENSIONS }
