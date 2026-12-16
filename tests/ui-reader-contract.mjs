// R3-T18 follow-up (joint R4-T13/T16/T17): the three desktop operations the
// 2026-12-16 review found blocked at the Electron bridge, exercised through
// their real buttons in the real Electron shell:
//
//   1. 阅读深度 (DepthSwitch) loads a plan instead of "阅读深度不可用";
//   2. 导出离线 HTML downloads a file whose contents are unpacked and checked:
//      the selected level, the revision number, the claim text and its
//      citation link;
//   3. 风格规则与盲评 loads the rules panel instead of a request error.
//
// The policy-level allowlist and rejection cases live in desktop.test.mjs; this
// file proves the renderer → bridge → core path actually works end to end.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = 'R3-T18 桌面合同'
const title = '两站测量与边界'
const source = '甲站独有标记 ALPHA。延迟 42 ms。只测了一台设备，不能外推。'
const answer = '## 设备记录\n甲站给出了测量结果。[1]\n\n## 局限\n只测了一台设备，不能外推。[1]\n'
const area = await mkdtemp(path.join(tmpdir(), 'on-r3-t18-contract-'))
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

try {
  const provider = await mockProvider({ reply: () => answer })
  try {
    const seed = await startCore(dataDir)
    try {
      const call = seed.core.request.bind(seed.core)
      await call('POST', '/api/providers', { name: 'contract-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'contract-fixture', is_default: true })
      const book = await call('POST', '/api/notebooks', { name: bookName })
      const created = await call('POST', '/api/sources', { notebook_id: book.id, title: '甲站记录', kind: 'text', content: source })
      await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title, source_ids: [created.id] })
    } finally { await seed.cleanup() }

    const page = await launch()
    await page.getByTitle(bookName, { exact: true }).click()
    await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
    await page.getByRole('button', { name: `打开研究报告 ${title}`, exact: true }).click()
    const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
    await editor.getByRole('button', { name: '学习阅读', exact: true }).click()
    const reader = editor.getByRole('region', { name: '分层阅读', exact: true })
    await reader.locator('[data-claim-id]').first().waitFor()
    await app.evaluate(({ BrowserWindow }, directory) => {
      globalThis.__r3t18Downloads = { count: 0, states: [] }
      BrowserWindow.getAllWindows()[0].webContents.session.on('will-download', (_, item) => {
        const seq = ++globalThis.__r3t18Downloads.count
        item.setSavePath(directory + '/export-' + seq + '.html')
        item.once('done', (_event, state) => { globalThis.__r3t18Downloads.states.push(state) })
      })
    }, area)

    // 1. The reading-depth panel loads a plan for this revision; the failure
    // text the review captured must not appear.
    const switcher = reader.getByTestId('depth-switch')
    await switcher.waitFor()
    assert.equal(await reader.getByText(/阅读深度不可用/).count(), 0, 'the depth panel is reachable')

    // 2. Export at the selected level, then unpack the downloaded file.
    const exported = async level => {
      // Each export lands in its own numbered file, and the test waits for the
      // download's own done event: the notice text is the same for both
      // exports and reading a still-open file raced the downloader.
      const before = await app.evaluate(() => globalThis.__r3t18Downloads.count)
      await reader.getByRole('button', { name: level, exact: true }).click()
      await reader.getByRole('button', { name: '导出离线 HTML', exact: true }).click()
      const marker = `深度：${level === '速读' ? 'brief' : level === '精读' ? 'core' : 'deep'}`
      for (let attempt = 0; attempt < 300; attempt++) {
        const state = await app.evaluate(() => ({
          count: globalThis.__r3t18Downloads.count,
          states: [...globalThis.__r3t18Downloads.states],
        }))
        if (state.count > before && state.states.length >= state.count) {
          const file = path.join(area, `export-${state.count}.html`)
          const content = await readFile(file, 'utf8')
          assert.ok(state.states[before] === 'completed', `export ${level} finished: ${JSON.stringify(state)}`)
          assert.ok(content.includes(marker), `the ${level} export names its level: ${file}`)
          return content
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error(`the ${level} download never finished`)
    }
    const brief = await exported('速读')
    assert.ok(brief.includes('深度：brief'), 'the file names the selected level')
    assert.ok(brief.includes('第 1 版'), 'the file names the revision it came from')
    assert.ok(brief.includes('甲站给出了测量结果。'), 'the file carries the claim text')
    assert.ok(brief.includes('href="#evidence-'), 'the file keeps the citation links')
    assert.ok(brief.includes('不能外推'), 'the limitation survives the export')
    const deep = await exported('深读')
    assert.ok(deep.includes('深度：deep'), 'the deep export names its own level')
    assert.ok(deep.includes('甲站给出了测量结果。'), 'the same claim stays in every level')

    // 4. One judgment is shown once: the prose block that repeated the claim
    // sentence no longer renders a second copy of it.
    const readerText = await reader.innerText()
    const occurrences = readerText.split('甲站给出了测量结果。').length - 1
    assert.equal(occurrences, 1, `the claim sentence appears exactly once in the reader: \n${readerText}`)

    // 5. 200% text zoom: the reader must not horizontally clip its actions.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2))
    await page.waitForTimeout(200)
    const zoomed = await reader.evaluate(element => {
      const overflowing = [element, ...element.querySelectorAll('*')].filter(node =>
        node instanceof HTMLElement && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 3)
      return { overflowing: overflowing.length, width: element.getBoundingClientRect().width, viewport: innerWidth }
    })
    assert.equal(zoomed.overflowing, 0, `nothing clips at 200% zoom: ${JSON.stringify(zoomed)}`)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
    await page.waitForTimeout(200)

    // 6. Leaving the reader restores focus to its trigger, and the editor body
    // keeps the wide column while the version history stays narrow.
    await reader.getByRole('button', { name: '返回作品', exact: true }).click()
    await page.waitForTimeout(200)
    assert.equal(await editor.getByRole('button', { name: '学习阅读', exact: true }).evaluate(el => el === document.activeElement), true,
      'returning from the reader restores focus to the trigger')
    const layout = await editor.locator('.artifact-layout').evaluate(element => {
      const body = element.querySelector('.artifact-sections').getBoundingClientRect()
      const history = element.querySelector('.artifact-history').getBoundingClientRect()
      return { body: Math.round(body.width), history: Math.round(history.width) }
    })
    assert.ok(layout.body > layout.history, `the body keeps the wide column: ${JSON.stringify(layout)}`)

    // 7. The style panel loads through the same bridge instead of an error.
    await editor.getByRole('button', { name: '风格规则与盲评', exact: true }).click()
    const style = editor.locator('.rule-list').locator('..')
    await style.getByRole('alert').or(style.getByText(/这次生成会应用|还没有可审阅的规则/)).first().waitFor()
    assert.deepEqual(await style.getByRole('alert').allInnerTexts(), [], 'the style panel shows no request error')
  } finally {
    await provider.close()
  }
} finally {
  try { await app?.close() } finally { await rm(area, { recursive: true, force: true }) }
}
