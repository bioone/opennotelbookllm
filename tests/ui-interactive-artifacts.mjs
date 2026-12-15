// T25 desktop entry: a saved analysis becomes a chart_table_v1 artifact. The
// desktop previews the stored HTML in an isolated frame (no scripts, no fetch,
// no external links, the backend's exact CSP), exports bytes identical to the
// stored page, and a restart reopens it with zero new generation calls.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore, waitForJob } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-interactive-artifact-ui-'))
const dataDir = path.join(area, 'workspace')
const bookName = '成果验收本'
const otherBookName = '干扰本'
const tableTitle = '成果网格'
const artifactTitle = 'A 组结果'
const filename = `${artifactTitle}.html`
const CSP = "default-src 'none'; style-src 'unsafe-inline'"
let app

const cells = [
  { sheet: 'S', coordinate: 'A1', raw: '名称', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B1', raw: '数值', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A2', raw: '甲<script>alert(1)</script>', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B2', raw: '1', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A3', raw: '乙', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B3', raw: '2', unit: null, missing: false },
]

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(12_000)
  await page.waitForURL('notebook://app/index.html')
  return page
}

async function watchGenerationCalls(application) {
  await application.evaluate((_, modulePath) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(modulePath)('./core-process.cjs')
    const original = CoreProcess.prototype.request
    globalThis.artifactGeneration = []
    CoreProcess.prototype.request = async function (method, url, ...args) {
      if (method === 'POST' && /\/(?:interactive-artifacts|data-table-analyses)/.test(url)) {
        globalThis.artifactGeneration.push(`${method} ${url}`)
      }
      return original.call(this, method, url, ...args)
    }
  }, path.join(root, 'apps/desktop/electron/core-process.cjs'))
}

const generationCalls = application => application.evaluate(() => globalThis.artifactGeneration ?? [])

function generationWatcher(page) {
  const external = []
  let watching = false
  page.on('request', request => { if (watching && /^https?:/i.test(request.url())) external.push(request.url()) })
  return {
    start() { external.length = 0; watching = true },
    stop() { watching = false },
    external,
  }
}

async function artifactFrame(page) {
  await page.locator('iframe[title="交互成果页面"]').waitFor()
  const frame = page.frames().find(candidate => candidate.parentFrame() === page.mainFrame())
  assert.ok(frame, 'the isolated preview frame must attach')
  return frame
}

async function assertOfflineFrame(page, frame) {
  assert.equal(await page.locator('iframe[title="交互成果页面"]').getAttribute('sandbox'), '',
    'the preview frame must be fully sandboxed')
  console.log('stage: sandbox attr ok')
  assert.equal(await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), CSP,
    'the frame must carry the CSP the backend writes')
  console.log('stage: csp ok')
  assert.equal(await frame.evaluate(() => document.scripts.length), 0, 'no script element may exist')
  console.log('stage: scripts ok')
  assert.equal(await frame.locator('a, link, img, iframe, script').count(), 0, 'no external reference may exist')
  console.log('stage: refs ok')
  const text = await frame.locator('body').innerText()
  console.log('stage: body text ok')
  assert.match(text, /离线成果 · 模板 chart_table_v1/)
  assert.ok(text.includes('<script>alert(1)</script>'), 'the cell text is escaped, shown as data')
  // A script element injected through the DOM still must not run: the sandbox
  // and default-src 'none' are the enforcement, not the absence of markup.
  // The probe records on window and the Node side polices the wait, so a frame
  // that never resolves cannot hang the run.
  await frame.evaluate(() => {
    window.__artifactScriptRan = false
    const script = document.createElement('script')
    script.textContent = 'window.__artifactScriptRan = true'
    document.body.append(script)
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await frame.evaluate(() => window.__artifactScriptRan), false, 'an injected script must not execute')
  await frame.evaluate(() => {
    window.__fetchOutcome = 'pending'
    fetch('http://127.0.0.1:9/').then(
      () => { window.__fetchOutcome = 'allowed' },
      () => { window.__fetchOutcome = 'blocked' },
    )
  })
  let fetchOutcome = 'pending'
  for (let attempt = 0; attempt < 40 && fetchOutcome === 'pending'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    fetchOutcome = await frame.evaluate(() => window.__fetchOutcome)
  }
  assert.equal(fetchOutcome, 'blocked', 'fetch must be blocked by the page CSP')
}

try {
  const seed = await startCore(dataDir)
  let book
  let otherBook
  let table
  let analysis
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    otherBook = await request('POST', '/api/notebooks', { name: otherBookName })
    const stage = path.join(dataDir, 'import-staging')
    const asset = `${randomUUID()}.xlsx`
    await mkdir(stage, { recursive: true })
    await writeFile(path.join(stage, asset), 'staged grid bytes')
    const [job] = await request('POST', '/api/source-imports', {
      notebook_ids: [book.id], items: [{ kind: 'file', name: 'grid.xlsx', asset }], embed: false,
    })
    const accepted = await request('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: null, text: '名称 数值' }], cells,
    })
    const done = await waitForJob(request, accepted)
    assert.equal(done.status, 'completed', done.error)
    table = await request('POST', `/api/notebooks/${book.id}/data-tables`, {
      title: tableTitle, ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:B3' }],
    })
    analysis = await request('POST', `/api/notebooks/${book.id}/data-table-analyses`, {
      table_id: table.table.id,
      steps: [
        { op: 'group_by', column: '名称' },
        { op: 'aggregate', column: '数值', function: 'sum' },
        { op: 'chart', kind: 'bar' },
      ],
    })
  } finally { await seed.cleanup() }

  let page = await launch()
  console.log('stage: launched')
  await watchGenerationCalls(app)
  const dialogs = []
  page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss() })
  const net = generationWatcher(page)
  await page.getByTitle(bookName, { exact: true }).click()
  const studio = page.getByRole('region', { name: '工作室' })
  const button = (where, name) => where.getByRole('button', { name, exact: true })
  await button(studio, '打开数据表 ' + tableTitle).click()
  const editor = page.getByRole('dialog', { name: '数据表', exact: true })
  await editor.getByRole('heading', { name: tableTitle }).waitFor()

  // 1. Open the constrained analysis and load the saved analysis.
  await button(editor, '分析此版本').click()
  const panel = page.getByRole('region', { name: '受限分析' })
  await panel.waitFor()
  const history = panel.getByRole('region', { name: '已保存的分析' })
  await history.getByRole('button', { name: /^载入分析/ }).first().click()
  const result = panel.getByRole('region', { name: '分析结果' })
  await result.waitFor()
  assert.ok((await result.innerText()).includes(analysis.input_digest), 'the saved input digest must be visible')
  assert.equal(await result.getByRole('img', { name: '分析图表' }).count(), 1)

  // 2. Create chart_table_v1 from that saved analysis and preview it in the
  //    isolated frame.
  net.start()
  await panel.getByLabel('成果标题').fill(artifactTitle)
  await button(panel, '创建交互成果').click()
  const preview = panel.getByRole('region', { name: '交互成果预览' })
  await preview.waitFor()
  console.log('stage: artifact preview attached')
  const artifactId = await preview.getAttribute('data-artifact-id')
  assert.ok(artifactId, 'the preview must identify the stored artifact')
  const frame = await artifactFrame(page)
  console.log('stage: frame found')
  await assertOfflineFrame(page, frame)
  console.log('stage: offline frame asserted')
  assert.deepEqual(await generationCalls(app), [`POST /api/notebooks/${book.id}/interactive-artifacts`],
    'creating the artifact is exactly one stored write')
  net.stop()
  assert.deepEqual(net.external, [], 'the preview must not request the network')

  // 3. Export the offline HTML: the downloaded bytes are the stored page.
  console.log('stage: export starting')
  const destination = path.join(area, 'exported.html')
  const { name, bytes } = await readElectronDownload(app, button(preview, '导出 HTML'), destination)
  assert.equal(name, filename)
  const exportedHtml = bytes.toString('utf8')
  const stored = await page.evaluate(id => window.notebook.request('GET', `/api/interactive-artifacts/${id}`), artifactId)
  assert.equal(exportedHtml, stored.html, 'the export must be byte-identical to the stored HTML')
  assert.equal(stored.template, 'chart_table_v1')
  assert.equal(stored.analysis_id, analysis.id)
  assert.equal(stored.input_digest, analysis.input_digest)
  assert.doesNotMatch(stored.html, /<script/i)
  assert.doesNotMatch(stored.html, /https?:\/\//i)
  assert.doesNotMatch(stored.html, /fetch\(/i)
  assert.doesNotMatch(stored.html, /<link|<iframe|<img/i)
  assert.equal(await page.evaluate(bookId => (
    window.notebook.request('GET', `/api/notebooks/${bookId}/interactive-artifacts`)
  ), book.id).then(list => list.length), 1)
  assert.deepEqual(dialogs, [], 'an escaped cell must never open a dialog')
  const jobsBefore = await page.evaluate(id => (
    window.notebook.request('GET', `/api/notebooks/${id}/workspace`)
  ), book.id).then(workspace => workspace.jobs.length)

  // 4. A real restart reopens the stored artifact with no new generation.
  console.log('stage: first phase complete, restarting')
  await app.close()
  app = undefined
  console.log('stage: closed, relaunching')
  page = await launch()
  console.log('stage: relaunched')
  await watchGenerationCalls(app)
  const reopenedNet = generationWatcher(page)
  await page.getByTitle(bookName, { exact: true }).click()
  const reopenedStudio = page.getByRole('region', { name: '工作室' })
  await button(reopenedStudio, '打开交互成果 ' + artifactTitle).click()
  const dialog = page.getByRole('dialog', { name: '离线交互成果', exact: true })
  await dialog.waitFor()
  const reopenedFrame = await artifactFrame(page)
  await assertOfflineFrame(page, reopenedFrame)
  assert.deepEqual(await generationCalls(app), [], 'reopening must not create a new analysis or artifact')
  assert.deepEqual(reopenedNet.external, [])
  assert.equal(await page.evaluate(bookId => (
    window.notebook.request('GET', `/api/notebooks/${bookId}/interactive-artifacts`)
  ), book.id).then(list => list.length), 1)
  assert.equal(await page.evaluate(id => (
    window.notebook.request('GET', `/api/interactive-artifacts/${id}`)
  ), artifactId).then(artifact => artifact.html), stored.html)
  assert.equal(await page.evaluate(bookId => (
    window.notebook.request('GET', `/api/notebooks/${bookId}/workspace`)
  ), book.id).then(workspace => workspace.jobs.length), jobsBefore, 'reopening must not create a job')

  console.log('PASS T25 desktop: saved analysis → chart_table_v1 preview (sandboxed, CSP, no script/fetch/network) → byte-identical export → restart with zero generation')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts().catch(() => ''))
  throw error
} finally {
  try { await app?.close() } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
