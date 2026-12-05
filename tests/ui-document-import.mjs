import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { _electron as electron } from 'playwright'
import { root, binary, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const dataDir = await mkdtemp(path.join(tmpdir(), 'on-documents-'))
const selected = path.join(dataDir, 'selected')
const fixtureRoot = path.join(root, 'tests', 'fixtures', 'document-import')
const title = '本地文档验收'
let app

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = { ...process.env, ON_DATA_DIR: dataDir, ON_CORE_BIN: binary }
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(title, { exact: true }).click()
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
  return page
}

async function close() {
  const closing = app
  app = undefined
  const launcher = closing.process()
  let watchdog
  try {
    await Promise.race([closing.close(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Electron did not close')), 5000)
    })])
    assert.equal(launcher.exitCode, 0)
  } catch (error) {
    if (launcher.exitCode === null && launcher.signalCode === null) {
      if (process.platform === 'win32') {
        await exec('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F'], { timeout: 5000, windowsHide: true })
      } else launcher.kill('SIGKILL')
    }
    throw error
  } finally { clearTimeout(watchdog) }
}

const request = (page, method, url, body) => page.evaluate(([verb, route, value]) => window.notebook.request(verb, route, value), [method, url, body])

async function submit(page, files) {
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.filePickerExtensions = options.filters[0].extensions
      return { canceled: false, filePaths: paths }
    }
  }, files.map(file => path.join(selected, file)))
  await page.getByRole('button', { name: '添加资料', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加研究资料' })
  await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
  const filters = await app.evaluate(() => globalThis.filePickerExtensions)
  for (const filename of files) assert(filters.includes(path.extname(filename).slice(1).toLowerCase()), `picker omits ${filename}`)
  await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
  return dialog
}

let fetched = 0
const server = createServer((_req, res) => { fetched++; res.end('MUST_NOT_FETCH') })
server.listen(0, '127.0.0.1')
await once(server, 'listening')

try {
  await mkdir(selected)
  const url = `http://127.0.0.1:${server.address().port}/resource`
  const cases = [{ name: '本地网页.HTML', bytes: Buffer.from(`<!doctype html><title>IGNORE_TITLE</title><h1>Orchard &amp; 秋天</h1><p>Exact HTML body<br>Second line</p><img src="${url}"><iframe src="${url}"></iframe><script>fetch('${url}')</script>`), text: 'Orchard & 秋天\nExact HTML body\nSecond line' }]
  cases.push({ name: 'classic.htm', bytes: Buffer.from('<!doctype html><meta charset="windows-1252"><p>Café goods</p>', 'latin1'), text: 'Café goods' })
  for (const [relative, text] of [
    ['office/legacy-paper.doc', 'Orchard legacy report\n第二段：秋天'],
    ['office/modern-paper.docx', 'Orchard modern report\n\n第二段：春天'],
    ['office/legacy-slides.ppt', '[Slide 1]\nOrchard legacy first\n\n[Slide 2]\n第二张幻灯片\nHarvest\nCount\nPear\n3'],
    ['office/modern-slides.pptx', '[Slide 1]\nOrchard modern first\n\n[Slide 2]\n第二张幻灯片\nHarvest\tCount\nPear\t3'],
    ['office/legacy-ledger.xls', '[Orchard]\nVariety\t\tCount\n秋梨\t\t3\n\n[Second]\nWarehouse notes'],
    ['office/modern-ledger.xlsx', '[Orchard]\nVariety\t\tCount\n秋梨\t\t3\n\n[Second]\nModern warehouse notes'],
    ['open/report.odt', 'Orchard field report\n\n采摘日记\n\n品种\t数量'],
    ['open/inventory.ods', '[Inventory]\n果篮\t\t7\nPear\tPear\nPear\tPear\n\n[End]\nLedger end'],
    ['open/briefing.odp', '[Slide 1]\nOrchard slide\n\n[Slide 2]\n结果幻灯片\nApples\t5'],
    ['open/chapters.epub', 'Orchard first chapter\n\n最后一章：仓库'],
  ]) cases.push({ name: path.basename(relative), bytes: await readFile(path.join(fixtureRoot, relative)), text })
  const failures = [
    { name: 'empty-paper.docx', bytes: await readFile(path.join(fixtureRoot, 'office/empty-paper.docx')), reason: /没有可提取的正文/ },
    { name: 'empty.htm', bytes: await readFile(path.join(fixtureRoot, 'open/empty.htm')), reason: /没有可提取的正文/ },
    { name: 'mislabeled.xlsx', bytes: cases.find(f => f.name === 'modern-slides.pptx').bytes, reason: /文档无法解析/ },
  ]
  for (const file of [...cases, ...failures]) await writeFile(path.join(selected, file.name), file.bytes)
  const seed = await startCore(dataDir)
  let notebook, unlinked
  try {
    notebook = await seed.core.request('POST', '/api/notebooks', { name: title })
    unlinked = await seed.core.request('POST', '/api/notebooks', { name: '不接收此批的笔记本' })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }
  let page = await launch()
  const dialog = await submit(page, [...cases, ...failures].map(f => f.name))
  const settled = `已完成 ${cases.length}/${cases.length + failures.length} 份 · 处理中 0 · 失败 ${failures.length}`
  await dialog.getByRole('status').filter({ hasText: settled }).waitFor({ timeout: 30_000 })
  for (const { name, reason } of failures) await dialog.getByRole('listitem', { name }).getByText(reason).waitFor()
  const originalReceipts = await request(page, 'GET', '/api/source-imports')
  const empty = originalReceipts.find(job => job.label === failures[0].name)
  assert.equal(empty.status, 'failed')
  assert.equal(empty.source_id, null)
  await assert.rejects(request(page, 'GET', `/api/source-imports/${empty.id}/file`), /不允许/)
  await dialog.getByRole('listitem', { name: failures[0].name }).getByRole('button', { name: '重试', exact: true }).click()
  await page.waitForFunction(async id => (await window.notebook.request('GET', '/api/source-imports')).some(job =>
    job.retry_of === id && job.status === 'failed' && !job.source_id), empty.id)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  const assetDir = path.join(dataDir, 'assets')
  async function verify(page) {
    const { sources } = await request(page, 'GET', `/api/notebooks/${notebook.id}/workspace`)
    assert.equal(sources.length, cases.length)
    assert.deepEqual((await request(page, 'GET', `/api/notebooks/${unlinked.id}/workspace`)).sources, [])
    for (const file of cases) {
      const source = sources.find(s => s.title === file.name)
      assert(source, file.name)
      assert.equal(source.kind, 'document')
      const detail = await request(page, 'GET', `/api/sources/${source.id}`)
      assert.equal(detail.content, file.text)
      assert(detail.chunks.length > 0 && detail.chunks.every(chunk => chunk.page === null))
      assert.deepEqual(await readFile(path.join(assetDir, `${source.id}${path.extname(file.name).toLowerCase()}`)), file.bytes)
    }
    assert.equal((await readdir(assetDir)).length, cases.length)
    assert.equal(fetched, 0, 'HTML parsing must not load a resource')
    return sources
  }
  for (const file of cases) await page.getByRole('button', { name: `资料上下文：${file.name}（全文）`, exact: true }).waitFor()
  await verify(page)
  await close()
  await rm(selected, { recursive: true })
  page = await launch()
  const sources = await verify(page)
  const filtered = await request(page, 'GET', '/api/sources?kind=document')
  assert.deepEqual(filtered.items.map(s => s.id).sort(), sources.map(s => s.id).sort())
  const bundle = await request(page, 'GET', `/api/notebooks/${notebook.id}/export`)
  for (const item of bundle.sources) {
    assert.equal(item.source.kind, 'document')
    assert.deepEqual(item.pages, [{ page: null, text: cases.find(f => f.name === item.source.title).text }])
  }
  const invalid = structuredClone(bundle)
  invalid.sources[0].pages[0].page = 1
  await assert.rejects(request(page, 'POST', '/api/import', { bundle: invalid }), /非 PDF 文档不能包含页码/)
  const imported = await request(page, 'POST', '/api/import', { bundle })
  assert.equal((await request(page, 'GET', `/api/notebooks/${imported.id}/workspace`)).sources.length, cases.length)
  await page.locator('.source-open').filter({ hasText: cases[0].name }).click()
  await page.getByRole('dialog').getByText(/Exact HTML body/).waitFor()
  for (const source of sources) {
    await request(page, 'DELETE', `/api/notebooks/${notebook.id}/sources/${source.id}`)
    const extension = path.extname(source.title).toLowerCase()
    const asset = path.join(assetDir, `${source.id}${extension}`)
    assert.deepEqual(await readFile(asset), cases.find(f => f.name === source.title).bytes)
    const deleted = await request(page, 'DELETE', `/api/sources/${source.id}`)
    assert.equal(deleted.cleanup_pending, false)
    await assert.rejects(readFile(asset), { code: 'ENOENT' })
  }
  assert.equal(fetched, 0)
  console.log(`PASS ${cases.length} document extensions, ${failures.length} failed items, restart, backup/restore, and original lifecycle`)
} finally {
  try { if (app) await close() } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
