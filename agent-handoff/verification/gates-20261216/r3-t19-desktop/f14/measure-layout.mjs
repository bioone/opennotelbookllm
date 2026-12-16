// F14 evidence: measure the artifact editor's history column in real Electron
// before and after the collapsed-by-default change, and capture screenshots.
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../../../..')
const fixtures = await import(pathToFileURL(path.join(root, 'tests/fixtures.mjs')).href)
const { binary, electronEnv, mockProvider, startCore } = fixtures
const require = createRequire(import.meta.url)
const label = process.argv[2] || 'measure'
const answer = '## 核心结论\n\nF14 长文宽度测量标记，浓度 42 mM。[1]\n'
const provider = await mockProvider({ reply() { return answer } })
const area = await mkdtemp(path.join(tmpdir(), 'on-f14-layout-'))
const dataDir = path.join(area, 'workspace')
await mkdir(dataDir, { recursive: true })
let app
try {
  const seed = await startCore(dataDir)
  try {
    const call = seed.core.request.bind(seed.core)
    await call('POST', '/api/providers', { name: 'f14-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'f14-fixture', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: 'F14 宽度笔记本' })
    const source = await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '样本 A 的测量值是 42 mM。' })
    await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: 'F14 宽度报告', source_ids: [source.id] })
  } finally { await seed.cleanup() }

  const args = [path.join(root, 'tests/electron-harness.cjs')]
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle('F14 宽度笔记本', { exact: true }).click()
  await page.getByRole('heading', { name: 'F14 宽度笔记本', exact: true }).waitFor()
  await page.getByRole('button', { name: '打开研究报告 F14 宽度报告', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
  await editor.getByRole('button', { name: '编辑此节', exact: true }).first().waitFor()

  const measure = () => editor.locator('.artifact-layout').evaluate(element => {
    const body = element.querySelector('.artifact-sections').getBoundingClientRect()
    const history = element.querySelector('.artifact-history').getBoundingClientRect()
    const toggle = element.querySelector('.artifact-history-toggle')
    const versions = [...element.querySelectorAll('.artifact-history ul button')]
    return {
      viewport: [innerWidth, innerHeight],
      gridTemplateColumns: getComputedStyle(element).gridTemplateColumns,
      bodyWidth: Math.round(body.width),
      historyWidth: Math.round(history.width),
      layoutOverflow: element.scrollWidth > element.clientWidth + 1,
      documentOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      toggle: toggle ? { text: toggle.innerText.trim(), expanded: toggle.getAttribute('aria-expanded') } : null,
      versionButtonsVisible: versions.filter(button => button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0 && getComputedStyle(button).visibility !== 'hidden').length,
      historyRoot: element.querySelector('.artifact-history')?.tagName,
    }
  })

  const result = { label, collapsed: await measure() }
  await page.screenshot({ path: path.join(here, `${label}-editor-collapsed.png`) })
  const toggle = editor.locator('.artifact-history-toggle')
  if (await toggle.count()) {
    await toggle.click()
    await editor.getByRole('button', { name: '第 1 版 模型生成', exact: true }).waitFor()
    result.expanded = await measure()
    await page.screenshot({ path: path.join(here, `${label}-editor-expanded.png`) })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2))
    await page.waitForTimeout(250)
    result.zoom200Collapsed = await (async () => {
      await toggle.click()
      await page.waitForTimeout(150)
      return measure()
    })()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
    await page.waitForTimeout(150)
    result.afterZoomCollapsed = await measure()
  }
  await writeFile(path.join(here, `${label}.json`), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
