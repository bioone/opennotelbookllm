// The wrong-answer loop through the real Electron app: answer wrongly, submit,
// open the book, resolve the citation back to the source, record a note, start a
// labeled re-practice, answer again, and prove restart persistence without a
// second collection of the same (attempt, question).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const require = createRequire(import.meta.url)
const notebookName = '林地观测错题'
const quizName = '观测错题小测'
const sourceTitle = '东岸观测记录'
const sourceText = '值班记录分为两项。清晨取样点在东岸。记录员测量了风速和气温。现场指示牌将林间路线命名为银杏小径。'
const wrongPrompt = '清晨的取样点在哪里？'
const wrongHint = '请回想记录中的方向。'
const wrongExplanation = '日志把清晨的取样地点记作东岸。'
const evidenceQuote = '值班记录分为两项。'
const noteText = '方向看反了，先找“东岸”二字。'
const items = [
  { kind: 'single_choice', prompt: wrongPrompt, hint: wrongHint,
    options: ['东岸', '西岸', '南岸'], correct_option_indexes: [0],
    explanation: wrongExplanation, quote: evidenceQuote },
  { kind: 'multiple_choice', prompt: '记录员测量了哪两项？', hint: '请回想两种天气读数。',
    options: ['风速', '气温', '雨量'], correct_option_indexes: [0, 1],
    explanation: '观测项目只有风速和气温两项。', quote: '记录员测量了风速和气温。' },
  { kind: 'fill_blank', prompt: '指示牌上的林间路线名为 ____。', hint: '请回想路牌上的四字名称。',
    options: [], accepted_answers: ['银杏小径', '银杏径'],
    explanation: '指示牌记录的路线名称是银杏小径。', quote: '现场指示牌将林间路线命名为银杏小径。' },
]
const area = await mkdtemp(path.join(tmpdir(), 'on-quiz-wrong-'))
const dataDir = path.join(area, 'workspace')
let app
const provider = await mockProvider({ reply(body) {
  const prompt = JSON.parse(body.messages.at(-1).content)
  assert.equal(prompt.title, quizName)
  return JSON.stringify({ questions: items.map(({ quote, ...item }) => {
    const ref = prompt.evidence.find(entry => entry.title === sourceTitle && entry.excerpt.includes(quote))
    assert.ok(ref, 'the model request contains the cited source text')
    return { ...item, citations: [{ ref: ref.ref, quote }] }
  }) })
} })

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(12_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(notebookName, { exact: true }).click()
  return page
}

try {
  const seed = await startCore(dataDir)
  let book, quiz
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: notebookName })
    const model = await request('POST', '/api/providers', { kind: 'openai', name: '本机错题测试', base_url: provider.base_url,
      chat_model: 'wrong-fixture', is_default: true })
    const source = await request('POST', '/api/sources', { notebook_id: book.id, title: sourceTitle, content: sourceText, kind: 'text' })
    quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
      title: quizName, source_ids: [source.id], kinds: items.map(item => item.kind),
      question_count: 3, provider_id: model.id,
    }, 'quiz', 1)
  } finally { await seed.cleanup() }

  let page = await launch()
  const call = (method, route) => page.evaluate(([verb, url]) => window.notebook.request(verb, url), [method, route])
  const base = `/api/notebooks/${book.id}/quizzes`
  const quizPath = `${base}/${quiz.id}`
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '测验', exact: true })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const group = prompt => dialog().getByRole('group', { name: prompt, exact: true })
  const bookPanel = () => dialog().getByRole('region', { name: '错题本' })
  const entry = (prompt = wrongPrompt) => bookPanel().getByRole('article', { name: '错题：' + prompt, exact: true })
  const submit = async () => { await button(dialog(), '交卷').click() }

  await button(studio(), '打开测验 ' + quizName).click()
  await button(dialog(), '开始作答').click()
  await group(wrongPrompt).waitFor()
  const dom = await dialog().textContent()
  assert.ok(!dom.includes(wrongExplanation), 'the worked reasoning is not rendered before submission')
  assert.equal(await button(group(wrongPrompt), '查看关键证据').count(), 0, 'the evidence step is not offered before the hint')

  // Progressive order: hint, then the key evidence, each recorded through the
  // one help route before its content appears.
  await button(group(wrongPrompt), '显示提示').click()
  await group(wrongPrompt).getByText(wrongHint, { exact: true }).waitFor()
  await button(group(wrongPrompt), '查看关键证据').click()
  await group(wrongPrompt).getByText(evidenceQuote, { exact: true }).waitFor()
  assert.ok(!(await dialog().textContent()).includes(wrongExplanation), 'the evidence step does not leak the reasoning')
  assert.equal(await button(group(wrongPrompt), '查看解题思路').count(), 1)

  // One wrong single choice, the other two correct, then submit.
  await group(wrongPrompt).getByRole('radio', { name: '西岸', exact: true }).check()
  for (const name of ['风速', '气温']) await group('记录员测量了哪两项？').getByRole('checkbox', { name, exact: true }).check()
  await group('指示牌上的林间路线名为 ____。').getByRole('textbox', { name: '填空答案' }).fill('银杏小径')
  await submit()
  await dialog().getByText(/得分\s*2\s*\/\s*3/).waitFor()
  const firstView = await call('GET', quizPath)
  const firstAttemptId = firstView.attempts.find(item => item.status === 'submitted').id

  // The wrong-answer book: prompt, original answer, correct answer, explanation
  // and a citation that opens the original source.
  await button(dialog(), '错题本').click()
  await bookPanel().waitFor()
  const row = entry()
  await row.getByText(wrongPrompt, { exact: true }).waitFor()
  await row.getByText('西岸', { exact: true }).waitFor()
  await row.getByText('东岸', { exact: true }).waitFor()
  await row.getByText(wrongExplanation, { exact: true }).waitFor()
  await row.getByText('待独立通过', { exact: true }).waitFor()
  await button(row, '再练一次').waitFor()
  await row.getByRole('button', { name: `核对错题引用 1 ${sourceTitle}`, exact: true }).click()
  const snapshot = row.getByRole('region', { name: '题目引用快照' })
  await snapshot.getByText(evidenceQuote, { exact: true }).waitFor()
  await button(snapshot, '打开当前原文').click()
  const reader = page.getByRole('dialog', { name: sourceTitle, exact: true })
  await reader.getByText(sourceText, { exact: true }).waitFor()
  await button(reader, '返回测验').click()
  await row.getByText('待独立通过', { exact: true }).waitFor()

  // The user records the cause. It persists and never rewrites the answers.
  const noteBox = row.getByRole('textbox', { name: '错题备注' })
  await noteBox.fill(noteText)
  await button(row, '保存备注').click()
  await bookPanel().getByText('备注已保存。', { exact: true }).waitFor()
  assert.equal(await noteBox.inputValue(), noteText)

  // 再练一次 starts a clearly-labeled attempt focused on the collected question
  // and keeps the original attempt untouched.
  await button(row, '再练一次').click()
  await dialog().getByText('错题再练 · 重点 1 题', { exact: true }).waitFor()
  await group(wrongPrompt).waitFor()
  await group(wrongPrompt).getByText('错题再练重点', { exact: true }).waitFor()
  const practiceOverview = await call('GET', quizPath)
  const practice = practiceOverview.attempts.find(item => item.status === 'answering')
  const originalAnswers = (await call('GET', `${quizPath}/attempts/${firstAttemptId}`)).answers
  await group(wrongPrompt).getByRole('radio', { name: '西岸', exact: true }).check()
  for (const name of ['风速', '气温']) await group('记录员测量了哪两项？').getByRole('checkbox', { name, exact: true }).check()
  await group('指示牌上的林间路线名为 ____。').getByRole('textbox', { name: '填空答案' }).fill('银杏小径')
  await submit()
  await dialog().getByText(/得分\s*2\s*\/\s*3/).waitFor()

  // A second incorrect answer is its own entry: two rows for this question, the
  // first keeps its note and original answer.
  await button(dialog(), '错题本').click()
  await bookPanel().waitFor()
  // The book is a read-time projection: wait for the second entry before
  // counting so the assertion describes a loaded panel, not a mid-fetch one.
  await bookPanel().getByRole('article').nth(1).waitFor()
  assert.equal(await bookPanel().getByRole('article').count(), 2, 'each wrong attempt is collected once')
  const graded = await call('GET', `/api/notebooks/${book.id}/wrong-answers`)
  assert.equal(graded.entries.length, 2)
  assert.deepEqual(graded.entries.map(item => item.attempt_id).sort(), [firstAttemptId, practice.id].sort())
  assert.equal(graded.entries.filter(item => item.note === noteText).length, 1)
  assert.equal(graded.entries.filter(item => item.original_answer.text === '西岸').length, 2)
  assert.ok(graded.entries.every(item => item.resolution.state === 'unresolved'))
  assert.equal(await bookPanel().getByRole('textbox', { name: '错题备注' }).first().inputValue(), '', 'the newest entry has no note yet')
  assert.equal(await bookPanel().getByRole('textbox', { name: '错题备注' }).last().inputValue(), noteText)
  assert.deepEqual((await call('GET', `${quizPath}/attempts/${firstAttemptId}`)).answers, originalAnswers)

  // Restart: the book, the note and the collected set survive, unchanged.
  await app.close()
  app = undefined
  page = await launch()
  await button(studio(), '打开测验 ' + quizName).click()
  await button(dialog(), '错题本').click()
  await bookPanel().waitFor()
  await bookPanel().getByRole('article').nth(1).waitFor()
  assert.equal(await bookPanel().getByRole('article').count(), 2)
  assert.equal(await bookPanel().getByRole('textbox', { name: '错题备注' }).last().inputValue(), noteText)
  assert.equal(await bookPanel().getByRole('textbox', { name: '错题备注' }).first().inputValue(), '')
  const reopened = await call('GET', `/api/notebooks/${book.id}/wrong-answers`)
  assert.equal(reopened.entries.length, 2)

  // An independent pass resolves both rows; no self-rating is involved.
  await button(entry().first(), '再练一次').click()
  await dialog().getByText('错题再练 · 重点 1 题', { exact: true }).waitFor()
  await group(wrongPrompt).getByRole('radio', { name: '东岸', exact: true }).check()
  for (const name of ['风速', '气温']) await group('记录员测量了哪两项？').getByRole('checkbox', { name, exact: true }).check()
  await group('指示牌上的林间路线名为 ____。').getByRole('textbox', { name: '填空答案' }).fill('银杏小径')
  await submit()
  await dialog().getByText(/得分\s*3\s*\/\s*3/).waitFor()
  await button(dialog(), '错题本').click()
  await bookPanel().waitFor()
  await bookPanel().getByText('已独立通过', { exact: true }).nth(1).waitFor()
  assert.equal(await bookPanel().getByText('已独立通过', { exact: true }).count(), 2)
  await bookPanel().getByRole('article').nth(1).waitFor()
  assert.equal(await bookPanel().getByRole('article').count(), 2, 'resolving never removes or duplicates a collected error')
  const final = await call('GET', `/api/notebooks/${book.id}/wrong-answers`)
  assert.ok(final.entries.every(item => item.resolution.state === 'resolved_independent'))
  assert.equal(final.entries.filter(item => item.note === noteText).length, 1)
  assert.equal(provider.calls.filter(item => item.path.endsWith('/chat/completions')).length, 1)
  console.log('PASS answered wrongly through the real UI, saw the wrong-answer book with original/correct answer, explanation and citation return, recorded a persisted note, re-practiced the collected question in a labeled attempt, collected each mistake once across a restart, and resolved only on an independent pass')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts())
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
