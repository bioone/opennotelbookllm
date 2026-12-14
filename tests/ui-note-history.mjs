// T09-D desktop evidence: a person opens a note's version history, restores an
// older revision (the server appends instead of rewriting), and exports the note
// as a standalone Markdown file through the native download path.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const bookName = '笔记历史验收'
const noteTitle = '版本笔记'
const v1 = '第一版正文：校准要求是零点核对。'
const v2 = '第二版正文：校准要求改为正午核对。'
const v3 = '第三版正文：补充单位说明。'
const area = await mkdtemp(path.join(tmpdir(), 'on-note-history-ui-'))
const dataDir = path.join(area, 'workspace')
const templateTitle = '延迟的分析结果'
const releaseAnalysis = Promise.withResolvers()
const provider = await mockProvider({ reply: async () => {
  await releaseAnalysis.promise
  return '应当保留的分析结论。[1]'
} })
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
  let noteId, bookId
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    const note = await call('POST', '/api/notes', { notebook_id: book.id, title: noteTitle, content: v1 })
    noteId = note.id
    bookId = book.id
    await call('PATCH', `/api/notes/${note.id}`, { content: v2 })
    await call('PATCH', `/api/notes/${note.id}`, { content: v3 })
    const source = await call('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '校准资料', content: v1 })
    const session = await call('POST', '/api/sessions', { notebook_id: book.id, title: '导入的旧对话' })
    await call('POST', `/api/sessions/${session.id}/imported-turns`, {
      question: '校准要求？', answer: '这是一条历史回答。', source_titles: [source.title],
    })
    await call('POST', '/api/providers', { name: '版本回归', kind: 'openai', base_url: provider.base_url,
      chat_model: 'note-history-fixture', is_default: true })
    await call('POST', '/api/transformations', { name: 'delayed-note', title: templateTitle, prompt: '汇总校准要求。' })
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
  const cancel = () => dialog.getByRole('button', { name: '取消', exact: true }).click()
  const save = () => dialog.getByRole('button', { name: '保存笔记', exact: true }).click()
  const body = dialog.getByLabel('笔记正文')
  const readNote = () => page.evaluate(id => window.notebook.request('GET', `/api/notes/${id}`), noteId)
  const workspace = () => page.evaluate(id => window.notebook.request('GET', `/api/notebooks/${id}/workspace`), bookId)
  const studio = page.getByRole('region', { name: '工作室' })

  // Matching a legacy turn by source title preserves a link, not verification.
  const imported = page.locator('article.message.assistant').filter({ hasText: '这是一条历史回答' })
  await imported.locator('.citation-chip').waitFor()
  assert.equal(await imported.getByTestId('answer-outcome').getAttribute('data-kind'), 'legacy_unverified')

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

  // No reload: restored content must already be visible in the workspace.
  await cancel()
  // Trigger an unrelated App render without transferring keyboard focus.
  const inline = imported.getByRole('button', { name: /查看引用 1：校准资料/ })
  await inline.focus()
  const theme = page.locator('.theme-toggle')
  const previousTheme = await theme.getAttribute('aria-label')
  await theme.evaluate(button => button.click())
  await page.waitForFunction(previous => document.querySelector('.theme-toggle')?.getAttribute('aria-label') !== previous, previousTheme)
  assert.ok(await inline.evaluate(button => button === document.activeElement), 'the citation button kept keyboard focus')
  await openNote()
  assert.equal(await body.inputValue(), v1)
  await cancel()

  // A real pending transformation completes while the user is editing a
  // different note. Verify both persisted bodies, not just the visible draft.
  const template = studio.locator('.transformation-card').filter({ hasText: templateTitle })
  await template.click()
  await template.getByText('正在分析所选资料…').waitFor()
  await openNote()
  const draft = '尚未提交的手工编辑'
  await body.fill(draft)
  releaseAnalysis.resolve()
  await studio.locator('.note-card').filter({ hasText: templateTitle }).waitFor()
  assert.equal(await body.inputValue(), draft)
  await save()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal((await readNote()).content, draft)
  assert.match((await workspace()).notes.find(item => item.title === templateTitle).content, /应当保留的分析结论/)

  // A concurrent edit must invalidate this base but leave the draft available.
  await openNote()
  await body.fill('旧版本上的编辑')
  const latest = '另一窗口保存的新版本'
  await page.evaluate(({ id, content }) => window.notebook.request('PATCH', `/api/notes/${id}`, { content }), { id: noteId, content: latest })
  await save()
  await dialog.getByRole('alert').filter({ hasText: '笔记已有新版本' }).waitFor()
  assert.equal(await body.inputValue(), '旧版本上的编辑')
  assert.equal((await readNote()).content, latest)
  await cancel()
  await openNote()
  assert.equal(await body.inputValue(), latest)
  await cancel()

  // Inject only a subsequent workspace read failure. The write and its receipt
  // still traverse the real preload, desktop bridge, core and database.
  await app.evaluate((_electron, entry) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
    const request = CoreProcess.prototype.request
    CoreProcess.prototype.request = function (method, url, ...args) {
      if (method === 'GET' && url.endsWith('/workspace')) throw new Error('测试：无法刷新工作区')
      return request.call(this, method, url, ...args)
    }
    globalThis.restoreNoteTest = () => { CoreProcess.prototype.request = request }
  }, path.join(root, 'apps/desktop/electron/main.cjs'))
  const uniqueTitle = '刷新失败仍仅创建一份'
  try {
    await studio.locator('.notes-title').getByRole('button', { name: '新建', exact: true }).click()
    const create = page.getByRole('dialog', { name: '记录一个发现', exact: true })
    await create.getByPlaceholder('笔记标题').fill(uniqueTitle)
    await create.getByLabel('笔记正文').fill('已提交的正文')
    await create.getByRole('button', { name: '保存笔记', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '笔记已保存。 工作区刷新失败' }).waitFor()
    await create.waitFor({ state: 'hidden' })
    assert.equal(await studio.locator('.note-card').filter({ hasText: uniqueTitle }).count(), 1)
  } finally {
    await app.evaluate(() => { globalThis.restoreNoteTest(); delete globalThis.restoreNoteTest })
  }
  assert.equal((await workspace()).notes.filter(item => item.title === uniqueTitle).length, 1)
} finally {
  releaseAnalysis.resolve()
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS note history: legacy evidence, append-restore, export, draft isolation, conflicts and refresh failure')
