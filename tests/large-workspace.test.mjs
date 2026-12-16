// R3-T31: a large workspace (100 notebooks, 1000 sources, duplicates, an
// archived half, a shared source and an empty notebook) stays findable, scoped
// and restorable, with first-screen and search latency recorded.
//
// R3-T31 UI: the same workspace is then driven through the real Electron app:
// the notebook list keeps focus across switches (ArrowUp/ArrowDown + Enter),
// the notebook search never surfaces a marker from another notebook, and the
// citation-return path keeps the reading position and the unsent draft. The
// multi-window draft-isolation variant is recorded Not Run: the product opens
// exactly one window (main.cjs:332) and the harness forces the single-instance
// lock, so there is no second window to exercise.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { citationReturnRespond, exerciseCitationReturn } from './ui-citation-return.mjs'

const require = createRequire(import.meta.url)

test('R3-T31: 100 notebooks and 1000 sources stay findable, scoped and restorable', { timeout: 480_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-large-workspace-'))
  const dataDir = path.join(area, 'workspace')
  const output = path.join(root, 'test-output')
  await mkdir(output, { recursive: true })
  const uiReport = { multi_window: null, environment: null }

  const core = await startCore(dataDir)
  let coreStopped = false
  const stopCore = async () => { if (!coreStopped) { coreStopped = true; await core.cleanup() } }
  t.after(async () => {
    await stopCore()
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const request = core.core.request.bind(core.core)

  const importStarted = Date.now()
  const books = []
  for (let index = 0; index < 100; index++) {
    books.push(await request('POST', '/api/notebooks', { name: `工作区 ${index}` }))
  }
  const sources = []
  for (let book = 0; book < 100; book++) {
    for (let slot = 0; slot < 10; slot++) {
      const marker = `MARK-${book}-${slot}`
      const source = await request('POST', '/api/sources', {
        notebook_id: books[book].id,
        title: slot === 0 ? '同名资料' : `资料 ${book}-${slot}`,
        content: `唯一标记 ${marker} 的正文，用于大型工作区检索。`,
      })
      sources.push({ id: source.id, marker, book: books[book].id })
    }
  }
  const importMs = Date.now() - importStarted

  // One source is shared with a second notebook; one notebook stays empty.
  await request('POST', `/api/sources/${sources[0].id}/notebooks`, { notebook_ids: [books[1].id] })
  for (let index = 50; index < 100; index++) {
    await request('PATCH', `/api/notebooks/${books[index].id}`, { archived: true })
  }
  const restored = await request('PATCH', `/api/notebooks/${books[50].id}`, { archived: false })
  assert.equal(restored.archived, false)

  const listStarted = Date.now()
  const notebooks = await request('GET', '/api/notebooks')
  const listMs = Date.now() - listStarted
  assert.equal(notebooks.length, 100)
  assert.equal(notebooks.filter(item => item.archived).length, 49, 'archived notebooks stay listed but flagged')
  assert.equal(notebooks[0].id, books[50].id, 'the most recently changed notebook is first')

  const workspaceStarted = Date.now()
  const workspace = await request('GET', `/api/notebooks/${books[0].id}/workspace`)
  const workspaceMs = Date.now() - workspaceStarted
  assert.equal(workspace.sources.length, 10)
  assert.ok(workspace.sources.some(source => source.title === '同名资料'))
  assert.equal(workspace.sources.some(source => source.title === '资料 99-9'), false, 'another notebook never leaks in')
  const second = await request('GET', `/api/notebooks/${books[1].id}/workspace`)
  assert.ok(second.sources.some(source => source.id === sources[0].id), 'a shared source appears in both notebooks')

  const searchStarted = Date.now()
  const hit = await request('POST', '/api/search', { notebook_id: books[0].id, query: sources[3].marker, limit: 5 })
  const searchMs = Date.now() - searchStarted
  const hitText = JSON.stringify(hit)
  assert.ok(hitText.includes(sources[3].id), `the in-scope marker must hit: ${hitText.slice(0, 300)}`)
  const foreign = JSON.stringify(await request('POST', '/api/search', { notebook_id: books[0].id, query: sources[999].marker, limit: 5 }))
  assert.equal(foreign.includes(sources[999].id), false, 'a foreign marker must not hit')

  // Restore moves the notebook back to the active set without duplicating it.
  const afterRestore = await request('GET', '/api/notebooks')
  assert.equal(afterRestore.length, 100)
  assert.equal(afterRestore[0].id, books[50].id)

  console.log('T31 metrics', JSON.stringify({ import_ms: importMs, list_ms: listMs, workspace_ms: workspaceMs, search_ms: searchMs, notebooks: notebooks.length, sources: sources.length }))

  // -------------------------------------------------------------------------
  // R4-T22: the same large workspace through a real backup/restore drill. The
  // manifest must account for every content row, and the restore time plus the
  // first scoped query after it are the performance record (Q25).
  // -------------------------------------------------------------------------
  await stopCore()
  const drillStarted = Date.now()
  const archive = path.join(area, 'large-workspace.onworkspace')
  const staging = path.join(area, 'large-restored')
  await mkdir(staging, { recursive: true })
  const exported = spawnSync(binary, ['--workspace-backup', dataDir, archive], { encoding: 'utf8', timeout: 300_000, windowsHide: true })
  assert.equal(exported.status, 0, `the export must succeed: ${exported.stdout}${exported.stderr}`)
  const unpacked = spawnSync(binary, ['--workspace-unpack', archive, staging], { encoding: 'utf8', timeout: 300_000, windowsHide: true })
  assert.equal(unpacked.status, 0, `the restore drill must succeed: ${unpacked.stdout}${unpacked.stderr}`)
  const manifest = unpacked.stdout.split(/\r?\n/).map(line => { try { return JSON.parse(line) } catch { return null } })
    .find(value => value?.format === 'open-notebook-rust-restore-drill')
  assert.ok(manifest, `the drill must print a manifest: ${unpacked.stdout}`)
  const restoreMs = Date.now() - drillStarted
  assert.equal(manifest.schema.found, 53)
  assert.equal(manifest.restore.status, 'verified')
  assert.equal(manifest.restore.foreign_keys.violations, 0)
  assert.deepEqual(manifest.restore.tables.after, manifest.restore.tables.before, 'a large workspace restores without losing a row')
  assert.equal(manifest.restore.tables.after.notebooks, 100)
  assert.equal(manifest.restore.tables.after.sources, 1000)
  assert.equal(manifest.restore.tables.after.notebook_sources, 1001, 'the shared membership survives')
  const restoredCore = await startCore(staging)
  let firstOpenMs
  try {
    const firstStarted = Date.now()
    const restoredWorkspace = await restoredCore.core.request('GET', `/api/notebooks/${books[0].id}/workspace`)
    firstOpenMs = Date.now() - firstStarted
    assert.equal(restoredWorkspace.sources.length, 10)
    const restoredSearch = await restoredCore.core.request('POST', '/api/search', { notebook_id: books[0].id, query: sources[3].marker, limit: 5 })
    assert.ok(JSON.stringify(restoredSearch).includes(sources[3].id), 'search works after the restored copy opens')
  } finally { await restoredCore.cleanup() }
  console.log('T31 restore metrics', JSON.stringify({ restore_ms: restoreMs, first_open_ms: firstOpenMs, files: manifest.restore.files, tables: manifest.restore.tables.after }))

  // -------------------------------------------------------------------------
  // R3-T31 UI: the same workspace through the real desktop app.
  // -------------------------------------------------------------------------
  await stopCore()
  const provider = await mockProvider({ stream: citationReturnRespond })
  let application
  try {
    const args = [path.join(root, 'tests/electron-harness.cjs')]
    if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
    if (process.getuid?.() === 0) args.unshift('--no-sandbox')
    application = await electron.launch({
      executablePath: require('electron'), args,
      env: electronEnv({ ON_DATA_DIR: dataDir, ON_TEST_PROFILE_DIR: path.join(area, 'profile'), ON_CORE_BIN: binary }),
      timeout: 30_000,
    })
    const page = await application.firstWindow({ timeout: 30_000 })
    page.setDefaultTimeout(15_000)
    await page.waitForURL('notebook://app/index.html')
    // Read from the running process; never hardcoded.
    const electronWindow = await application.browserWindow(page)
    uiReport.environment = {
      platform: process.platform,
      architecture: process.arch,
      electron: await electronWindow.evaluate(win => process.versions.electron),
      window_visible: await electronWindow.evaluate(win => win.isVisible()),
      document_hidden: await page.evaluate(() => document.hidden),
      headless: process.platform === 'linux' && !process.env.DISPLAY,
      display: process.env.DISPLAY ?? null,
    }
    await page.locator('.sidebar').waitFor()
    await page.getByTitle(books[0].name, { exact: true }).waitFor()
    uiReport.headless_variant = uiReport.environment.headless
      ? { status: 'passed', mode: 'offscreen' }
      : { status: 'not_run', reason: 'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome' }
    await page.getByTitle(books[0].name, { exact: true }).click()
    await page.getByRole('heading', { name: books[0].name, exact: true }).waitFor()

    // A. UI search must never surface a marker from another notebook. The
    // relevance search may still list local sources, so the check is that no
    // result carries the foreign marker or the foreign source title.
    await page.keyboard.press('Control+K')
    const searchDialog = page.getByRole('dialog', { name: '搜索当前笔记本' })
    await searchDialog.waitFor()
    await searchDialog.getByRole('checkbox', { name: /仅搜索已选资料/ }).uncheck()
    const searchInput = searchDialog.getByRole('textbox', { name: '搜索关键词' })
    const searchButton = searchDialog.getByRole('button', { name: '搜索', exact: true })
    await searchInput.fill(sources[999].marker)
    await searchButton.click()
    await searchDialog.locator('.search-summary').waitFor()
    const foreignResults = await searchDialog.locator('.search-result').allInnerTexts()
    assert.equal(foreignResults.some(text => text.includes(sources[999].marker)), false, `a marker from another notebook must not surface: ${JSON.stringify(foreignResults)}`)
    assert.equal(foreignResults.some(text => text.includes('资料 99-9')), false, 'a source from another notebook must not surface')
    await searchInput.fill(sources[3].marker)
    await searchButton.click()
    const inScope = searchDialog.locator('.search-result').filter({ hasText: sources[3].marker }).first()
    await inScope.waitFor()
    uiReport.out_of_scope = { status: 'passed', foreign_marker: sources[999].marker, in_scope_marker: sources[3].marker, foreign_hits: 0, result_count: foreignResults.length }
    await page.keyboard.press('Escape')
    await searchDialog.waitFor({ state: 'hidden' })

    // B. Notebook list focus return after switching (the handler is on the nav).
    // The list is newest-first, so the neighbours are read from DOM order.
    const navItems = page.locator('.notebook-nav-item')
    const titles = await navItems.evaluateAll(items => items.map(item => item.getAttribute('title')))
    await navItems.nth(0).focus()
    await page.keyboard.press('ArrowDown')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('title')), titles[1], `ArrowDown must move focus to the next notebook entry in list order: ${titles[0]} -> ${titles[1]}`)
    await page.keyboard.press('ArrowUp')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('title')), titles[0], 'ArrowUp must move focus back')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.getByRole('heading', { name: titles[1], exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('title')), titles[1], 'focus must stay on the entry that switched the notebook')
    uiReport.notebook_focus_return = { status: 'passed', switched: [titles[0], titles[1]], list_size: titles.length }

    // C. Reading return: the real citation path keeps the thread anchor, the
    // unsent draft and the caret (the shared T20-A scenario owns the details).
    await exerciseCitationReturn(page, application, provider.base_url)
    uiReport.reading_return = { status: 'passed', via: 'tests/ui-citation-return.mjs exerciseCitationReturn', retained: ['thread scroll anchor', 'unsent draft', 'composer focus'] }

    uiReport.multi_window = {
      status: 'not_run',
      reason: 'product multi-window is not open: apps/desktop/electron/main.cjs:332 creates one BrowserWindow and tests/electron-harness.cjs forces requestSingleInstanceLock to true, so two unsent drafts / independent source selection cannot be exercised',
    }
    uiReport.status = 'passed'
    console.log('T31 UI', JSON.stringify({ environment: uiReport.environment, out_of_scope: uiReport.out_of_scope, notebook_focus_return: uiReport.notebook_focus_return, reading_return: uiReport.reading_return.status, multi_window: uiReport.multi_window.status }))
  } catch (error) {
    uiReport.status = 'failed'
    uiReport.error = error.message
    throw error
  } finally {
    await writeFile(path.join(output, 'large-workspace-ui.json'), JSON.stringify(uiReport, null, 2) + '\n').catch(() => {})
    await application?.close().catch(() => {})
    await provider.close()
  }
})
