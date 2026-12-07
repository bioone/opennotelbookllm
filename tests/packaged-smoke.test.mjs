import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { _electron as electron } from 'playwright'
import { root } from './fixtures.mjs'
import { pdfFixture } from './pdf-fixture.mjs'
import { scanFixtures } from './ocr-fixture.mjs'

const sha256 = async filename => createHash('sha256').update(await readFile(filename)).digest('hex')
const exec = promisify(execFile)
const killTree = pid => exec('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 })

async function close(app, timeout = 5_000) {
  const launcher = app.process()
  let watchdog
  const timeLimit = new Promise((_, reject) => {
    watchdog = setTimeout(() => reject(new Error('Packaged app did not exit normally before the shutdown deadline')), timeout)
  })
  const alive = () => launcher.pid && launcher.exitCode === null && launcher.signalCode === null
  try {
    await Promise.race([app.close(), timeLimit])
    assert.equal(launcher.exitCode, 0, 'Packaged app exited with a nonzero code')
  } catch (error) {
    // Playwright launches Electron through cmd.exe on Windows. Killing just that PID leaves descendants alive.
    if (alive()) {
      try { await killTree(launcher.pid) }
      catch (cleanupError) {
        if (alive()) throw new AggregateError([error, cleanupError], 'Packaged app shutdown and fallback cleanup both failed')
      }
    }
    throw error
  } finally { clearTimeout(watchdog) }
}

test('shutdown timeout fails promptly and terminates descendants of a stuck launcher', { skip: process.platform !== 'win32', timeout: 9_000 }, async () => {
  const launcher = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    child.once('spawn', () => console.log(child.pid));
    setInterval(() => {}, 1000);
  `], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  let descendant, deadline
  try {
    const [data] = await once(launcher.stdout, 'data', { signal: AbortSignal.timeout(2_000) })
    descendant = Number(data.toString().trim())
    assert(Number.isInteger(descendant) && descendant > 0)
    const neverCloses = { process: () => launcher, close: () => new Promise(() => {}) }
    const outerLimit = new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('close() hung after its timeout')), 3_000) })
    await assert.rejects(Promise.race([close(neverCloses, 100), outerLimit]), /Packaged app did not exit normally/)
    assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' })
  } finally {
    clearTimeout(deadline)
    if (launcher.pid && launcher.exitCode === null && launcher.signalCode === null) await killTree(launcher.pid).catch(() => {})
    if (Number.isInteger(descendant) && descendant > 0) {
      try { process.kill(descendant, 0); await killTree(descendant) } catch { /* No descendant left to clean up. */ }
    }
  }
})

test('packaged Windows app imports PDF, DOCX and scans, preserves originals, and reopens the workspace', { timeout: 150_000 }, async () => {
  assert.equal(process.platform, 'win32', 'Run this test on Windows after building the NSIS target')
  const packageDir = path.resolve(process.env.ON_PACKAGED_DIR || path.join(root, 'release', 'win-unpacked'))
  const executable = path.join(packageDir, 'Open Notebook Rust.exe')
  const testDir = await realpath(await mkdtemp(path.join(tmpdir(), 'on-packaged-')))
  const profile = path.join(testDir, 'electron-profile')
  const dataDir = path.join(testDir, '研究工作区')
  const filename = '双页研究资料.pdf'
  const pdf = path.join(testDir, filename)
  const docName = '文档提取验收.docx'
  const docx = path.join(testDir, docName)
  const scanName = '离线 OCR 验收.pdf'
  const scan = path.join(testDir, scanName)
  const title = '打包版 PDF 验收'
  const env = { ...process.env, ON_DATA_DIR: dataDir }
  delete env.ON_CORE_BIN
  delete env.ON_DEV_URL
  delete env.ELECTRON_RUN_AS_NODE
  let app
  async function launch() {
    app = await electron.launch({ executablePath: executable, args: [`--user-data-dir=${profile}`], env, timeout: 25_000 })
    const runtime = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, resources: process.resourcesPath, profile: app.getPath('userData') }))
    assert.equal(runtime.packaged, true)
    assert.equal(path.normalize(runtime.resources), path.join(packageDir, 'resources'))
    assert.equal(path.normalize(runtime.profile), profile, 'Packaged smoke must not use the current account’s normal profile')
    const page = await app.firstWindow({ timeout: 25_000 })
    page.setDefaultTimeout(12_000)
    await page.waitForURL('notebook://app/index.html')
    const core = await page.evaluate(() => window.notebook.runtime())
    assert.equal(core.state, 'ready', core.error)
    return page
  }
  async function verifyPdf(page) {
    await page.locator('.source-open').filter({ hasText: filename }).click()
    const viewer = page.getByRole('dialog')
    await viewer.getByText('第 1 页', { exact: true }).waitFor()
    await viewer.getByText('第 2 页', { exact: true }).waitFor()
    await viewer.getByText(/Experimental validation on page two\./).waitFor()
    await viewer.getByText(/研究备忘/).waitFor()
  }
  async function verifyDocx(page) {
    await page.locator('.source-open').filter({ hasText: docName }).click()
    const viewer = page.getByRole('dialog')
    await viewer.getByText(/Orchard modern report/).waitFor()
    await viewer.getByText(/第二段：春天/).waitFor()
    assert.equal(await viewer.getByText(/^第 \d+ 页$/).count(), 0)
  }
  try {
    const expectedCore = path.join(root, 'target', 'release', 'open-notebook-core.exe')
    const packagedCore = path.join(packageDir, 'resources', 'core', 'open-notebook-core.exe')
    assert.equal(await sha256(packagedCore), await sha256(expectedCore), 'Packaged core must match the tested release build')
    assert.equal(await sha256(path.join(packageDir, 'resources', 'licenses', 'office_oxide-MIT.txt')),
      await sha256(path.join(root, 'licenses', 'office_oxide-MIT.txt')))
    await writeFile(pdf, pdfFixture())
    await writeFile(docx, await readFile(path.join(root, 'tests/fixtures/document-import/office/modern-paper.docx')))
    await writeFile(scan, scanFixtures().pdf)
    let page = await launch()
    await page.getByRole('button', { name: '创建第一本笔记本', exact: true }).click()
    await page.getByLabel('笔记本名称').fill(title)
    await page.getByRole('button', { name: '创建笔记本', exact: true }).click()
    await page.getByRole('heading', { name: title, exact: true }).waitFor()

    // Only file-picker selection is replaced; the real Windows utility process and Rust core parse and save it.
    await app.evaluate(({ dialog }, filename) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] }) }, pdf)
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await page.getByRole('button', { name: /选择要添加的文件/ }).click()
    await page.getByRole('dialog', { name: '添加研究资料' }).getByRole('button', { name: '添加资料', exact: true }).click()
    // Report the import dialog's error rather than hiding parser failures behind a locator timeout.
    try {
      await page.getByRole('button', { name: `资料上下文：${filename}（全文）`, exact: true }).waitFor()
    } catch (error) {
      const details = await page.getByRole('dialog').innerText({ timeout: 1_000 }).catch(() => '')
      throw new Error(`Packaged PDF did not appear. ${details}`, { cause: error })
    }
    await verifyPdf(page)
    const source = await page.evaluate(async () => {
      const [notebook] = await window.notebook.request('GET', '/api/notebooks')
      return (await window.notebook.request('GET', `/api/notebooks/${notebook.id}/workspace`)).sources[0]
    })
    const originalHash = await sha256(pdf)
    const savedAsset = path.join(dataDir, 'assets', `${source.id}.pdf`)
    assert.equal(await sha256(savedAsset), originalHash)
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await app.evaluate(({ dialog }, filename) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] }) }, docx)
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await page.getByRole('button', { name: /选择要添加的文件/ }).click()
    await page.getByRole('dialog', { name: '添加研究资料' }).getByRole('button', { name: '添加资料', exact: true }).click()
    await page.getByRole('button', { name: `资料上下文：${docName}（全文）`, exact: true }).waitFor()
    await verifyDocx(page)
    const docSource = await page.evaluate(async title => {
      const list = await window.notebook.request('GET', '/api/sources?kind=document')
      return list.items.find(source => source.title === title)
    }, docName)
    assert(docSource)
    const docHash = await sha256(docx)
    const savedDoc = path.join(dataDir, 'assets', `${docSource.id}.docx`)
    assert.equal(await sha256(savedDoc), docHash)
    const closing = app
    app = undefined
    await close(closing)
    page = await launch()
    await page.getByRole('heading', { name: title, exact: true }).waitFor()
    await page.getByRole('button', { name: `资料上下文：${filename}（全文）`, exact: true }).waitFor()
    await verifyPdf(page)
    assert.equal(await sha256(savedAsset), originalHash)
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await verifyDocx(page)
    assert.equal(await sha256(savedDoc), docHash)
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await app.evaluate(({ dialog }, filename) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] }) }, scan)
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await page.getByRole('button', { name: /选择要添加的文件/ }).click()
    await page.getByRole('dialog', { name: '添加研究资料' }).getByRole('button', { name: '添加资料', exact: true }).click()
    try {
      await page.locator('.source-open').filter({ hasText: scanName }).click({ timeout: 30_000 })
    } catch (error) {
      const details = await page.getByRole('dialog').innerText({ timeout: 1_000 }).catch(() => '')
      throw new Error(`Packaged OCR PDF did not appear. ${details}`, { cause: error })
    }
    const scanViewer = page.getByRole('dialog')
    await scanViewer.getByText('第 2 页', { exact: true }).waitFor()
    await scanViewer.getByText(/OFFLINE SCAN CHECK/i).waitFor()
  } finally {
    try { if (app) await close(app) } finally { await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
  }
})
