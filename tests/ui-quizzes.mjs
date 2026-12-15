import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const notebookName = '林地观测练习'
const quizName = '观测日志小测'
const originalFocus = '沿岸的取样地点'
const revisedFocus = '林间路线与观测项目'
const sourceA = '东岸观测记录'
const sourceB = '林地路径记录'
const sourceAText = '值班记录分为两项。清晨取样点在东岸。记录员测量了风速和气温。'
const sourceBText = '观察员在十二点抵达。现场指示牌将林间路线命名为银杏小径。'
const items = [
  { kind: 'single_choice', prompt: '清晨的取样点在哪里？', hint: '请回想记录中的方向。',
    options: ['东岸', '西岸', '南岸'], correct_option_indexes: [0],
    explanation: '日志把清晨的取样地点记作东岸。', source: sourceA, quote: '清晨取样点在东岸。' },
  { kind: 'multiple_choice', prompt: '记录员测量了哪两项？', hint: '请回想两种天气读数。',
    options: ['风速', '气温', '雨量'], correct_option_indexes: [0, 1],
    explanation: '观测项目只有风速和气温两项。', source: sourceA, quote: '记录员测量了风速和气温。' },
  { kind: 'fill_blank', prompt: '指示牌上的林间路线名为 ____。', hint: '请回想路牌上的四字名称。',
    options: [], accepted_answers: ['银杏小径', '银杏径'],
    explanation: '指示牌记录的路线名称是银杏小径。', source: sourceB, quote: '现场指示牌将林间路线命名为银杏小径。' },
]
const explanations = items.map(item => item.explanation)
const secrets = [...explanations, ...items.map(item => item.quote), '银杏径']
const area = await mkdtemp(path.join(tmpdir(), 'on-quiz-ui-'))
const dataDir = path.join(area, 'workspace')
let app
let generations = 0
const revisedQuestion = '清晨从哪个方位的岸边取得样本？'
const provider = await mockProvider({ reply(body) {
  const prompt = JSON.parse(body.messages.at(-1).content)
  assert.equal(prompt.title, quizName)
  assert.equal(prompt.question_count, 3)
  assert.deepEqual([...prompt.kinds].sort(), items.map(item => item.kind).sort())
  generations++
  return JSON.stringify({ questions: items.map(({ source, quote, ...item }) => {
    const ref = prompt.evidence.find(entry => entry.title === source && entry.excerpt.includes(quote))
    assert.ok(ref, 'the actual model request must contain the source of each question: ' + source)
    return { ...item, prompt: generations > 1 && item.kind === 'single_choice' ? revisedQuestion : item.prompt,
      citations: [{ ref: ref.ref, quote }] }
  }) })
} })

function assertUnsubmitted(dto) {
  assert.equal(dto.status, 'answering')
  const keys = new Set(['correct', 'correct_option_indexes', 'correct_option_ids', 'accepted_answers', 'explanation', 'citations', 'result', 'feedback'])
  const visit = value => {
    if (value === null || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      assert.ok(!keys.has(key), 'answering DTO leaked ' + key)
      visit(item)
    }
  }
  visit(dto)
  for (const secret of secrets) assert.ok(!JSON.stringify(dto).includes(secret), 'active attempt leaked ' + secret)
}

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
  let book, model, firstSource
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: notebookName })
    model = await request('POST', '/api/providers', { kind: 'openai', name: '本机出题测试', base_url: provider.base_url,
      chat_model: 'quiz-fixture', is_default: true })
    firstSource = await request('POST', '/api/sources', { notebook_id: book.id, title: sourceA, content: sourceAText, kind: 'text' })
    await request('POST', '/api/sources', { notebook_id: book.id, title: sourceB, content: sourceBText, kind: 'text' })
  } finally { await seed.cleanup() }
  let page = await launch()
  const call = (method, route) => page.evaluate(([verb, url]) => window.notebook.request(verb, url), [method, route])
  const base = '/api/notebooks/' + book.id + '/quizzes'
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '测验', exact: true })
  const group = i => dialog().getByRole('group', { name: items[i].prompt, exact: true })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const openQuiz = () => button(studio(), '打开测验 ' + quizName).click()
  const history = () => dialog().getByRole('region', { name: '作答记录' })
  const firstResult = () => button(history(), '查看第 1 次作答').click()
  const resultScore = () => dialog().getByText(/得分\s*2\s*\/\s*3/)
  const evidence = () => dialog().getByRole('region', { name: '题目引用快照' })
  const verifyWrong = () => group(0).getByRole('button', { name: /^核对引用 .*东岸观测记录$/ }).click()

  await button(studio(), '新建测验').click()
  await dialog().getByRole('textbox', { name: '测验标题' }).fill(quizName)
  await dialog().getByRole('textbox', { name: '出题重点' }).fill(originalFocus)
  await dialog().getByRole('combobox', { name: '出题模型' }).selectOption(model.id)
  await dialog().getByRole('spinbutton', { name: '题目数量' }).fill('3')
  for (const name of [sourceA, sourceB]) await dialog().getByRole('checkbox', { name, exact: true }).check()
  for (const name of ['单选题', '多选题', '填空题']) assert.ok(await dialog().getByRole('checkbox', { name, exact: true }).isChecked())
  await button(dialog(), '生成测验').click()
  const coverage = () => dialog().getByTestId('studio-coverage')
  await coverage().locator('summary').click({ timeout: 20_000 })
  assert.ok((await coverage().getByTestId('coverage-focus').innerText()).includes(originalFocus))
  await button(dialog(), '开始作答').click({ timeout: 20_000 })
  await group(0).waitFor()
  assert.equal(await coverage().count(), 0, 'the selection report must not appear in an active attempt')
  const [quiz] = await call('GET', base)
  const quizPath = base + '/' + quiz.id
  const [firstAttempt] = (await call('GET', quizPath)).attempts
  const attemptPath = quizPath + '/attempts/' + firstAttempt.id
  const opening = await call('GET', attemptPath)
  assertUnsubmitted(opening)
  const dom = await dialog().textContent()
  for (const secret of [...secrets, '银杏小径']) assert.ok(!dom.includes(secret), 'answering UI leaked ' + secret)
  assert.equal(await group(0).getByText(items[0].hint, { exact: true }).count(), 0)
  const beforeHelp = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try { assert.equal(beforeHelp.prepare('SELECT COUNT(*) AS n FROM quiz_attempt_help').get().n, 0, 'nothing is recorded before the user asks for help') }
  finally { beforeHelp.close() }
  await button(group(0), '显示提示').click()
  await group(0).getByText(items[0].hint, { exact: true }).waitFor()
  // The hint may only appear after the server recorded the help event; a
  // locally-revealed hint would leave this table empty.
  const helpDb = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const rows = helpDb.prepare('SELECT question_id,kind FROM quiz_attempt_help').all()
    assert.equal(rows.length, 1, 'showing the hint records exactly one help event')
    assert.equal(rows[0].kind, 'hint')
    assert.equal(rows[0].question_id, opening.questions[0].id, 'the help event names the question it belongs to')
  } finally { helpDb.close() }
  // Select exactly one wrong option and answer the other two correctly.
  await group(0).getByRole('radio', { name: '西岸', exact: true }).check()
  for (const name of ['风速', '气温']) await group(1).getByRole('checkbox', { name, exact: true }).check()
  await group(2).getByRole('textbox', { name: '填空答案' }).fill('银杏小径')
  await button(dialog(), '保存进度').click()
  await page.waitForFunction(async url => (await window.notebook.request('GET', url)).answered === 3, attemptPath)
  assertUnsubmitted(await call('GET', attemptPath))

  // Exercise the actual process and SQLite restart, not just React state.
  await app.close()
  app = undefined
  page = await launch()
  await openQuiz()
  await button(dialog(), '继续作答').click()
  assert.ok(await group(0).getByRole('radio', { name: '西岸', exact: true }).isChecked())
  for (const name of ['风速', '气温']) assert.ok(await group(1).getByRole('checkbox', { name, exact: true }).isChecked())
  assert.ok(!await group(1).getByRole('checkbox', { name: '雨量', exact: true }).isChecked())
  assert.equal(await group(2).getByRole('textbox', { name: '填空答案' }).inputValue(), '银杏小径')
  assertUnsubmitted(await call('GET', attemptPath))
  await button(dialog(), '交卷').click()
  await resultScore().waitFor()
  for (const [i, explanation] of explanations.entries()) await group(i).getByText(explanation, { exact: true }).waitFor()
  const graded = await call('GET', attemptPath)
  assert.equal(graded.status, 'submitted')
  const scores = new Map(graded.result.feedback.map(feedback => [feedback.question_id, feedback.correct]))
  for (const question of graded.questions) assert.equal(scores.get(question.id), question.prompt !== items[0].prompt)
  const wrongFeedback = group(0).getByRole('region', { name: '答题反馈' })
  await wrongFeedback.getByText('错误', { exact: true }).waitFor()
  await wrongFeedback.getByText('东岸', { exact: true }).waitFor()
  await verifyWrong()
  await evidence().getByText(items[0].quote, { exact: true }).waitFor()
  await button(evidence(), '打开当前原文').click()
  const reader = page.getByRole('dialog', { name: sourceA, exact: true })
  await reader.locator('.reader-chunk.highlighted').getByText(sourceAText, { exact: true }).waitFor()
  await button(reader, '返回测验').click()
  await resultScore().waitFor()

  await app.close()
  app = undefined
  page = await launch()
  await openQuiz()
  await firstResult()
  await resultScore().waitFor()
  await button(dialog(), '重新测验').click()
  await button(group(0), '显示提示').waitFor()
  const overview = await call('GET', quizPath)
  assert.equal(overview.attempts.length, 2)
  const retake = overview.attempts.find(a => a.id !== firstAttempt.id)
  const active = await call('GET', quizPath + '/attempts/' + retake.id)
  assertUnsubmitted(active)
  assert.equal(active.answered, 0)
  assert.ok(!await group(0).getByRole('radio', { name: '西岸', exact: true }).isChecked())
  assert.deepEqual((await call('GET', attemptPath)).result, graded.result)
  assert.equal(provider.calls.filter(c => c.path.endsWith('/chat/completions')).length, 1)
  await button(dialog(), '返回测验概览').click()
  await button(dialog(), '重新出题').click()
  const focusInput = dialog().getByRole('textbox', { name: '出题重点' })
  assert.equal(await focusInput.inputValue(), originalFocus)
  await focusInput.fill(revisedFocus)
  await dialog().getByRole('combobox', { name: '出题模型' }).selectOption(model.id)
  for (const name of [sourceA, sourceB]) await dialog().getByRole('checkbox', { name, exact: true }).check()
  await button(dialog(), '生成新版本').click()
  await dialog().getByText('第 2 版 · 3 题', { exact: true }).waitFor()
  await coverage().locator('summary').click()
  assert.ok((await coverage().getByTestId('coverage-focus').innerText()).includes(revisedFocus))
  await button(dialog(), '开始作答').click()
  await dialog().getByRole('group', { name: revisedQuestion, exact: true }).waitFor()
  assert.equal(await group(0).count(), 0)
  // A revision gets fresh questions. The first attempt keeps the graded
  // version, including its old wording and the evidence behind the feedback.
  await call('DELETE', '/api/notebooks/' + book.id + '/sources/' + firstSource.id)
  await button(dialog(), '返回测验概览').click()
  await firstResult()
  await resultScore().waitFor()
  await group(0).getByText(items[0].explanation, { exact: true }).waitFor()
  assert.deepEqual((await call('GET', attemptPath)).result, graded.result)
  await verifyWrong()
  await evidence().getByText('资料已不在当前笔记本中', { exact: true }).waitFor()
  await evidence().getByText(items[0].quote, { exact: true }).waitFor()
  assert.equal(await button(evidence(), '打开当前原文').count(), 0)
  assert.equal(provider.calls.filter(c => c.path.endsWith('/chat/completions')).length, 2)
  console.log('PASS answered three quiz types without premature feedback, scored 2/3 across restarts, followed the original citation, retook and regenerated independently, and kept the old grade and quote after unlinking')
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
