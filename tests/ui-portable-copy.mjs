// T21-A desktop evidence: preview the portable manifest, copy the notebook
// into this workspace as a new one, re-resolve the report's citation, and see
// both the honest status and the fact that the two notebooks edit independently.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '复制清单验收'
const reportMarkdown = `## 核心结论

样本浓度为 42 mM。[1]

## 对照

样本 B 为 7 mM。[2]
`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const provider = await mockProvider({ reply: () => reportMarkdown })
const area = await mkdtemp(path.join(tmpdir(), 'on-portable-copy-ui-'))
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
    await call('POST', '/api/providers', { name: '复制模型', kind: 'openai', base_url: provider.base_url, chat_model: 'copy-model', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '样本 A 的测量值是 42 mM。' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '样本 B 的测量值是 7 mM。' })
    await call('POST', '/api/notes', { notebook_id: book.id, title: '原始笔记', content: '原文的观察记录。' })
    await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: '浓度比较' })
  } finally { await seed.cleanup() }

  const page = await launch()
  const notebookTabs = page.locator('.notebook-nav-item').filter({ hasText: bookName })
  await notebookTabs.first().click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()

  // The manifest previews what travels and what stays behind.
  await page.getByRole('button', { name: '复制清单', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '可复制清单', exact: true })
  await dialog.getByTestId('portable-counts').waitFor()
  const counts = await dialog.getByTestId('portable-counts').innerText()
  assert.match(counts, /资料 2/)
  assert.match(counts, /作品修订 1/)
  assert.match(counts, /证据 2/)
  const items = await dialog.getByRole('list', { name: '清单条目' }).innerText()
  assert.match(items, /资料[\s\S]*论文甲/)
  assert.match(items, /作品修订[\s\S]*浓度比较/)
  await dialog.getByText('不会携带的内容', { exact: true }).click()
  const omitted = await dialog.locator('details').innerText()
  assert.match(omitted, /原件字节/)
  assert.match(omitted, /模型连接与密钥/)
  assert.match(omitted, /向量索引/)

  // Copy: a second notebook with the same name appears and becomes active.
  await dialog.getByRole('button', { name: '复制到本工作区', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  for (let i = 0; i < 60 && await notebookTabs.count() < 2; i++) await delay(100)
  assert.equal(await notebookTabs.count(), 2, 'the copy is a second notebook')
  for (let i = 0; i < 60 && await page.locator('.notebook-nav-item.active').filter({ hasText: bookName }).count() !== 1; i++) await delay(100)
  assert.equal(await page.locator('.notebook-nav-item.active').filter({ hasText: bookName }).count(), 1, 'the copy opens as a new notebook')

  // The copied report resolves its citation against the same parse.
  await page.getByRole('button', { name: /浓度比较/ }).first().click()
  const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
  await editor.getByRole('button', { name: '核对引用', exact: true }).first().click()
  const resolution = editor.locator('[data-testid^="resolve-"]').first()
  await resolution.waitFor()
  assert.match(await resolution.innerText(), /当前原文与报告快照一致/)
  assert.match(await resolution.innerText(), /报告当时的解析仍可读/)

  // The current text moves behind the app's back (a rebuilt parse, simulated at
  // the store the way a refresh would leave it). The next check returns the
  // snapshot and says so; the changed text never appears as the citation.
  const changed = '样本 A 的测量值改成了 99 mM。'
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE chunks SET content=?, content_hash=? WHERE content LIKE ?').run(changed, sha256(changed), '%42 mM%')
    db.prepare("UPDATE sources SET content=? WHERE title='论文甲'").run(changed)
  } finally { db.close() }
  await editor.getByRole('button', { name: '核对引用', exact: true }).first().click()
  for (let i = 0; i < 60 && !(await resolution.innerText()).includes('只看报告保存的快照'); i++) await delay(100)
  assert.match(await resolution.innerText(), /只看报告保存的快照/)
  assert.match(await resolution.innerText(), /当前原文与报告快照不同/)
  assert.ok(!(await editor.innerText()).includes('99 mM'), 'the changed text must not appear as the citation')
  await editor.getByRole('button', { name: '关闭', exact: true }).click()

  // The copy's note opens with the original text; editing it must not touch the
  // original notebook's own note.
  await page.getByRole('region', { name: '工作室' }).locator('.note-card').filter({ hasText: '原始笔记' }).click()
  const noteDialog = page.getByRole('dialog', { name: '编辑笔记', exact: true })
  await noteDialog.getByLabel('笔记正文').waitFor()
  assert.equal(await noteDialog.getByLabel('笔记正文').inputValue(), '原文的观察记录。')
  await noteDialog.getByLabel('笔记正文').fill('副本自己的结论。')
  await noteDialog.getByRole('button', { name: '保存笔记', exact: true }).click()
  await noteDialog.waitFor({ state: 'hidden' })
  const notes = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    const rows = notes.prepare("SELECT content FROM notes WHERE title='原始笔记' ORDER BY content").all()
    assert.deepEqual(rows.map(row => row.content).sort(), ['原文的观察记录。', '副本自己的结论。'].sort(), 'each notebook keeps its own note')
  } finally { notes.close() }
} finally {
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS portable copy: manifest preview, independent copy, honest citation resolution')
