// R2-T25 / R3-T30-T31. The sidebar must stay operable with a keyboard at every
// supported width: the collapse breakpoint hides text labels, so an icon-only
// control without an aria-label loses its accessible name (and two controls
// with the same name are ambiguous for screen readers and locators alike).
// This scenario checks the real Chromium accessibility tree at 1000/1190/1191/
// 1280 CSS px in an empty and a populated workspace:
//   - every actionable control has a non-empty accessible name,
//   - no two actionable controls share the same role+name,
//   - every named control is findable exactly once by its accessible name,
//   - Tab reaches the first sidebar control and Enter opens its dialog,
//   - Escape closes the dialog and returns focus to the invoking control,
//   - Tab+Enter on the import button still opens the original native picker.
// The OS dialog itself is stubbed in the main process (headless CI cannot
// answer it); the renderer path — keyboard focus, the button handler, the
// preload bridge and the IPC call — is real.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const widths = [1000, 1190, 1191, 1280]
const area = await mkdtemp(path.join(tmpdir(), 'on-sidebar-a11y-'))
const dataDir = path.join(area, 'workspace')
const output = path.join(root, 'test-output')
await mkdir(output, { recursive: true })
let app

const actionableRoles = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'spinbutton',
])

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

// The environment record is read from the running process, never hardcoded:
// platform, architecture, the real Electron version, and whether this window
// is actually visible or hidden/headless.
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

// The real Chromium accessibility tree: names include aria-label,
// aria-labelledby and rendered text exactly as assistive technology sees them.
async function accessibleControls(client) {
  const { nodes } = await client.send('Accessibility.getFullAXTree')
  return nodes
    .filter(node => !node.ignored && actionableRoles.has(node.role?.value) && node.backendDOMNodeId
      && typeof node.name?.value === 'string')
    .map(node => ({ role: node.role.value, name: node.name.value }))
}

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

async function checkWidths(page, client, scope) {
  const sidebar = page.getByRole('complementary').first()
  const checks = []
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

    // Every actionable control must carry a non-empty, unambiguous name.
    const controls = await accessibleControls(client)
    const unnamed = controls.filter(control => !control.name.trim())
    assert.deepEqual(unnamed, [], `width ${width}: every actionable control must have an accessible name: ${JSON.stringify(unnamed)}`)
    const seen = new Map()
    for (const control of controls) {
      const key = `${control.role}\u0000${control.name}`
      if (!seen.has(key)) seen.set(key, 0)
      seen.set(key, seen.get(key) + 1)
    }
    const duplicates = [...seen].filter(([, count]) => count > 1).map(([key, count]) => `${key} x${count}`)
    assert.deepEqual(duplicates, [], `width ${width}: accessible names must be unique per role: ${JSON.stringify(duplicates)}`)

    // A name is only useful if it resolves back to exactly one visible control.
    for (const key of seen.keys()) {
      const [role, name] = key.split('\u0000')
      const count = await page.getByRole(role, { name, exact: true }).filter({ visible: true }).count()
      assert.equal(count, 1, `width ${width}: ${role} "${name}" must be findable exactly once, found ${count}`)
    }

    // Tab + Enter triggers the first sidebar control; Escape closes its dialog
    // and returns focus to the control that opened it.
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
    let reached = false
    for (let attempt = 0; attempt < 80 && !reached; attempt++) {
      await page.keyboard.press('Tab')
      reached = await page.locator('.new-notebook').evaluate(element => element === document.activeElement)
    }
    assert.equal(reached, true, `width ${width}: Tab must reach 新建笔记本`)
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog')
    await dialog.waitFor({ timeout: 15_000 })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 })
    assert.equal(await page.getByRole('dialog').count(), 0, `width ${width}: Escape must close the dialog`)
    const focused = await page.evaluate(() => document.activeElement?.closest('.new-notebook') !== null)
    assert.equal(focused, true, `width ${width}: focus must return to 新建笔记本 after the dialog closes`)
    checks.push({ width, named_controls: seen.size, focus_return: true })
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  console.log(`PASS ${scope} accessible names at ${checks.map(check => check.width).join('/')} (${checks[0].named_controls}+ controls per width)`)
  return checks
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

const report = { empty: null, populated: null, environments: [], import_picker: null }
let failure
try {
  // Empty workspace.
  const page = await launch()
  const client = await page.context().newCDPSession(page)
  await client.send('Accessibility.enable')
  await page.locator('.sidebar').waitFor()
  report.environments.push(await environment(page))
  report.headless_variant = report.environments.at(-1).headless
    ? { status: 'passed', mode: 'offscreen' }
    : { status: 'not_run', reason: 'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome' }
  report.empty = await checkWidths(page, client, 'empty workspace')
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
  const secondClient = await second.context().newCDPSession(second)
  await secondClient.send('Accessibility.enable')
  await second.locator('.sidebar').waitFor()
  await second.getByTitle('窄窗验收笔记本', { exact: true }).waitFor()
  report.environments.push(await environment(second))
  report.populated = await checkWidths(second, secondClient, 'populated workspace')
  await stubImportDialog()
  assert.equal(await tabToImport(second), true, 'Tab must reach the import button with a populated workspace')
  await second.keyboard.press('Enter')
  assert.equal(await waitForDialogCalls(1), 1, 'Enter must open the picker in the populated workspace too')
  assert.equal(await second.locator('.notebook-nav-item').count(), 1, 'cancelling must leave the workspace unchanged')
  assert.equal(await second.getByTitle('窄窗验收笔记本', { exact: true }).count(), 1)
  report.import_picker = { empty: 1, populated: 1, native_picker_stub: 'dialog.showOpenDialog replaced in the main process' }
} catch (error) {
  failure = error
} finally {
  report.status = failure ? 'failed' : 'passed'
  await writeFile(path.join(output, 'ui-sidebar-accessibility.json'), JSON.stringify(report, null, 2) + '\n')
  if (app) await app.close()
  await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
if (failure) throw failure
console.log('PASS sidebar accessibility: 导入笔记本 keeps its name at 1000/1190/1191/1280 and Tab+Enter opens the native picker in empty and populated workspaces')
