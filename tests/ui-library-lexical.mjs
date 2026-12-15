// R3-T12 phase 2: the search panel must show the lexical index phases next to
// the vector rebuild, including a failure and a cancellation, without leaving
// the raw-text search path known to work. Standalone Electron run:
//   npm run build:web && node tests/ui-library-lexical.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { DatabaseSync } from 'node:sqlite'
import { binary, electronEnv, root } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-library-lexical-ui-'))
const dataDir = path.join(area, 'workspace')
let app

async function waitForText(locator, expected, timeout = 20_000) {
  const started = Date.now()
  let seen = ''
  while (Date.now() - started < timeout) {
    seen = await locator.innerText().catch(() => '')
    if (seen.trim() === expected) return
    await delay(200)
  }
  assert.fail(`waiting for "${expected}", last value was "${seen}"`)
}

try {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow()
  page.setDefaultTimeout(20_000)
  await page.waitForURL('notebook://app/index.html')

  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  const cell = name => page.getByRole('region', { name: '全库搜索', exact: true })
    .getByRole('group', { name: '词法索引状态', exact: true })
    .locator('dl > div', { hasText: name }).locator('dd')
  try {
    // The trigger makes the next maintenance batch fail deterministically:
    // the panel must report that failure, never readiness, while a text query
    // still answers from the live scan.
    db.exec("CREATE TRIGGER hold_lexical_panel BEFORE INSERT ON lexical_terms BEGIN SELECT RAISE(ABORT,'panel hold'); END;")
    const seeded = await page.evaluate(async () => {
      const request = (method, path, body) => window.notebook.request(method, path, body)
      const book = await request('POST', '/api/notebooks', { name: '词法状态验收' })
      const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '状态资料', content: 'panel_status_marker 原始正文。' })
      const searched = await request('POST', '/api/search', { query: 'panel_status_marker', mode: 'text', explain: true })
      return { source, path: searched.receipt.lexical.path, fallback: searched.receipt.lexical.fallback, total: searched.total_count }
    })
    assert.ok(seeded.source.id)
    assert.equal(seeded.path, 'scan', 'the raw-text path must answer while maintenance fails')
    assert.equal(seeded.fallback, 'maintenance_failed')
    assert.equal(seeded.total, 1)

    await page.reload()
    await page.getByRole('button', { name: '全库搜索', exact: true }).click({ timeout: 5000 })
    const status = page.getByRole('region', { name: '全库搜索', exact: true })
      .getByRole('group', { name: '词法索引状态', exact: true })
    await status.waitFor()
    for (const label of ['原文可读', '可检索（词法）', '索引就绪', '失败原因', '是否在维护'])
      await status.getByText(label, { exact: true }).waitFor()
    await waitForText(cell('原文可读'), '是')
    await waitForText(cell('可检索（词法）'), '是（回退原文扫描）')
    await waitForText(cell('索引就绪'), '否')
    for (let waited = 0; waited < 20_000; waited += 200) {
      if (/词法索引维护失败/.test(await cell('失败原因').innerText().catch(() => ''))) break
      await delay(200)
    }
    assert.match(await cell('失败原因').innerText(), /词法索引维护失败/)
    await waitForText(cell('是否在维护'), '是')

    // The panel's own cancellation control stops the pass and reports why.
    await status.getByRole('button', { name: '取消词法索引维护', exact: true }).click()
    await waitForText(cell('失败原因'), '用户取消了词法索引维护')
    assert.equal((await cell('索引就绪').innerText()).trim(), '否')
    assert.equal((await cell('是否在维护').innerText()).trim(), '是')
    db.exec('DROP TRIGGER hold_lexical_panel')
  } finally { db.close() }

  // An explicit search resumes from the durable queue; once drained the panel
  // shows the ready state again.
  await page.evaluate(() => window.notebook.request('POST', '/api/search', { query: 'panel_status_marker', mode: 'text' }))
  await waitForText(cell('索引就绪'), '是')
  await waitForText(cell('原文可读'), '是')
  await waitForText(cell('可检索（词法）'), '是')
  await waitForText(cell('失败原因'), '无')
  await waitForText(cell('是否在维护'), '否')
  console.log('PASS lexical index phases, failure reason, cancellation and ready state in the vector-index panel')
} finally {
  try { await app?.close() } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
