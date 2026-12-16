// R3-T18 acceptance mainline, walked through the real Electron shell:
// two contested sources → report whose wrong number stays flagged → learning
// reader with depth switch → offline page unpacked → second citation opens the
// second source → personal edit saved as a new revision → close and reopen
// with the personal modification intact.
//
// The model is the loopback fixture; the learning-judgment legs (paraphrase
// stays a review, a genuinely new context promotes) are locked by
// tests/r3-t18-learning-transfer.test.mjs and re-referenced in the receipt.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = 'R3-T18 验收主线'
const title = '两站争议与延时'
const answer = [
  '## 设备记录',
  '甲站与乙站分别记录了延时，结论存在争议。[1][2]',
  '',
  '## 延迟',
  '甲站延迟 98765 ms。[1]',
  '',
  '## 局限',
  '只测了两台设备，不能外推。[1]',
].join('\n')
const alpha = '甲站独有标记 ALPHA。延迟 42 ms。只测了两台设备，不能外推。'
const bravo = '乙站独有标记 BRAVO。延迟 73 ms。只测了两台设备，不能外推。'
const area = await mkdtemp(path.join(tmpdir(), 'on-r3-t18-mainline-'))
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

async function close() {
  const current = app
  app = undefined
  if (current) await current.close()
}

try {
  const provider = await mockProvider({ reply: () => answer })
  try {
    // 1. Two contested sources and one report; no live model, no user data.
    const seed = await startCore(dataDir)
    try {
      const call = seed.core.request.bind(seed.core)
      await call('POST', '/api/providers', { name: 'mainline-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'mainline-fixture', is_default: true })
      const book = await call('POST', '/api/notebooks', { name: bookName })
      const first = await call('POST', '/api/sources', { notebook_id: book.id, title: '甲站记录', kind: 'text', content: alpha })
      const second = await call('POST', '/api/sources', { notebook_id: book.id, title: '乙站记录', kind: 'text', content: bravo })
      const created = await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', purpose: 'brief', title, source_ids: [first.id, second.id] })
      const detail = await call('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.id}`)
      const flagged = detail.sections.flatMap(section => section.claim_checks ?? []).filter(check => check.state !== 'supported')
      assert.ok(flagged.some(check => /不符|对象/.test(check.reason)), `the wrong number is gated before the UI: ${JSON.stringify(flagged)}`)
      const intro = created.sections.find(section => section.heading === '设备记录')
      assert.ok(intro.evidence.length >= 2, 'the contradictory sentence carries both sources')
    } finally { await seed.cleanup() }

    // 2. Real desktop: reader shows the flag, depth switches, offline page
    // unpacks, the second citation opens the second source.
    let page = await launch()
    await page.getByTitle(bookName, { exact: true }).click()
    await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
    await page.getByRole('button', { name: `打开研究报告 ${title}`, exact: true }).click()
    const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
    await editor.getByRole('button', { name: '学习阅读', exact: true }).click()
    const reader = editor.getByRole('region', { name: '分层阅读', exact: true })
    await reader.locator('[data-claim-id]').first().waitFor()
    assert.equal(await reader.locator('[data-verification="needs_review"]').count() > 0, true, 'the reading view keeps the downgrade')
    const flaggedClaim = reader.locator('article[data-verification="needs_review"]').filter({ hasText: '98765' }).first()
    assert.ok((await flaggedClaim.innerText()).includes('待核实'), 'the wrong number is visibly pending review')

    const pair = reader.locator('article[data-claim-id]').filter({ hasText: '结论存在争议' }).first()
    const buttons = pair.getByRole('button', { name: /查看引用原文/ })
    assert.equal(await buttons.count(), 2)
    await buttons.filter({ hasText: '[2]' }).click()
    const context = pair.locator('details.citation-context')
    await context.locator('blockquote').filter({ hasText: 'BRAVO' }).waitFor({ state: 'attached' })
    if (!(await context.evaluate(element => element.open))) await context.locator('summary').click()
    await context.locator('blockquote').filter({ hasText: 'BRAVO' }).waitFor({ state: 'visible' })
    assert.ok((await context.innerText()).includes('乙站记录'), 'the second citation opens the second paper')

    await app.evaluate(({ BrowserWindow }, directory) => {
      BrowserWindow.getAllWindows()[0].webContents.session.on('will-download', (_, item) => {
        item.setSavePath(directory + '/mainline.html')
      })
    }, area)
    await reader.getByRole('button', { name: '深读', exact: true }).click()
    await reader.getByRole('button', { name: '导出离线 HTML', exact: true }).click()
    await reader.getByText(/已导出 .*html/).waitFor({ timeout: 20_000 })
    const file = path.join(area, 'mainline.html')
    let offline = ''
    for (let attempt = 0; attempt < 100 && !offline; attempt++) {
      try { offline = await readFile(file, 'utf8') } catch { await new Promise(resolve => setTimeout(resolve, 100)) }
    }
    assert.ok(offline.includes('深度：deep'), 'the offline page keeps the chosen depth')
    assert.ok(offline.includes('98765'), 'the offline page carries the same claim')
    assert.ok(offline.includes('data-verification="needs_review"'), 'the offline page carries the verification state')

    // 3. Personal modification: save an edit with an explicit preference.
    await reader.getByRole('button', { name: '返回作品', exact: true }).click()
    await editor.getByRole('button', { name: '编辑此节', exact: true }).first().click()
    const body = editor.getByLabel('章节正文', { exact: true })
    await body.fill('个人修订：先把判断写在前面。' + await body.inputValue())
    await editor.getByLabel('修改意图', { exact: true }).selectOption('preference')
    await editor.getByRole('button', { name: '保存此节', exact: true }).click()
    await editor.getByText(/已保存为第 2 版/).waitFor()
    await close()

    // 4. Reopen: the personal revision and its text are the head.
    page = await launch()
    await page.getByTitle(bookName, { exact: true }).click()
    await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
    await page.getByRole('button', { name: `打开研究报告 ${title}`, exact: true }).click()
    const reopened = page.getByRole('dialog', { name: '结构化作品', exact: true })
    const historyToggle = reopened.locator('.artifact-history .artifact-history-toggle')
    assert.equal(await historyToggle.getAttribute('aria-expanded'), 'false', 'reopening the editor starts with history collapsed')
    await historyToggle.click()
    await reopened.getByRole('button', { name: '第 2 版 人工修订', exact: true }).waitFor()
    assert.ok((await reopened.locator('.artifact-sections').innerText()).includes('个人修订：先把判断写在前面。'), 'the personal edit survives the restart')
  } finally {
    await provider.close()
  }
} finally {
  try { await close() } finally { await rm(area, { recursive: true, force: true }) }
}
