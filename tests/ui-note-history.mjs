// T09-D desktop evidence: a person opens a note's version history, restores an
// older revision (the server appends instead of rewriting), and exports the note
// as a standalone Markdown file through the native download path.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const bookName = '笔记历史验收'
const noteTitle = '版本笔记'
const v1 = '第一版正文：校准要求是零点核对。'
const v2 = '第二版正文：校准要求改为正午核对。'
const v3 = '第三版正文：补充单位说明。'
const area = await mkdtemp(path.join(tmpdir(), 'on-note-history-ui-'))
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
  const seed = await startCore(dataDir)
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    const note = await call('POST', '/api/notes', { notebook_id: book.id, title: noteTitle, content: v1 })
    await call('PATCH', `/api/notes/${note.id}`, { content: v2 })
    await call('PATCH', `/api/notes/${note.id}`, { content: v3 })
  } finally { await seed.cleanup() }

  const page = await launch()
  const openNote = async () => {
    await page.getByTitle(bookName, { exact: true }).click()
    await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
    await page.getByRole('region', { name: '工作室' }).locator('.note-card').filter({ hasText: noteTitle }).click()
    await page.getByRole('dialog', { name: '编辑笔记', exact: true }).waitFor()
  }
  await openNote()
  const dialog = page.getByRole('dialog', { name: '编辑笔记', exact: true })

  // The three saved versions are listed newest first, with the current one marked.
  await dialog.getByRole('button', { name: '历史版本', exact: true }).click()
  const history = dialog.locator('.note-history')
  await history.waitFor()
  const items = history.locator('li')
  assert.equal(await items.count(), 3)
  assert.ok((await items.nth(0).innerText()).includes('第 3 版'))
  assert.ok((await items.nth(0).innerText()).includes('当前版本'))
  assert.ok((await items.nth(2).innerText()).includes('第 1 版'))
  assert.ok((await items.nth(2).innerText()).includes(v1))

  // Restoring appends version four with the old body; the editor follows it.
  await items.nth(2).getByRole('button', { name: '恢复此版本', exact: true }).click()
  await items.nth(0).filter({ hasText: '第 4 版' }).waitFor()
  assert.equal(await items.count(), 4)
  assert.ok((await items.nth(0).innerText()).includes('当前版本'))
  assert.ok((await items.nth(0).innerText()).includes(v1))
  assert.equal(await dialog.getByLabel('笔记正文').inputValue(), v1)

  // The standalone file is the note plus its evidence, through the native save.
  const exported = await readElectronDownload(app, dialog.getByRole('button', { name: '导出 Markdown', exact: true }), path.join(area, 'note.md'))
  assert.equal(exported.name, `${noteTitle}.md`)
  const markdown = exported.bytes.toString('utf8')
  assert.ok(markdown.startsWith(`# ${noteTitle}`))
  assert.ok(markdown.includes('<!-- note:revision'))
  assert.ok(markdown.includes(v1))

  // The restore is already persisted: the note reopens with the restored body.
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await page.reload()
  await openNote()
  assert.equal(await page.getByRole('dialog', { name: '编辑笔记', exact: true }).getByLabel('笔记正文').inputValue(), v1)
} finally {
  if (app) await app.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS note history: version list, append-restore and standalone markdown export')
