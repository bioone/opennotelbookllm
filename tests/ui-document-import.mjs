import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { root, binary, startCore, electronEnv } from './fixtures.mjs'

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
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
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
    // R2-T26: close() resolves when the app has stopped accepting work; the
    // launcher's exit event may still be in flight. Wait for the real exit
    // state before asserting the code.
    for (let attempt = 0; attempt < 200 && launcher.exitCode === null && launcher.signalCode === null; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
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
  const csv = 'Code,Measurement,Missing\r\n005,42 mM,'
  const tsv = '物料\t数量\r\n蔗糖\t007'
  cases.push({
    name: '现场读数.CSV', bytes: Buffer.from(`\uFEFF${csv}`), text: `[CSV]\n${csv}`,
    sheet: 'CSV',
    cells: [
      { sheet: 'CSV', coordinate: 'A2', raw: '005', unit: null, missing: false },
      { sheet: 'CSV', coordinate: 'B2', raw: '42 mM', unit: 'mM', missing: false },
      { sheet: 'CSV', coordinate: 'C2', raw: '', unit: null, missing: true },
    ],
  }, {
    name: '测量.tsv', bytes: Buffer.from(`\uFEFF${tsv}`, 'utf16le'), text: `[TSV]\n${tsv}`,
    sheet: 'TSV',
    cells: [{ sheet: 'TSV', coordinate: 'B2', raw: '007', unit: null, missing: false }],
  })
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
      if (file.cells) {
        assert.deepEqual(source.table_sheets, [file.sheet])
        const { cells } = await request(page, 'GET', `/api/sources/${source.id}/cells`)
        for (const cell of file.cells) assert.deepEqual(cells.find(item => item.coordinate === cell.coordinate), cell)
      }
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

  // T03-A / A02. Two PDFs whose extracted text is identical but whose figures
  // differ must each open to their own original in the real reader. Sampling
  // known in-figure pixels avoids depending on text antialiasing differences
  // between rendering engines.
  const identityRoot = path.join(root, 'agent-handoff', 'fixtures')
  const bars = ['same-text-bars-a.pdf', 'same-text-bars-b.pdf']
  await mkdir(selected, { recursive: true })
  for (const name of bars) {
    await writeFile(path.join(selected, name), await readFile(path.join(identityRoot, name)))
  }
  // The reader opened earlier for the HTML case is still up; its backdrop would
  // otherwise intercept the import button.
  const staleClose = page.getByRole('button', { name: '关闭窗口' })
  if (await staleClose.count()) await staleClose.first().click()
  const identityDialog = await submit(page, bars)
  await identityDialog.getByRole('status').filter({ hasText: '已完成 2/2' }).waitFor({ timeout: 30_000 })
  await identityDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await identityDialog.waitFor({ state: 'hidden' })
  const identitySources = (await request(page, 'GET', `/api/notebooks/${notebook.id}/workspace`)).sources
    .filter(item => bars.includes(item.title))
  assert.equal(identitySources.length, 2)
  assert.notEqual(identitySources[0].id, identitySources[1].id, 'different originals were merged')
  // Both carry the same extracted caption, so only the figure can tell them apart.
  const details = await Promise.all(identitySources.map(item => request(page, 'GET', `/api/sources/${item.id}`)))
  assert.equal(details[0].content, details[1].content)

  // The blue bar is drawn at PDF x=30..30+width, y=42..72 on a 320x140 page.
  // In image coordinates that is y=68..98, so y=83 sits inside the bar and
  // x=62 is inside both bars while x=190 is inside only the 224-point one.
  // Closing a PDF reader used to throw in an effect cleanup and blank the app.
  // Collect page errors so a regression fails the run instead of hanging it.
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  const sampleFigure = async source => {
    // The reader is a modal, so close whatever is open before opening the next one.
    const open = page.getByRole('button', { name: '关闭窗口' })
    if (await open.count()) await open.first().click()
    await page.locator('.source-open').filter({ hasText: source.title }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'PDF 页面' }).click()
    await dialog.locator('.reader-content canvas').waitFor({ timeout: 20_000 })
    // Wait until the page is actually painted, not merely present.
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.reader-content canvas')
      if (!canvas) return false
      const context = canvas.getContext('2d')
      const data = context.getImageData(Math.round(canvas.width / 2), Math.round(canvas.height / 2), 1, 1).data
      return data[3] === 255
    }, undefined, { timeout: 20_000 })
    const pixels = await page.evaluate(() => {
      const canvas = document.querySelector('.reader-content canvas')
      const context = canvas.getContext('2d')
      // Derive the scale from the real canvas so the fixture is checked at
      // whatever device pixel ratio and zoom the reader chose.
      const scale = canvas.width / 320
      const at = (x, y) => Array.from(context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data)
      return { scale, short: at(62, 83), long: at(190, 83) }
    })
    await dialog.getByRole('button', { name: '关闭窗口' }).click()
    return pixels
  }
  const isBlue = ([r, g, b]) => Math.abs(r - 46) < 14 && Math.abs(g - 107) < 14 && Math.abs(b - 158) < 14
  const isPaper = ([r, g, b]) => r > 240 && g > 240 && b > 240
  const shortBar = identitySources.find(item => item.title === bars[0])
  const longBar = identitySources.find(item => item.title === bars[1])
  const shortPixels = await sampleFigure(shortBar)
  const longPixels = await sampleFigure(longBar)
  assert.ok(isBlue(shortPixels.short), `A must show a blue bar at x=62: ${shortPixels.short}`)
  assert.ok(isPaper(shortPixels.long), `A's bar must end before x=190: ${shortPixels.long}`)
  assert.ok(isBlue(longPixels.short), `B must show a blue bar at x=62: ${longPixels.short}`)
  assert.ok(isBlue(longPixels.long), `B's bar must reach x=190: ${longPixels.long}`)
  // The reader must still be usable after closing it twice.
  assert.deepEqual(pageErrors, [], 'closing the PDF reader raised page errors')
  assert.equal(await page.locator('.app-shell').count(), 1, 'the app shell must survive closing a reader')
  console.log('PASS same-text PDFs open to their own originals; bars are 64 and 224 PDF points wide')

// T04-A. The highlight is a fraction of the drawn page, so it must land in the
// same relative place before and after zoom.
await (async () => {
  const fixture = 'rotated-two-words.pdf'
  await mkdir(selected, { recursive: true })
  await writeFile(path.join(selected, fixture), await readFile(path.join(root, 'agent-handoff/fixtures', fixture)))
  const importDialog = await submit(page, [fixture])
  // The dialog totals every receipt in the workspace, so wait on this one item.
  for (let attempts = 0; attempts < 200; attempts++) {
    const receipts = await request(page, 'GET', '/api/source-imports')
    const mine = receipts.find(item => item.label === fixture)
    if (mine && ['completed', 'failed'].includes(mine.status)) {
      assert.equal(mine.status, 'completed', mine.error)
      break
    }
    await delay(50)
  }
  // The dialog may already have closed itself once every item settled.
  const closeButton = importDialog.getByRole('button', { name: '关闭', exact: true })
  if (await closeButton.count()) await closeButton.click()
  await importDialog.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {})
  const source = (await request(page, 'GET', `/api/notebooks/${notebook.id}/workspace`)).sources
    .find(item => item.title === fixture)
  assert.ok(source, 'the rotated fixture was not imported')

  const stale = page.getByRole('button', { name: '关闭窗口' })
  if (await stale.count()) await stale.first().click()
  await page.locator('.source-open').filter({ hasText: fixture }).first().click()
  const reader = page.getByRole('dialog')
  await reader.getByRole('button', { name: 'PDF 页面' }).click()
  await reader.locator('.pdf-page-canvas').waitFor({ timeout: 20_000 })

  // Locate the SECOND occurrence through the real reader affordance.
  await reader.getByLabel('页内定位短语').fill('signal')
  await reader.getByLabel('第几次出现').fill('1')
  await reader.getByRole('button', { name: '定位', exact: true }).click()
  const box = reader.getByTestId('pdf-anchor')
  await box.waitFor({ timeout: 20_000 })

  const measure = async () => {
    const pageBox = await reader.locator('.pdf-page-canvas').boundingBox()
    const anchorBox = await box.boundingBox()
    return {
      pageWidth: pageBox.width,
      ratioX: (anchorBox.x - pageBox.x) / pageBox.width,
      ratioY: (anchorBox.y - pageBox.y) / pageBox.height,
      ratioW: anchorBox.width / pageBox.width,
    }
  }
  const before = await measure()
  // The page must really grow, otherwise the assertion proves nothing.
  await reader.getByRole('button', { name: '放大页面' }).click()
  await reader.getByRole('button', { name: '放大页面' }).click()
  await page.waitForFunction(() => !document.querySelector('.pdf-zoom-group .spin'), undefined, { timeout: 20_000 })
  const after = await measure()
  assert.ok(after.pageWidth > before.pageWidth, `zoom did not grow the page: ${before.pageWidth} -> ${after.pageWidth}`)
  // The box stays on the same spot of the page, not the same pixels.
  for (const key of ['ratioX', 'ratioY', 'ratioW']) {
    assert.ok(Math.abs(after[key] - before[key]) < 0.02, `${key} moved: ${before[key]} -> ${after[key]}`)
  }
  // A phrase that is not on the page reports an error rather than drawing a box.
  await reader.getByLabel('页内定位短语').fill('absent')
  await reader.getByRole('button', { name: '定位', exact: true }).click()
  await reader.getByTestId('anchor-error').waitFor({ timeout: 20_000 })
  assert.equal(await box.count(), 0, 'a failed lookup must not leave a box on the page')
  await reader.getByRole('button', { name: '关闭窗口', exact: true }).click()
  console.log(`PASS rotated page anchors occurrence 1 and the box stays put through zoom (${before.pageWidth}px -> ${after.pageWidth}px)`)

  // T11-D. An address that serves a PDF is staged by the core, and only this
  // process has an extractor. The renderer cannot even submit such an item — the
  // allowlist refuses a file item with "文件导入必须使用系统选择器" — so the row
  // below is written straight into the store, in exactly the state a successful
  // fetch leaves behind. The item may move only because the renderer looks.
  {
    const staging = path.join(dataDir, 'import-staging')
    await mkdir(staging, { recursive: true })
    const key = `${randomUUID()}.pdf`
    // Unique bytes and a unique caption: byte-identical content deliberately
    // reuses the earlier source, which would hide the address this one carries.
    const { pdfFromObjects } = await import('./pdf-fixture.mjs')
    const marker = `Staged from an address ${randomUUID().slice(0, 8)}`
    const stream = `BT /F1 12 Tf 72 720 Td (${marker}) Tj ET`
    const bytes = pdfFromObjects([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    ])
    await writeFile(path.join(staging, key), bytes)
    const address = 'http://127.0.0.1:1/paper.pdf'
    const jobId = randomUUID()
    const stamp = new Date().toISOString()
    const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
    try {
      db.prepare('INSERT INTO jobs(id,kind,status,phase,created_at,updated_at,recipe,retry_of) VALUES(?,?,?,?,?,?,?,NULL)').run(
        jobId, 'source_import', 'queued', 'extract', stamp, stamp,
        JSON.stringify({ notebooks: [notebook.id], template_ids: [], provider_ids: [], embedding_provider_id: null }))
      db.prepare('INSERT INTO source_imports(job_id,batch_id,position,label,input,asset_name) VALUES(?,?,0,?,?,?)').run(
        jobId, randomUUID(), '链接 PDF',
        JSON.stringify({ kind: 'web', url: address, title: '链接 PDF', staged: key }), key)
    } finally { db.close() }

    await page.getByLabel('导入记录').click()
    const history = page.getByRole('dialog', { name: '导入记录' })
    await history.waitFor()
    await history.getByText('链接 PDF').first().waitFor({ timeout: 20_000 })
    let settled = { status: 'queued' }
    for (let tries = 0; tries < 120; tries++) {
      settled = await request(page, 'GET', `/api/jobs/${jobId}`)
      if (!['queued', 'running'].includes(settled.status)) break
      await delay(250)
    }
    assert.equal(settled.status, 'completed', settled.error)
    const detail = await request(page, 'GET', `/api/sources/${settled.source_id}`)
    // The pages came from this process's extractor reading the staged bytes, and
    // the address the bytes came from travels with the source.
    assert.equal(detail.source.kind, 'pdf')
    assert.equal(detail.source.title, '链接 PDF')
    assert.equal(detail.source.url, address)
    assert.match(detail.content, new RegExp(marker))
    // This item's staged copy is consumed by the publish; earlier items in this
    // suite keep theirs on purpose so a failed import can be retried.
    assert.ok(!(await readdir(staging)).includes(key), 'the staged copy was not consumed')
    await history.getByRole('button', { name: '关闭', exact: true }).click().catch(() => {})
    console.log('PASS a staged PDF from an address is extracted on the desktop signal and published by byte identity')
  }
})()
  console.log(`PASS ${cases.length} document extensions, ${failures.length} failed items, restart, backup/restore, and original lifecycle`)
} finally {
  try { if (app) await close() } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
