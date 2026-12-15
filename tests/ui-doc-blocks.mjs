// T04 (first slice), UI side: the reader shows the block structure of a native
// PDF in reading order, highlights one block on the page, and the highlight
// stays on the same relative spot through zoom.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { _electron as electron } from 'playwright'
import { root, binary, startCore, electronEnv } from './fixtures.mjs'
import { twoColumnPdf, TWO_COLUMN_BLOCKS } from './doc-block-fixture.mjs'
import { pdfFromObjects } from './pdf-fixture.mjs'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const dataDir = await mkdtemp(path.join(tmpdir(), 'on-doc-blocks-ui-'))
const selected = path.join(dataDir, 'selected')
const fixture = 'two-column.pdf'
const captionFixture = 'figure-caption.pdf'
const title = '块结构与读序'
let app
let failure

// R3 phase-3 figures: one isolated caption line, so the reader has a real
// figure region to point at. "Figure 2" keeps the fixture font-safe.
function captionPdf() {
  const lines = [
    [12, 72, 700, 'Body line before the figure.'],
    [12, 72, 520, 'Figure 2: group of two panels'],
    [12, 72, 480, 'Body line after the figure.'],
  ]
  const stream = lines
    .map(([size, x, y, text]) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`)
    .join('\n')
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
}

// R3-T30/R3-I15: a page that paints a solid rectangle whose exact RGB the
// gate knows. The rectangle is PDF (72,612)-(272,712) of a 612x792 page; with
// /Rotate 90 the same rectangle must appear at the rotated viewport place and
// the unrotated place must stay white.
const PIXEL_RED = [255, 0, 0]
const PIXEL_BLUE = [0, 0, 255]
const RECT_NORMAL = { x: 72 / 612, y: (792 - 712) / 792, w: 200 / 612, h: 100 / 792 }
const RECT_ROTATED = { x: 612 / 792, y: 72 / 612, w: 100 / 792, h: 200 / 612 }

function solidPdf({ rotate = 0, fill = '1 0 0' } = {}) {
  // The extractor needs real text, so the page carries one label line away
  // from the rectangle; the rectangle itself is the pixel identity.
  const stream = `BT /F1 10 Tf 72 72 Td (PIXEL IDENTITY FIXTURE) Tj ET\nq ${fill} rg 72 612 200 100 re f Q`
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${rotate ? ` /Rotate ${rotate}` : ''} /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
}

const output = path.join(root, 'test-output')
await mkdir(output, { recursive: true })
const report = { environment: null, cases: {} }

// The environment is read from the running process, never hardcoded: platform,
// architecture, the real Electron version, and whether this window is visible
// or hidden/headless.
async function environment(page) {
  const window = await app.browserWindow(page)
  return {
    platform: process.platform,
    architecture: process.arch,
    electron: await window.evaluate(win => process.versions.electron),
    window_visible: await window.evaluate(win => win.isVisible()),
    document_hidden: await page.evaluate(() => document.hidden),
    headless: process.platform === 'linux' && !process.env.DISPLAY,
    display: process.env.DISPLAY ?? null,
  }
}

// Reads real canvas pixels at normalized viewport points. The backing store may
// be scaled by devicePixelRatio, but normalized page coordinates map
// identically, so a fixture rectangle is checked where the page says it is.
async function readPixels(page, points) {
  return page.evaluate(sample => {
    const canvas = document.querySelector('.pdf-page-canvas')
    const context = canvas.getContext('2d')
    return sample.map(([nx, ny]) => {
      const x = Math.min(canvas.width - 1, Math.max(0, Math.round(nx * canvas.width - 0.5)))
      const y = Math.min(canvas.height - 1, Math.max(0, Math.round(ny * canvas.height - 0.5)))
      return { at: [nx, ny], pixel: Array.from(context.getImageData(x, y, 1, 1).data) }
    })
  }, points)
}

function expectColor(entry, rgb, label) {
  assert.equal(entry.pixel[3], 255, `${label}: sampled pixel must be opaque: ${JSON.stringify(entry)}`)
  const close = entry.pixel.slice(0, 3).every((value, index) => Math.abs(value - rgb[index]) <= 2)
  assert.equal(close, true, `${label}: expected rgb(${rgb.join(',')}) at ${entry.at.join('/')}, got ${JSON.stringify(entry.pixel)}`)
}

const innerPoints = rect => {
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2
  return [[cx, cy], [cx - 0.05, cy], [cx + 0.05, cy], [cx, cy - 0.03], [cx, cy + 0.03]]
}

const OUTSIDE_POINTS = [[0.5, 0.75], [0.05, 0.05]]

async function readColorRun(page, ny, rgb) {
  return page.evaluate(([y, expected]) => {
    const canvas = document.querySelector('.pdf-page-canvas')
    const context = canvas.getContext('2d')
    const row = context.getImageData(0, Math.round(y * canvas.height), canvas.width, 1).data
    let first = -1, last = -1
    for (let x = 0; x < canvas.width; x++) {
      const offset = x * 4
      const close = Math.abs(row[offset] - expected[0]) <= 2 && Math.abs(row[offset + 1] - expected[1]) <= 2 && Math.abs(row[offset + 2] - expected[2]) <= 2
      if (close) { if (first < 0) first = x; last = x }
    }
    const run = last < 0 ? 0 : last - first + 1
    return { canvas_width: canvas.width, canvas_height: canvas.height, run, fraction: run / canvas.width }
  }, [ny, rgb])
}

async function countColor(page, rgb) {
  return page.evaluate(expected => {
    const canvas = document.querySelector('.pdf-page-canvas')
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    let count = 0
    for (let offset = 0; offset < data.length; offset += 4) {
      if (Math.abs(data[offset] - expected[0]) <= 2 && Math.abs(data[offset + 1] - expected[1]) <= 2 && Math.abs(data[offset + 2] - expected[2]) <= 2) count += 1
    }
    return count
  }, rgb)
}

// Waits for the real render-complete marker (the canvas data attribute is set
// only after the pdf.js render promise resolves), not just for a canvas node.
async function openPdf(page, sourceTitle) {
  await page.locator('.source-open').filter({ hasText: sourceTitle }).first().click()
  const reader = page.getByRole('dialog')
  await reader.getByRole('button', { name: 'PDF 页面' }).click()
  await reader.locator('.pdf-page-canvas[data-rendered-page="1"]').waitFor({ timeout: 20_000 })
  return reader
}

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
  if (!closing) return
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
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
  }, files.map(file => path.join(selected, file)))
  await page.getByRole('button', { name: '添加资料', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加研究资料' })
  await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
  await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
  return dialog
}

try {
  await mkdir(selected)
  await writeFile(path.join(selected, fixture), twoColumnPdf())
  await writeFile(path.join(selected, captionFixture), captionPdf())
  const seed = await startCore(dataDir)
  try {
    await seed.core.request('POST', '/api/notebooks', { name: title })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }
  const page = await launch()
  report.environment = await environment(page)
  report.headless_variant = report.environment.headless
    ? { status: 'passed', mode: 'offscreen' }
    : { status: 'not_run', reason: 'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome' }
  const importDialog = await submit(page, [fixture])
  // Wait on the receipt, so a failure reports the core's reason instead of a
  // bare timeout.
  let receipt
  for (let attempts = 0; attempts < 300; attempts++) {
    receipt = (await request(page, 'GET', '/api/source-imports')).find(item => item.label === fixture)
    if (receipt && ['completed', 'failed', 'cancelled'].includes(receipt.status)) break
    await delay(100)
  }
  if (receipt?.status !== 'completed') {
    // The wizard closes itself after a single successful import
    // (SourceImports singleSuccess), so read the diagnostic best-effort
    // instead of racing that auto-close on every run.
    const detail = await importDialog.innerText().catch(() => '(dialog already closed)')
    assert.fail(`${receipt?.error}\n${detail}`)
  }
  const closeImport = importDialog.getByRole('button', { name: '关闭', exact: true })
  if (await closeImport.count()) await closeImport.click()
  const workspace = await request(page, 'GET', '/api/notebooks/' + (await request(page, 'GET', '/api/notebooks'))[0].id + '/workspace')
  const source = workspace.sources.find(item => item.title === fixture)
  assert.ok(source, 'the two column fixture was not imported')

  // The stored structure is what the reader is about to show.
  const stored = await request(page, 'GET', `/api/sources/${source.id}`)
  assert.deepEqual(stored.blocks.map(block => block.text), TWO_COLUMN_BLOCKS)

  await page.locator('.source-open').filter({ hasText: fixture }).first().click()
  const reader = page.getByRole('dialog')
  await reader.getByRole('button', { name: 'PDF 页面' }).click()
  await reader.locator('.pdf-page-canvas').waitFor({ timeout: 20_000 })
  await reader.getByRole('button', { name: '块结构' }).click()
  const panel = reader.getByTestId('pdf-blocks-panel')
  await panel.waitFor({ timeout: 20_000 })

  // R2-T26: the panel opens immediately and fills the list asynchronously.
  // Wait for the loading state to end and the four entries to be complete
  // instead of reading a legal intermediate state.
  await panel.getByText('正在读取块结构…').waitFor({ state: 'hidden', timeout: 20_000 })
  const items = panel.getByTestId('pdf-block-item')
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await items.count() === 4) break
    await delay(25)
  }
  assert.equal(await items.count(), 4, 'one entry per block on the page')
  const listed = await items.allInnerTexts()
  for (const [index, text] of TWO_COLUMN_BLOCKS.entries()) {
    assert.ok(listed[index].includes(text.slice(0, 30)), `reading order entry ${index}: ${listed[index]}`)
  }
  const [titleBlock, leftBlock, rightBlock, summaryBlock] = stored.blocks
  // The summary shares the left margin and reaches past the right column, so it
  // is a full-width block rather than a column of its own.
  assert.equal(summaryBlock.x, leftBlock.x)
  assert.ok(summaryBlock.x + summaryBlock.width > rightBlock.x)
  assert.ok(titleBlock.y < leftBlock.y && summaryBlock.y > rightBlock.y)

  const measure = async blockId => {
    const canvas = await reader.locator('.pdf-page-canvas').boundingBox()
    const box = await reader.locator(`[data-testid="pdf-block"][data-block-id="${blockId}"]`).boundingBox()
    return {
      pageWidth: canvas.width,
      ratioX: (box.x - canvas.x) / canvas.width,
      ratioY: (box.y - canvas.y) / canvas.height,
      ratioW: box.width / canvas.width,
    }
  }

  // Highlighting a block puts the box on that block's own place on the page.
  await items.nth(1).click()
  const active = reader.locator('[data-testid="pdf-block"][data-selected="true"]')
  await active.waitFor({ timeout: 20_000 })
  assert.equal(await active.getAttribute('data-block-id'), leftBlock.id)
  const locator = await items.nth(1).getByTestId('pdf-block-location').innerText()
  assert.ok(locator.includes(leftBlock.version_id.slice(0, 8)), 'the panel shows the selected parse')
  const [start, end] = leftBlock.text_ranges[0]
  assert.ok(locator.includes(`${start + 1}–${end}`), 'the first displayed range uses one-based character positions')
  const left = await measure(leftBlock.id)
  // The box has to be a fraction of the drawn page, on both axes: a tall page
  // used to be stretched by the scrolling stage, which compressed every
  // percentage position vertically.
  assert.ok(Math.abs(left.ratioX - leftBlock.x) < 0.02, `left column ratio: ${left.ratioX} vs ${leftBlock.x}`)
  assert.ok(Math.abs(left.ratioY - leftBlock.y) < 0.02, `left column vertical ratio: ${left.ratioY} vs ${leftBlock.y}`)
  assert.ok(Math.abs(left.ratioW - leftBlock.width) < 0.02, `left column width: ${left.ratioW} vs ${leftBlock.width}`)

  await items.nth(2).click()
  const right = await measure(rightBlock.id)
  assert.equal(await reader.locator('[data-testid="pdf-block"][data-block-id="' + rightBlock.id + '"]').getAttribute('data-selected'), 'true')
  // The two columns land on opposite sides of the page, which a single
  // full-width box could not do.
  assert.ok(left.ratioX < 0.5 && right.ratioX > 0.5, `columns: ${left.ratioX} and ${right.ratioX}`)

  // Zoom must grow the page without moving the highlight off its block.
  await reader.getByRole('button', { name: '放大页面' }).click()
  await reader.getByRole('button', { name: '放大页面' }).click()
  await page.waitForFunction(() => !document.querySelector('.pdf-zoom-group .spin'), undefined, { timeout: 20_000 })
  const zoomed = await measure(rightBlock.id)
  assert.ok(zoomed.pageWidth > right.pageWidth, `zoom did not grow the page: ${right.pageWidth} -> ${zoomed.pageWidth}`)
  for (const key of ['ratioX', 'ratioY', 'ratioW']) {
    assert.ok(Math.abs(zoomed[key] - right[key]) < 0.02, `${key} moved: ${right[key]} -> ${zoomed[key]}`)
  }
  // Turning the panel off must not leave a box behind.
  await reader.getByRole('button', { name: '块结构' }).click()
  await panel.waitFor({ state: 'hidden' })
  assert.equal(await reader.getByTestId('pdf-block').count(), 0, 'a closed panel must not leave blocks on the page')

  await reader.getByRole('button', { name: '关闭窗口', exact: true }).click()

  // R3-FIG-5 (UI): a figure caption is a region with a label. Selecting it in
  // the block panel draws its verified normalized box and names the figure, so
  // a reader can point at "Figure 2" instead of only naming a page.
  const captionDialog = await submit(page, [captionFixture])
  let captionReceipt
  for (let attempts = 0; attempts < 300; attempts++) {
    captionReceipt = (await request(page, 'GET', '/api/source-imports')).find(item => item.label === captionFixture)
    if (captionReceipt && ['completed', 'failed', 'cancelled'].includes(captionReceipt.status)) break
    await delay(100)
  }
  if (captionReceipt?.status !== 'completed') {
    assert.fail(`${captionReceipt?.error}\n${await captionDialog.innerText().catch(() => '(dialog already closed)')}`)
  }
  const closeCaptionImport = captionDialog.getByRole('button', { name: '关闭', exact: true })
  if (await closeCaptionImport.count()) await closeCaptionImport.click()
  const captionWorkspace = await request(page, 'GET', '/api/notebooks/' + (await request(page, 'GET', '/api/notebooks'))[0].id + '/workspace')
  const captionSource = captionWorkspace.sources.find(item => item.title === captionFixture)
  assert.ok(captionSource, 'the caption fixture was not imported')
  const captionStored = await request(page, 'GET', `/api/sources/${captionSource.id}`)
  const captionBlock = captionStored.blocks.find(block => block.kind === 'caption')
  assert.ok(captionBlock, `no caption block: ${JSON.stringify(captionStored.blocks.map(block => [block.kind, block.text]))}`)
  await page.locator('.source-open').filter({ hasText: captionFixture }).first().click()
  const captionReader = page.getByRole('dialog')
  await captionReader.getByRole('button', { name: 'PDF 页面' }).click()
  await captionReader.locator('.pdf-page-canvas').waitFor({ timeout: 20_000 })
  await captionReader.getByRole('button', { name: '块结构' }).click()
  const captionPanel = captionReader.getByTestId('pdf-blocks-panel')
  await captionPanel.waitFor({ timeout: 20_000 })
  await captionPanel.getByText('正在读取块结构…').waitFor({ state: 'hidden', timeout: 20_000 })
  const captionItems = captionPanel.getByTestId('pdf-block-item')
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await captionItems.count() === 3) break
    await delay(25)
  }
  assert.equal(await captionItems.count(), 3, 'one entry per block on the caption page')
  await captionItems.nth(1).click()
  const activeCaption = captionReader.locator('[data-testid="pdf-block"][data-block-kind="caption"][data-selected="true"]')
  await activeCaption.waitFor({ timeout: 20_000 })
  const label = captionReader.getByTestId('pdf-caption-label')
  await label.waitFor({ timeout: 20_000 })
  assert.ok((await label.innerText()).includes('Figure 2'), 'the caption label must name the figure')
  const canvasBox = await captionReader.locator('.pdf-page-canvas').boundingBox()
  const regionBox = await activeCaption.boundingBox()
  assert.ok(Math.abs((regionBox.x - canvasBox.x) / canvasBox.width - captionBlock.x) < 0.02,
    `caption region x: ${(regionBox.x - canvasBox.x) / canvasBox.width} vs ${captionBlock.x}`)
  assert.ok(Math.abs((regionBox.y - canvasBox.y) / canvasBox.height - captionBlock.y) < 0.02,
    `caption region y: ${(regionBox.y - canvasBox.y) / canvasBox.height} vs ${captionBlock.y}`)
  await captionReader.getByRole('button', { name: '关闭窗口', exact: true }).click()

  // R3-T30/R3-I15: wait for the real render-complete marker, then verify the
  // actual canvas pixels against the expected original identity. A known
  // fixture paints a solid rectangle; the gate reads the exact RGB where the
  // original says it is, on a normal page, a rotated page, a zoomed page and a
  // different original file. A white/alpha-only canvas cannot pass any of them.
  await writeFile(path.join(selected, 'pixel-red.pdf'), solidPdf())
  await writeFile(path.join(selected, 'pixel-rotated.pdf'), solidPdf({ rotate: 90 }))
  await writeFile(path.join(selected, 'pixel-blue.pdf'), solidPdf({ fill: '0 0 1' }))
  const pixelDialog = await submit(page, ['pixel-red.pdf', 'pixel-rotated.pdf', 'pixel-blue.pdf'])
  const pixelLabels = ['pixel-red.pdf', 'pixel-rotated.pdf', 'pixel-blue.pdf']
  const pixelReceipts = {}
  for (let attempts = 0; attempts < 600; attempts++) {
    const items = await request(page, 'GET', '/api/source-imports')
    for (const label of pixelLabels) {
      const item = items.find(entry => entry.label === label)
      if (item && ['completed', 'failed', 'cancelled'].includes(item.status)) pixelReceipts[label] = item
    }
    if (pixelLabels.every(label => pixelReceipts[label])) break
    await delay(100)
  }
  const failedPixelImport = pixelLabels.map(label => pixelReceipts[label]).find(item => !item || item.status !== 'completed')
  if (failedPixelImport) {
    assert.fail(`${failedPixelImport?.error ?? 'import did not complete'}\n${await pixelDialog.innerText().catch(() => '(dialog already closed)')}`)
  }
  // A batch of three does not auto-close (only a single success does), so the
  // settled footer offers 关闭 only after every file finished.
  const closePixelDialog = pixelDialog.getByRole('button', { name: '关闭', exact: true })
  await closePixelDialog.waitFor({ timeout: 30_000 })
  await closePixelDialog.click()
  await pixelDialog.waitFor({ state: 'hidden', timeout: 15_000 })

  // Normal page: pure red inside the fixture rectangle, pure white outside it.
  let pixelReader = await openPdf(page, 'pixel-red.pdf')
  for (const entry of await readPixels(page, innerPoints(RECT_NORMAL))) expectColor(entry, PIXEL_RED, 'normal page rectangle')
  for (const entry of await readPixels(page, OUTSIDE_POINTS)) expectColor(entry, [255, 255, 255], 'normal page background')
  const normalRun = await readColorRun(page, RECT_NORMAL.y + RECT_NORMAL.h / 2, PIXEL_RED)
  assert.ok(normalRun.fraction > 0.30 && normalRun.fraction < 0.36, `normal page red run fraction: ${normalRun.fraction}`)
  report.cases.normal_page = { status: 'passed', expected_rgb: PIXEL_RED, red_run_fraction: normalRun.fraction, canvas: [normalRun.canvas_width, normalRun.canvas_height] }

  // Zoomed page: the same normalized place keeps the same red identity and the
  // drawn rectangle grows with the canvas instead of being a stale bitmap.
  const beforeZoom = normalRun
  const beforeWidth = beforeZoom.canvas_width
  await pixelReader.getByRole('button', { name: '放大页面' }).click()
  await pixelReader.getByRole('button', { name: '放大页面' }).click()
  await page.waitForFunction(width => {
    const canvas = document.querySelector('.pdf-page-canvas')
    return canvas && canvas.width !== width && canvas.dataset.renderedPage === '1'
  }, beforeWidth, { timeout: 20_000 })
  for (const entry of await readPixels(page, innerPoints(RECT_NORMAL))) expectColor(entry, PIXEL_RED, 'zoomed page rectangle')
  const zoomedRun = await readColorRun(page, RECT_NORMAL.y + RECT_NORMAL.h / 2, PIXEL_RED)
  assert.ok(zoomedRun.canvas_width > beforeZoom.canvas_width * 1.2, `zoom must grow the canvas: ${beforeZoom.canvas_width} -> ${zoomedRun.canvas_width}`)
  assert.ok(zoomedRun.run > beforeZoom.run * 1.2, `zoom must grow the drawn rectangle: ${beforeZoom.run} -> ${zoomedRun.run}`)
  assert.ok(Math.abs(zoomedRun.fraction - beforeZoom.fraction) < 0.03, `rectangle must keep its normalized place through zoom: ${beforeZoom.fraction} -> ${zoomedRun.fraction}`)
  report.cases.zoomed_page = { status: 'passed', red_run_before: beforeZoom.run, red_run_after: zoomedRun.run, canvas_before: beforeZoom.canvas_width, canvas_after: zoomedRun.canvas_width, fraction_before: beforeZoom.fraction, fraction_after: zoomedRun.fraction }
  await pixelReader.getByRole('button', { name: '关闭窗口', exact: true }).click()

  // Rotated page: /Rotate 90 moves the same rectangle to the rotated place and
  // the unrotated place must be white, so a viewer ignoring rotation fails.
  pixelReader = await openPdf(page, 'pixel-rotated.pdf')
  for (const entry of await readPixels(page, innerPoints(RECT_ROTATED))) expectColor(entry, PIXEL_RED, 'rotated page rectangle')
  for (const entry of await readPixels(page, [[RECT_NORMAL.x + RECT_NORMAL.w / 2, RECT_NORMAL.y + RECT_NORMAL.h / 2], ...OUTSIDE_POINTS])) expectColor(entry, [255, 255, 255], 'rotated page must not paint the unrotated place')
  report.cases.rotated_page = { status: 'passed', rotated_rgb: PIXEL_RED, unrotated_rgb: [255, 255, 255] }
  await pixelReader.getByRole('button', { name: '关闭窗口', exact: true }).click()

  // Different original: the second file is blue at the same normalized place
  // and contains no red pixels, so leftover pixels from the previous source
  // cannot be mistaken for the right file.
  pixelReader = await openPdf(page, 'pixel-blue.pdf')
  for (const entry of await readPixels(page, innerPoints(RECT_NORMAL))) expectColor(entry, PIXEL_BLUE, 'blue original rectangle')
  const redPixels = await countColor(page, PIXEL_RED)
  assert.equal(redPixels, 0, `the blue original must not reuse the red page's pixels: ${redPixels} red pixels`)
  report.cases.different_original = { status: 'passed', center_rgb: PIXEL_BLUE, red_pixels_on_blue_page: redPixels }
  await pixelReader.getByRole('button', { name: '关闭窗口', exact: true }).click()

  await close()
  console.log(`PASS two column blocks read ${TWO_COLUMN_BLOCKS.length} blocks in reading order; the left/right highlights sit at ${left.ratioX.toFixed(3)}/${right.ratioX.toFixed(3)} and hold through zoom (${right.pageWidth}px -> ${zoomed.pageWidth}px); an isolated figure caption renders its region at ${captionBlock.x.toFixed(3)}/${captionBlock.y.toFixed(3)} with a label; PDF pixels match the original identity (normal/rotated/zoom/different file, red run ${normalRun.run}px -> ${zoomedRun.run}px)`)
} catch (error) { failure = error } finally {
  report.status = failure ? 'failed' : 'passed'
  try { await writeFile(path.join(output, 'ui-doc-blocks.json'), JSON.stringify(report, null, 2) + '\n') } catch {}
  try { if (app) await close() } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
if (failure) throw failure
