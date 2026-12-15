// T21-A desktop evidence: preview the portable manifest, copy the notebook
// into this workspace as a new one, re-resolve the report's citation, and see
// both the honest status and the fact that the two notebooks edit independently.
// T23 adds the personal-progress disclosure: share mode withholds it, migration
// names it, and a note edited after the preview forces a re-preview.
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
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const require = createRequire(import.meta.url)
const bookName = '复制清单验收'
const reportMarkdown = `## 核心结论

样本浓度为 42 mM。[1]

## 对照

样本 B 为 7 mM。[2]
`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const wrongMarker = 'T23-UI-错因-滑动标记'

const provider = await mockProvider({ reply: body => {
  const system = String(body.messages[0]?.content || '')
  if (system.startsWith('Quiz generation.')) {
    const evidence = JSON.parse(body.messages.at(-1).content).evidence
    const cite = quote => ({ ref: evidence.find(item => item.excerpt.includes(quote)).ref, quote })
    return JSON.stringify({ questions: [
      { kind: 'single_choice', prompt: '样本 A 的测量值是多少？', hint: '查看样本记录。', options: ['42 mM', '7 mM'],
        correct_option_indexes: [0], explanation: '样本 A 为 42 mM。', citations: [cite('42 mM')] },
      { kind: 'single_choice', prompt: '样本 B 的测量值是多少？', hint: '对照两份记录。', options: ['42 mM', '7 mM'],
        correct_option_indexes: [1], explanation: '样本 B 为 7 mM。', citations: [cite('7 mM')] },
      { kind: 'single_choice', prompt: '42 mM 属于哪个样本？', hint: '看测量记录的开头。', options: ['样本 A', '样本 B'],
        correct_option_indexes: [0], explanation: '样本 A 的测量值是 42 mM。', citations: [cite('42 mM')] },
    ] })
  }
  return reportMarkdown
} })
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
    const model = await call('POST', '/api/providers', { name: '复制模型', kind: 'openai', base_url: provider.base_url, chat_model: 'copy-model', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    const first = await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '样本 A 的测量值是 42 mM。' })
    const second = await call('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '样本 B 的测量值是 7 mM。' })
    await call('POST', '/api/notes', { notebook_id: book.id, title: '原始笔记', content: '原文的观察记录。' })
    await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: '浓度比较' })
    // T23: a real submitted attempt with one help step and one 错因 note.
    const quiz = await publishedStudioJob(call, `/api/notebooks/${book.id}/quizzes`,
      { title: '复制清单小测', source_ids: [first.id, second.id], kinds: ['single_choice'], question_count: 3, provider_id: model.id }, 'quiz', 1)
    const attempts = `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`
    const attempt = await call('POST', attempts, {})
    const [question] = attempt.questions
    await call('POST', `${attempts}/${attempt.id}/help`, { question_id: question.id, kind: 'hint' })
    const graded = await call('POST', `${attempts}/${attempt.id}/submit`, { base_version: attempt.version,
      answers: attempt.questions.map(item => ({ question_id: item.id, selected_ids: [item.options[0].id] })) })
    const [wrong] = graded.result.feedback.filter(row => !row.correct)
    assert.ok(wrong, 'the fixture submits at least one wrong answer')
    await call('PUT', `/api/notebooks/${book.id}/wrong-answers/${attempt.id}/questions/${wrong.question_id}/note`, { note: wrongMarker })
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

  // T23: share is the default and explicitly withholds the personal progress.
  assert.equal(await dialog.getByTestId('mode-share').isChecked(), true, 'share is the default mode')
  const withheld = await dialog.getByTestId('portable-personal-withheld').innerText()
  assert.match(withheld, /错因笔记 1/)
  assert.match(withheld, /作答 1/)
  assert.match(withheld, /迁移模式/)

  // T23: migration previews the note item by item; then the note is edited
  // behind the preview's back and confirming must show the updated manifest
  // before anything is imported.
  await dialog.getByTestId('mode-migration').check()
  const personalItem = dialog.getByTestId('personal-item-wrong_answer_note')
  await personalItem.waitFor()
  const beforeEdit = await personalItem.locator('code').innerText()
  const noteDb = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    const row = noteDb.prepare("SELECT key FROM app_settings WHERE key LIKE 'quiz.error_note.v1:%'").get()
    assert.ok(row, 'the seeded 错因 note lives in app_settings')
    noteDb.prepare('UPDATE app_settings SET value=? WHERE key=?')
      .run(JSON.stringify({ note: `${wrongMarker}-已编辑`, updated_at: new Date().toISOString() }), row.key)
  } finally { noteDb.close() }
  await dialog.getByRole('button', { name: '复制到本工作区', exact: true }).click()
  await dialog.getByTestId('portable-stale').waitFor()
  assert.equal(await notebookTabs.count(), 1, 'a stale preview never imports silently')
  const afterEdit = await personalItem.locator('code').innerText()
  assert.notEqual(afterEdit, beforeEdit, 'the dialog shows the updated manifest')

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
console.log('PASS portable copy: manifest preview with personal disclosure and mode choice, stale-preview re-check, independent copy, honest citation resolution')
