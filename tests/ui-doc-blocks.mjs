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

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const dataDir = await mkdtemp(path.join(tmpdir(), 'on-doc-blocks-ui-'))
const selected = path.join(dataDir, 'selected')
const fixture = 'two-column.pdf'
const title = '块结构与读序'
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
  const seed = await startCore(dataDir)
  try {
    await seed.core.request('POST', '/api/notebooks', { name: title })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }
  const page = await launch()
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
  await close()
  console.log(`PASS two column blocks read ${TWO_COLUMN_BLOCKS.length} blocks in reading order; the left/right highlights sit at ${left.ratioX.toFixed(3)}/${right.ratioX.toFixed(3)} and hold through zoom (${right.pageWidth}px -> ${zoomed.pageWidth}px)`)
} finally {
  try { if (app) await close() } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
