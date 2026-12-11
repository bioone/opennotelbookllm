// R2-T25. The sidebar import button must keep one stable accessible name at
// every supported width (the sidebar collapses at <=1190px and hides the text
// label), and Tab+Enter must reach it and open the original native picker in
// both an empty and a populated workspace. The OS dialog itself is stubbed in
// the main process (headless CI cannot answer it); the renderer path — keyboard
// focus, the button handler, the preload bridge and the IPC call — is real.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const widths = [1000, 1190, 1191, 1280]
const area = await mkdtemp(path.join(tmpdir(), 'on-sidebar-a11y-'))
const dataDir = path.join(area, 'workspace')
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
  return page
}

async function stop() { await app.close(); app = undefined }

// The real dialog is replaced with a counting cancel in the main process. The
// renderer still performs the keyboard focus, the click handler and the IPC.
async function stubImportDialog() {
  await app.evaluate(({ dialog }) => {
    globalThis.__importDialogs = 0
    dialog.showOpenDialog = async () => { globalThis.__importDialogs += 1; return { canceled: true, filePaths: [] } }
  })
}

async function dialogCalls() { return app.evaluate(() => globalThis.__importDialogs || 0) }

async function waitForDialogCalls(expected) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const calls = await dialogCalls()
    if (calls >= expected) return calls
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return dialogCalls()
}

async function checkWidths(page) {
  const sidebar = page.getByRole('complementary').first()
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 })
    // The breakpoint itself is the readiness condition: wait until the layout
    // for this width is applied instead of sleeping.
    await page.waitForFunction(
      collapsed => window.matchMedia('(max-width: 1190px)').matches === collapsed,
      width <= 1190,
    )
    const named = sidebar.getByRole('button', { name: '导入笔记本', exact: true })
    assert.equal(await named.count(), 1, `width ${width}: exactly one button must be named 导入笔记本 (sidebar collapsed: ${width <= 1190})`)
    assert.equal(await named.isVisible(), true, `width ${width}: the named import button must be visible`)
  }
  await page.setViewportSize({ width: 1280, height: 900 })
}

// Tab from the document start until the import button owns focus; bounded, and
// the condition is real focus, not a fixed number of presses.
async function tabToImport(page) {
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
  const importer = page.locator('.sidebar-bottom .sidebar-action').nth(1)
  for (let attempt = 0; attempt < 60; attempt++) {
    await page.keyboard.press('Tab')
    if (await importer.evaluate(element => element === document.activeElement)) return true
  }
  return false
}

try {
  // Empty workspace.
  const page = await launch()
  await page.locator('.sidebar').waitFor()
  await checkWidths(page)
  assert.equal(await page.getByRole('button', { name: '导入已有笔记本', exact: true }).isVisible(), true, 'the welcome import entry stays reachable')
  await stubImportDialog()
  assert.equal(await tabToImport(page), true, 'Tab must reach the sidebar import button')
  await page.keyboard.press('Enter')
  assert.equal(await waitForDialogCalls(1), 1, 'Enter on the focused import button must open the original native picker')
  await page.locator('.welcome-state').waitFor()
  assert.equal(await page.locator('.notebook-nav-item').count(), 0, 'cancelling the picker must not change the empty workspace')
  await stop()

  // Populated workspace: one notebook seeded before the second launch.
  const seed = await startCore(dataDir)
  try {
    await seed.core.request('POST', '/api/notebooks', { name: '窄窗验收笔记本' })
  } finally { await seed.cleanup() }

  const second = await launch()
  await second.locator('.sidebar').waitFor()
  await second.getByTitle('窄窗验收笔记本', { exact: true }).waitFor()
  await checkWidths(second)
  await stubImportDialog()
  assert.equal(await tabToImport(second), true, 'Tab must reach the import button with a populated workspace')
  await second.keyboard.press('Enter')
  assert.equal(await waitForDialogCalls(1), 1, 'Enter must open the picker in the populated workspace too')
  assert.equal(await second.locator('.notebook-nav-item').count(), 1, 'cancelling must leave the workspace unchanged')
  assert.equal(await second.getByTitle('窄窗验收笔记本', { exact: true }).count(), 1)
} finally {
  if (app) await app.close()
  await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
console.log('PASS sidebar accessibility: 导入笔记本 keeps its name at 1000/1190/1191/1280 and Tab+Enter opens the native picker in empty and populated workspaces')
