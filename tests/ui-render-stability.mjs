// R2-T26. A short, deterministic Electron scenario that isolates the reported
// UI operability troubles instead of guessing from a timeout:
//   - a citation button must stay the same connected DOM node across three
//     notification polls (2500 ms each) and must open its reader with a plain
//     click;
//   - the window must be visible (not throttled) and animation frames must keep
//     a normal cadence while the polls run;
//   - the button's own center must be what a click hits at 1000/1190/1191/1280.
// It writes test-output/ui-render-stability.json with the measurements; a real
// defect fails the run, an environment block is recorded as not_run.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-render-stability-'))
const dataDir = path.join(area, 'workspace')
const output = path.join(root, 'test-output')
await mkdir(output, { recursive: true })
const bookName = '渲染稳定性验收'
let provider
const sourceText = '中午记录：潮位 1.2 m。'
const question = '潮位在中午的记录是多少？'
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

const report = { platform: process.platform, architecture: process.arch, electron: null, headless: process.platform === 'linux' && !process.env.DISPLAY, window_visible: null, checks: {}, not_checked: [] }
let failure

try {
  provider = await mockProvider({ reply: () => JSON.stringify({
    outcome: 'answered',
    answer: `${question}中午记录：潮位 1.2 m。[1]`,
    evidence: [{ ref: 1, quote: '中午记录：潮位 1.2 m。' }],
  }) })
  const seed = await startCore(dataDir)
  try {
    const call = seed.core.request.bind(seed.core)
    await call('POST', '/api/providers', { name: '稳定性模型', kind: 'openai', base_url: provider.base_url, chat_model: 'stability-fixture', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '潮位记录', kind: 'text', content: sourceText })
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  // Read the environment after the window has really been shown, so
  // window_visible reflects the visible run instead of the launch moment.
  const electronWindow = await app.browserWindow(page)
  report.electron = await electronWindow.evaluate(win => process.versions.electron)
  report.window_visible = await electronWindow.evaluate(win => win.isVisible())
  report.document_hidden = await page.evaluate(() => document.hidden)
  report.headless_variant = report.headless
    ? { status: 'passed', mode: 'offscreen' }
    : { status: 'not_run', reason: 'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome' }
  if (!report.headless) {
    report.not_checked.push('headless/offscreen variant: this machine has no Linux-without-DISPLAY environment; tests/electron-harness.cjs only substitutes the offscreen window path for linux && !DISPLAY, so the run above is the visible-window outcome')
  }


  // Count the notification polls the renderer really issues. The preload bridge
  // is frozen (contextBridge), so the counter wraps the main process's core
  // client instead; every renderer API call passes through it.
  const coreProcessEntry = path.join(root, 'apps/desktop/electron/main.cjs')
  await app.evaluate((_electron, entry) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
    const original = CoreProcess.prototype.request
    globalThis.__t26Polls = 0
    CoreProcess.prototype.request = function (method, route, ...rest) {
      if (String(route).includes('/api/jobs/notifications')) globalThis.__t26Polls += 1
      return original.call(this, method, route, ...rest)
    }
  }, coreProcessEntry)
  const pollCount = () => app.evaluate(() => globalThis.__t26Polls || 0)

  await page.getByRole('combobox', { name: '批量设置资料上下文' }).selectOption('full')
  await page.getByRole('textbox', { name: '向资料提问' }).fill(question)
  await page.getByRole('button', { name: '发送问题', exact: true }).click()
  const citation = page.getByRole('button', { name: /查看引用 1：潮位记录/ })
  await citation.waitFor({ timeout: 20_000 })
  report.checks.citation_rendered = true

  // Visibility and animation cadence while the polls run.
  const frames = await page.evaluate(() => new Promise(resolve => {
    const deltas = []
    let last = performance.now()
    const step = now => {
      deltas.push(now - last)
      last = now
      if (deltas.length >= 30) return resolve({ hidden: document.hidden, deltas })
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }))
  const sorted = [...frames.deltas].sort((a, b) => a - b)
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
  report.checks.hidden = frames.hidden
  report.checks.raf_p95_ms = Math.round(p95)
  // DOM identity across three notification polls.
  const token = `t26-${Math.floor(performance.now())}`
  await citation.evaluate((element, value) => { element.dataset.t26 = value }, token)
  const before = await pollCount()
  for (let attempt = 0; attempt < 240 && (await pollCount()) - before < 3; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const observed = (await pollCount()) - before
  report.checks.activity_polls_observed = observed
  if (observed < 3) {
    report.not_checked.push('three notification polls were not observed within the wait window; DOM identity across polls is untested')
  } else {
    const identity = await page.evaluate(value => {
      const node = document.querySelector(`[data-t26="${value}"]`)
      return { connected: node?.isConnected === true, isButton: node?.closest('button') !== null }
    }, token)
    report.checks.citation_connected_after_polls = identity.connected
    report.checks.citation_is_button = identity.isButton
    assert.equal(identity.connected, true, 'the citation button must stay connected across notification polls')
    assert.equal(identity.isButton, true, 'the citation element must still belong to its button')
  }
  // A plain click (no force) still opens the reader; close it again.
  await citation.click()
  const reader = page.getByRole('dialog')
  await reader.locator('.reader-chunk').first().waitFor({ timeout: 10_000 })
  await reader.getByText('中午记录：潮位 1.2 m。', { exact: false }).first().waitFor({ timeout: 10_000 })
  report.checks.reader_opened = true
  await reader.getByRole('button', { name: '关闭窗口' }).click()
  await reader.waitFor({ state: 'hidden' })

  // The citation button's own center must receive the click at every width.
  const centers = {}
  for (const width of [1000, 1190, 1191, 1280]) {
    // At fractional desktop scale a native size change can round the
    // 1190 → 1191 transition. Request and assert the exact CSS viewport.
    await page.setViewportSize({ width, height: 900 })
    await page.waitForFunction(expected => window.innerWidth === expected, width)
    const citationButton = page.getByRole('button', { name: /查看引用 1：潮位记录/ })
    // A real user's click scrolls the button into view first; do the same before
    // measuring what the pointer would hit. Identity is compared through a
    // marker attribute because the element itself may be the inline [1] chip.
    await citationButton.scrollIntoViewIfNeeded()
    await citationButton.evaluate(element => { element.dataset.t26Center = '1' })
    const box = await citationButton.boundingBox()
    assert.ok(box && box.width > 0 && box.height > 0, `the citation button must be laid out at ${width}px`)
    const hit = await page.evaluate(([x, y]) => {
      const element = document.elementFromPoint(x, y)
      const owner = element?.closest('[data-t26-center="1"]')
      return {
        hit: owner !== null,
        element: element?.tagName ?? null,
        elementClass: typeof element?.className === 'string' ? element.className : null,
        elementText: (element?.textContent ?? '').slice(0, 60),
      }
    }, [box.x + box.width / 2, box.y + box.height / 2])
    centers[width] = hit.hit
    assert.equal(hit.hit, true, `at ${width}px the citation button center must receive the click: ${JSON.stringify(hit)}`)
  }
  report.checks.center_hit = centers
  await citation.focus()
  await page.keyboard.press('Enter')
  await reader.locator('.reader-chunk').first().waitFor({ timeout: 10_000 })
  report.checks.keyboard_opened = true
  await reader.getByRole('button', { name: '关闭窗口' }).click()
  // Keep the latency threshold independent of the functional checks.
  assert.equal(report.checks.citation_connected_after_polls, true, 'three real notification polls are required')
  assert.equal(frames.hidden, false, 'the window must not report itself hidden')
  assert.ok(p95 < 120, `animation frames must keep a normal cadence while polls run (p95 ${p95}ms)`)
} catch (error) {
  failure = error
} finally {
  report.status = failure ? (failure.reconstruction ? 'not_run' : 'failed') : 'passed'
  await writeFile(path.join(output, 'ui-render-stability.json'), JSON.stringify(report, null, 2) + '\n')
  if (provider) await provider.close()
  if (app) await app.close()
  await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
if (failure) throw failure
console.log(`PASS render stability: citation node stayed connected across ${report.checks.activity_polls_observed} notification polls, hidden=${report.checks.hidden}, rAF p95=${report.checks.raf_p95_ms}ms, center hit at 1000/1190/1191/1280; report in test-output/ui-render-stability.json`)
