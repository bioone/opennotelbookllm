// R3-T30/T31. Deterministic keyboard path through the desktop shell:
//   - Ctrl+K opens the notebook search (open search),
//   - Escape closes a dialog and returns focus to the invoking control,
//   - Enter on a focused search result opens the reader (open focused result),
//   - ArrowDown/ArrowUp walk the notebook list, and Enter switches notebooks
//     while keeping the list item focused (next/previous in a list).
// Every shortcut asserted here is listed in docs/desktop-accessibility.md.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-keyboard-'))
const dataDir = path.join(area, 'workspace')
const output = path.join(root, 'test-output')
await mkdir(output, { recursive: true })
const sourceTitle = '键盘路径资料'
const marker = 'KEYBOARD-MARKER-7'
const bookOne = '键盘笔记本一'
const bookTwo = '键盘笔记本二'
let app

const report = { environment: null, checks: {} }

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

// Read from the running process; never hardcoded.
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

const activeElement = page => page.evaluate(() => ({
  tag: document.activeElement?.tagName ?? null,
  label: document.activeElement?.getAttribute?.('aria-label') ?? null,
  title: document.activeElement?.getAttribute?.('title') ?? null,
  className: typeof document.activeElement?.className === 'string' ? document.activeElement.className : '',
  inNotebookNav: Boolean(document.activeElement?.closest?.('.notebook-nav-item')),
}))

let failure
try {
  const seed = await startCore(dataDir)
  try {
    const request = seed.core.request.bind(seed.core)
    const first = await request('POST', '/api/notebooks', { name: bookOne })
    await request('POST', '/api/notebooks', { name: bookTwo })
    await request('POST', '/api/sources', {
      notebook_id: first.id, title: sourceTitle, kind: 'text', content: `记录 ${marker} 的正文，用来打开搜索结果的原文。`,
    })
  } finally { await seed.cleanup() }

  const page = await launch()
  report.environment = await environment(page)
  report.headless_variant = report.environment.headless
    ? { status: 'passed', mode: 'offscreen' }
    : { status: 'not_run', reason: 'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome' }
  await page.locator('.sidebar').waitFor()
  const firstBook = page.getByTitle(bookOne, { exact: true })
  await firstBook.waitFor()
  await firstBook.click()
  await page.getByRole('heading', { name: bookOne, exact: true }).waitFor()

  // Ctrl+K opens the notebook search from the keyboard.
  await page.keyboard.press('Control+K')
  const search = page.getByRole('dialog', { name: '搜索当前笔记本' })
  await search.waitFor()
  assert.equal(await search.isVisible(), true, 'Ctrl+K must open the notebook search dialog')
  report.checks.search_open = { status: 'passed', shortcut: 'Control+K' }

  // Escape closes it and focus returns to the sidebar entry that was focused.
  await page.keyboard.press('Escape')
  await search.waitFor({ state: 'hidden' })
  const afterShortcutClose = await activeElement(page)
  assert.equal(afterShortcutClose.title, bookOne, `Escape must return focus to the invoking notebook entry: ${JSON.stringify(afterShortcutClose)}`)
  report.checks.escape_close = { status: 'passed', focus_returned_to: afterShortcutClose.title }

  // Open search from the pane button, run a real search and open the first
  // result with Tab + Enter. Escape returns to the button that opened search.
  const paneSearch = page.getByRole('button', { name: '搜索资料', exact: true })
  await paneSearch.click()
  await search.waitFor()
  await search.getByRole('checkbox', { name: /仅搜索已选资料/ }).uncheck()
  await search.getByRole('textbox', { name: '搜索关键词' }).fill(marker)
  await search.getByRole('button', { name: '搜索', exact: true }).click()
  const result = search.locator('.search-result').first()
  await result.waitFor()
  assert.match(await result.innerText(), new RegExp(sourceTitle), 'the in-scope search must find the seeded source')
  let reachedResult = false
  for (let attempt = 0; attempt < 30 && !reachedResult; attempt++) {
    await page.keyboard.press('Tab')
    reachedResult = await result.evaluate(element => element === document.activeElement)
  }
  assert.equal(reachedResult, true, 'Tab must reach the first search result')
  await page.keyboard.press('Enter')
  const reader = page.getByRole('dialog', { name: sourceTitle })
  await reader.waitFor()
  assert.match(await reader.innerText(), new RegExp(marker), 'Enter must open the focused result in the reader')
  report.checks.enter_open = { status: 'passed', result: sourceTitle, via: 'Tab then Enter' }
  await page.keyboard.press('Escape')
  await reader.waitFor({ state: 'hidden' })
  const afterReaderClose = await activeElement(page)
  assert.equal(afterReaderClose.label, '搜索资料', `closing the reader must return focus to the search control: ${JSON.stringify(afterReaderClose)}`)
  report.checks.focus_return = { status: 'passed', focus_returned_to: '搜索资料' }

  // ArrowUp/ArrowDown walk the notebook list; Enter switches notebooks and the
  // list item keeps focus.
  const navItems = page.locator('.notebook-nav-item')
  assert.equal(await navItems.count(), 2, 'the fixture must have two notebooks')
  const titles = await navItems.evaluateAll(items => items.map(item => item.getAttribute('title')))
  await navItems.nth(0).focus()
  await page.keyboard.press('ArrowDown')
  const afterDown = await activeElement(page)
  assert.equal(afterDown.title, titles[1], `ArrowDown must move to the second notebook: ${JSON.stringify(afterDown)}`)
  await page.keyboard.press('ArrowUp')
  const afterUp = await activeElement(page)
  assert.equal(afterUp.title, titles[0], `ArrowUp must move back to the first notebook: ${JSON.stringify(afterUp)}`)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.getByRole('heading', { name: titles[1], exact: true }).waitFor()
  const afterSwitch = await activeElement(page)
  assert.equal(afterSwitch.title, titles[1], `Enter must switch to the focused notebook and keep it focused: ${JSON.stringify(afterSwitch)}`)
  assert.equal(afterSwitch.inNotebookNav, true, 'focus must stay in the notebook list after switching')
  report.checks.list_next_previous = { status: 'passed', titles, switched_to: titles[1] }

  await app.close()
  console.log('PASS keyboard shortcuts: Ctrl+K search open, Escape close with focus return, Tab+Enter result open, ArrowUp/ArrowDown notebook list')
} catch (error) { failure = error } finally {
  report.status = failure ? 'failed' : 'passed'
  await writeFile(path.join(output, 'ui-keyboard.json'), JSON.stringify(report, null, 2) + '\n')
  await app?.close().catch(() => {})
  await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
if (failure) throw failure
