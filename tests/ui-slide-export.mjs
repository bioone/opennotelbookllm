// R3-T16 end to end: create a plan through the desktop editor, review it,
// generate, reopen the deck, export the PPTX from the desktop button, then
// unpack the downloaded file with Python's own zipfile/ElementTree and check
// the page count, the measured number and its unit, and a quoted fact.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '导出验收'
const sourcePages = [{ page: null, text: '浓度比较\n42 mM\n原文引用 2。\n原文引用 3。\n原文引用 4。\n原文引用 5。' }]
const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]
const unpack = String.raw`
import sys, re, io, zipfile, json, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None
    names = [n for n in z.namelist() if re.fullmatch(r'ppt/slides/slide[0-9]+\.xml', n)]
    names.sort(key=lambda n: int(re.search(r'([0-9]+)\.xml$', n)[1]))
    slides = [' '.join(ET.fromstring(z.read(n)).itertext()) for n in names]
    print(json.dumps({'slides': slides, 'files': len(z.namelist())}))
`
const area = await mkdtemp(path.join(tmpdir(), 'on-slide-export-'))
const dataDir = path.join(area, 'workspace')
let app
try {
  const seed = await startCore(dataDir)
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    const stage = path.join(dataDir, 'import-staging')
    const key = `${randomUUID()}.xlsx`
    await mkdir(stage)
    await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
    const [job] = await call('POST', '/api/source-imports', {
      notebook_ids: [book.id],
      items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
      embed: false,
    })
    let done = await call('POST', `/api/source-imports/${job.id}/file`, { pages: sourcePages, cells })
    for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
      await delay(20)
      done = await call('GET', `/api/jobs/${done.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
  } finally { await seed.cleanup() }

  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args: [path.join(root, 'tests/electron-harness.cjs')], env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')

  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '从表格生成', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await dialog.getByRole('radio', { name: /计划式/ }).check()
  await dialog.getByLabel('计划标题').fill('导出计划')
  await dialog.getByLabel('计划目标').fill('R1 解释实验的测量结果')
  await dialog.getByRole('button', { name: '创建内容计划', exact: true }).click()
  const plan = dialog.getByTestId('slide-plan')
  await plan.waitFor()
  assert.equal(await plan.locator('article').count(), 5, 'the desktop draft creates five plan pages')
  assert.ok((await plan.locator('article').nth(0).innerText()).includes('单元格 测量!B1'), 'the metric page names its cell')
  assert.ok((await plan.locator('article').nth(2).innerText()).includes('原文引用 3'), 'a fact page names its quote')

  // Review the plan and generate the pages.
  await dialog.getByTestId('plan-review').click()
  await plan.locator('h3').filter({ hasText: '已审核' }).waitFor()
  await dialog.getByTestId('plan-generate').click()
  await dialog.getByTestId('plan-generated').filter({ hasText: '第 1 修订已生成页面' }).waitFor()

  // Reopen the deck from the workspace before exporting.
  await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '打开幻灯片 导出计划' }).click()
  const reopened = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await reopened.getByTestId('slide-plan').waitFor()
  assert.equal(await reopened.locator('section[data-page-id]').count(), 5, 'the reopened deck still has five generated pages')

  // Export through the desktop button. The file travels over Electron's own
  // download pipeline; the main process saves it to a path this test checks.
  const file = path.join(area, 'export.pptx')
  await app.evaluate(({ session }, savePath) => {
    globalThis.__onExportState = null
    session.defaultSession.on('will-download', (event, item) => {
      item.setSavePath(savePath)
      item.once('done', (_event, state) => { globalThis.__onExportState = state })
    })
  }, file)
  const exportButton = reopened.getByRole('button', { name: '导出 PPTX', exact: true })
  assert.equal(await exportButton.isEnabled(), true)
  await exportButton.click()
  let exportState = null
  for (let attempt = 0; attempt < 200 && !exportState; attempt++) {
    await delay(50)
    exportState = await app.evaluate(() => globalThis.__onExportState)
  }
  assert.equal(exportState, 'completed', `the desktop export must finish, got ${exportState}`)
  assert.ok(existsSync(file), 'the desktop export writes a PPTX file')

  // Independent unpack: Python's zipfile and ElementTree, not the Rust exporter.
  const result = spawnSync('python', ['-c', unpack, file])
  assert.equal(result.status, 0, result.stderr?.toString())
  const { slides } = JSON.parse(result.stdout.toString())
  assert.equal(slides.length, 5, 'the exported PPTX carries five slides')
  assert.ok(slides[0].includes('开场：测量!B1'), `the first slide keeps its title: ${slides[0]}`)
  assert.ok(slides[0].includes('42') && slides[0].includes('mM'), `the metric slide carries the number and unit: ${slides[0]}`)
  assert.ok(slides.some(slide => slide.includes('原文引用 3')), 'some slide carries the quoted evidence')
  console.log('PASS desktop plan export: create, review, reopen, export and independent unpack agree')
} finally {
  try { await app?.close() } finally { await rm(area, { recursive: true, force: true }) }
}
