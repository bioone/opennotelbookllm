// Run in the supplied project after building the Rust core and web renderer.
// The fixture-only mode needs only Node. The integration mode needs Electron.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url))
const require = createRequire(import.meta.url)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function readFixtures() {
  const manifest = JSON.parse(await readFile(path.join(fixtures, 'verification.json'), 'utf8'))
  assert.equal(manifest.specimens.length, 2)
  const inputs = []
  for (const { name: filename, raw_sha256: sha256 } of manifest.specimens) {
    const file = path.join(fixtures, filename)
    const bytes = await readFile(file)
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-')
    assert.equal(sha(bytes), sha256, filename)
    inputs.push({ file, sha256 })
  }
  assert.notEqual(inputs[0].sha256, inputs[1].sha256)
  return inputs
}

async function testIdentity(inputs, electron, executablePath, core) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'notebook-identity-'))
  let app
  async function open() {
    const args = [path.join(root, 'tests/electron-harness.cjs')]
    if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
    if (process.getuid?.() === 0) args.unshift('--no-sandbox')
    const env = { ...process.env, ON_DATA_DIR: dataDir, ON_CORE_BIN: core }
    delete env.ON_DEV_URL
    delete env.ON_TEST_PROFILE_DIR
    delete env.ELECTRON_RUN_AS_NODE
    app = await electron.launch({ executablePath, args, env, timeout: 30_000 })
    const page = await app.firstWindow({ timeout: 30_000 })
    page.setDefaultTimeout(30_000)
    await page.waitForURL('notebook://app/index.html')
    // The application registers the bridge after attempting to start the core.
    // Read its real status once, including any concrete start-up error.
    const state = await page.evaluate(() => window.notebook.runtime())
    if (state.state !== 'ready') throw new Error(state.error || 'Rust core was not ready')
    return page
  }
  const api = (page, method, route, body) =>
    page.evaluate(([m, r, b]) => window.notebook.request(m, r, b), [method, route, body])
  async function submit(page, file, notebookId) {
    await app.evaluate(({ dialog }, filename) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] })
    }, file)
    const jobId = await page.evaluate(async notebookId => {
      const selection = await window.notebook.pickImportFiles()
      const [job] = await window.notebook.importFiles(selection.id, {
        notebook_ids: [notebookId], transformation_ids: [], embed: false,
      })
      return job.id
    }, notebookId)
    const until = Date.now() + 60_000
    while (Date.now() < until) {
      const job = await api(page, 'GET', '/api/jobs/' + jobId)
      if (job.status === 'completed') {
        assert.ok(job.result?.source_id, 'completed import has no source_id')
        return job.result.source_id
      }
      if (['failed', 'cancelled'].includes(job.status)) throw Error(job.error || job.status)
      await delay(150)
    }
    throw Error('PDF import did not complete within 60 seconds')
  }
  async function verifyAsset(page, id, expected) {
    const bytes = await page.evaluate(async sourceId => {
      const bytes = await window.notebook.readSourcePdf(sourceId)
      return bytes ? Array.from(bytes) : null
    }, id)
    assert.ok(bytes, 'original PDF missing for ' + id)
    assert.equal(sha(Buffer.from(bytes)), expected, 'reader opened the wrong original')
  }
  try {
    let page = await open()
    const book = await api(page, 'POST', '/api/notebooks', { name: 'Source identity regression' })
    const [a, b] = inputs
    const idA = await submit(page, a.file, book.id)
    const idB = await submit(page, b.file, book.id)
    const detailA = await api(page, 'GET', '/api/sources/' + idA)
    const detailB = await api(page, 'GET', '/api/sources/' + idB)
    assert.ok(detailA.content.trim().length > 0, 'missing extracted text')
    assert.equal(detailA.content, detailB.content, 'test precondition: equal extracted text')
    assert.notEqual(idA, idB, 'regression: different originals were merged')
    const renamed = path.join(dataDir, 'same-bytes-another-name.pdf')
    await copyFile(a.file, renamed)
    assert.equal(await submit(page, renamed, book.id), idA, 'identical original was duplicated')
    await verifyAsset(page, idA, a.sha256)
    await verifyAsset(page, idB, b.sha256)
    await app.close()
    app = undefined
    page = await open()
    const workspace = await api(page, 'GET', '/api/notebooks/' + book.id + '/workspace')
    assert.deepEqual(workspace.sources.map(s => s.id).sort(), [idA, idB].sort())
    await verifyAsset(page, idA, a.sha256)
    await verifyAsset(page, idB, b.sha256)
    console.log('PASS desktop bridge: A/B distinct, renamed A reused, originals correct after restart')
  } finally {
    try {
      if (app) await app.close()
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 })
    }
  }
}

const inputs = await readFixtures()
if (process.argv.includes('--fixtures-only')) {
  console.log('PASS fixture signatures and SHA-256. No application behavior was exercised.')
} else {
  let runtime
  try {
    const { _electron } = await import('playwright')
    const executablePath = require('electron')
    const binaryName = process.platform === 'win32' ? 'open-notebook-core.exe' : 'open-notebook-core'
    let core
    if (process.env.ON_CORE_BIN) {
      core = path.resolve(process.env.ON_CORE_BIN)
    } else {
      const target = process.env.CARGO_TARGET_DIR
        ? path.resolve(process.env.CARGO_TARGET_DIR)
        : path.join(root, 'target')
      for (const profile of ['debug', 'release']) {
        const candidate = path.join(target, profile, binaryName)
        try {
          await access(candidate)
          core = candidate
          break
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }
      if (!core) throw new Error('Build the core with cargo build -p open-notebook-core or npm run build:core, or set ON_CORE_BIN.')
    }
    await Promise.all([core, executablePath, path.join(root, 'apps/desktop/dist/index.html')].map(file => access(file)))
    runtime = { electron: _electron, executablePath, core }
  } catch (error) {
    console.error('BLOCKED: require locked npm dependencies, Electron, built core and renderer.', error.message)
    process.exitCode = 2
  }
  if (runtime) await testIdentity(inputs, runtime.electron, runtime.executablePath, runtime.core)
}
