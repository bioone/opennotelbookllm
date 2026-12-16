// R3-T18 follow-up (joint R4-T13): the second citation of one sentence must
// open its own source. The reader resolves by the exact combination of article
// revision, claim and evidence id — never by the claim alone — and a late
// response from an earlier click must not overwrite the newer snapshot.
//
// This test boots the real Electron shell over a temporary workspace:
//   1. [2] opens 乙站记录 with the BRAVO marker;
//   2. [2]→[1]→[2] opens 甲站记录, then 乙站记录 again, each with its own text;
//   3. a delayed [2] response that lands after [1] does not replace [1].
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = 'R3-T18 引用切换'
const title = '两站测量与边界'
const answer = '## 设备记录\n甲乙两站分别给出了测量结果。[1][2]\n'
const alpha = '甲站独有标记 ALPHA。延迟 42 ms。只测了一台设备，不能外推。'
const bravo = '乙站独有标记 BRAVO。延迟 73 ms。只测了一台设备，不能外推。'
const area = await mkdtemp(path.join(tmpdir(), 'on-r3-t18-citation-'))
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
      await call('POST', '/api/providers', { name: 'citation-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'citation-fixture', is_default: true })
      const book = await call('POST', '/api/notebooks', { name: bookName })
      const first = await call('POST', '/api/sources', { notebook_id: book.id, title: '甲站记录', kind: 'text', content: alpha })
      const second = await call('POST', '/api/sources', { notebook_id: book.id, title: '乙站记录', kind: 'text', content: bravo })
      await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title, source_ids: [first.id, second.id] })
    } finally { await seed.cleanup() }

    const page = await launch()
    await page.getByTitle(bookName, { exact: true }).click()
    await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
    await page.getByRole('button', { name: `打开研究报告 ${title}`, exact: true }).click()
    const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
    await editor.getByRole('button', { name: '学习阅读', exact: true }).click()
    const reader = editor.getByTestId('article-reader')
    const pair = reader.locator('article[data-claim-id]').filter({ hasText: '甲乙两站' }).first()
    await pair.waitFor()

    const buttons = pair.getByRole('button', { name: /查看引用原文/ })
    assert.equal(await buttons.count(), 2, 'the sentence exposes both citations')
    const firstButton = buttons.filter({ hasText: '[1]' })
    const secondButton = buttons.filter({ hasText: '[2]' })
    assert.match(await firstButton.getAttribute('aria-label'), /甲站记录/, 'the name carries the paper title and the number')
    assert.match(await secondButton.getAttribute('aria-label'), /乙站记录/)

    const context = () => pair.locator('details.citation-context')
    const shownText = () => context().evaluate(element => element.textContent ?? '')
    const clickCitation = async (button, token) => {
      await button.click()
      const block = context().locator('blockquote').filter({ hasText: token })
      await block.waitFor({ state: 'attached' })
      if (!(await context().evaluate(element => element.open))) {
        await context().locator('summary').click()
      }
      await block.waitFor({ state: 'visible' })
    }

    // 1. The second citation opens the second source, not the first.
    await clickCitation(secondButton, 'BRAVO')
    assert.ok((await shownText()).includes('乙站记录'), 'the disclosure names the second source')
    assert.ok((await context().locator('blockquote').innerText()).includes('BRAVO'))

    // 2. [2] → [1] → [2]: each click opens its own snapshot.
    await clickCitation(firstButton, 'ALPHA')
    assert.ok(!(await shownText()).includes('BRAVO'), 'the first citation does not keep the second snapshot')
    await clickCitation(secondButton, 'BRAVO')
    await clickCitation(firstButton, 'ALPHA')

    // 3. A late response from an earlier click must not overwrite the newer
    // snapshot. The desktop bridge reaches the core through the main process,
    // so the first resolve is held there: [1] completes while the held [2] is
    // still in flight, and the late [2] response must be ignored.
    await app.evaluate(() => {
      const original = globalThis.fetch
      globalThis.__r3t18Resolve = { paths: [], holdNext: 0 }
      globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url ?? String(input)
        if (/\/evidence\/[^/]+\/resolve$/.test(url)) {
          globalThis.__r3t18Resolve.paths.push(url)
          if (globalThis.__r3t18Resolve.holdNext) {
            const delay = globalThis.__r3t18Resolve.holdNext
            globalThis.__r3t18Resolve.holdNext = 0
            await new Promise(resolve => setTimeout(resolve, delay))
          }
        }
        return original(input, init)
      }
    })
    await app.evaluate(() => { globalThis.__r3t18Resolve.holdNext = 800 })
    await secondButton.click()
    await firstButton.click()
    await context().locator('blockquote').filter({ hasText: 'ALPHA' }).waitFor({ state: 'attached' })
    await page.waitForTimeout(1400)
    const state = await app.evaluate(() => ({ paths: globalThis.__r3t18Resolve.paths }))
    assert.ok(state.paths.length >= 2, `both clicks must reach the core: ${JSON.stringify(state.paths)}`)
    assert.notEqual(state.paths[0], state.paths[1], 'the two clicks resolve different evidence rows')
    assert.ok((await shownText()).includes('ALPHA'), 'a late earlier response never replaces the newer snapshot')
  } finally {
    await provider.close()
  }
} finally {
  try { await app?.close() } finally { await rm(area, { recursive: true, force: true }) }
}
