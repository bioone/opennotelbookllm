// phase-3 task-lessons UI: the learning overview's learning-goals panel grows a
// prerequisite editor, an ordered personalized path with reasons, and a
// continue-learning entry that opens the exact cited target. Two objectives are
// created through the real UI, linked as prerequisite -> dependent, the path is
// read from the server projection, the graph survives a restart, an edge removal
// recomputes the path, and the next step opens the linked quiz.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const require = createRequire(import.meta.url)
const notebookName = '学习路径工作区'
const quizName = '响应时间路径测验'
const prerequisiteTitle = '先修目标 A'
const dependentTitle = '后续目标 B'
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const items = [
  { kind: 'single_choice', prompt: '干燥条件下的读数是多少？', hint: '先辨认实验条件。',
    options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0],
    explanation: '干燥条件对应记录 A。', quote: dryQuote },
  { kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两组的条件。',
    options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'], correct_option_indexes: [0, 1],
    explanation: '两组记录分别说明了干燥与湿润。', quote: wetQuote },
  { kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B。',
    options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组。', quote: wetQuote },
]

const area = await mkdtemp(path.join(tmpdir(), 'on-learning-path-ui-'))
const dataDir = path.join(area, 'workspace')
let app

const provider = await mockProvider({ reply(body) {
  assert(body.messages[0].content.startsWith('Quiz generation.'), 'unexpected provider request')
  const prompt = JSON.parse(body.messages.at(-1).content)
  const cite = quote => {
    const item = prompt.evidence.find(ref => ref.excerpt.includes(quote))
    assert.ok(item, 'source excerpt absent from the actual model request: ' + quote)
    return { ref: item.ref, quote }
  }
  return JSON.stringify({ questions: items.map(({ quote, ...item }) => ({ ...item, citations: [cite(quote)] })) })
} })

function correctAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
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
  let book, quiz, attempt
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: notebookName })
    const model = await request('POST', '/api/providers', { name: '路径 UI 测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'learning-path-ui-fixture', is_default: true })
    const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
    const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
    quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
      title: quizName, source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: model.id,
    }, 'quiz', 1)
    attempt = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    const graded = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}/submit`,
      { base_version: attempt.version, answers: correctAnswers(attempt) })
    assert.equal(graded.status, 'submitted')
  } finally { await seed.cleanup() }

  let page = await launch()
  const call = (method, url, body) => page.evaluate(([verb, route, payload]) => window.notebook
    .request(verb, route, payload)
    .then(data => ({ ok: true, data }), error => ({ ok: false, message: error.message })), [method, url, body])
  const must = async (method, url, body) => {
    const result = await call(method, url, body)
    assert.ok(result.ok, `${method} ${url} failed: ${result.message}`)
    return result.data
  }
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '学习概览', exact: true })
  const goals = () => dialog().getByRole('region', { name: '学习目标', exact: true })
  const pathRegion = () => goals().getByRole('region', { name: '学习路径', exact: true })
  const edgeList = () => pathRegion().getByRole('list', { name: '先修关系列表', exact: true })
  const orderList = () => pathRegion().getByRole('list', { name: '推荐学习顺序', exact: true })
  const continueRegion = () => pathRegion().getByRole('region', { name: '继续学习', exact: true })
  const objectiveBase = `/api/notebooks/${book.id}/learning-objectives`
  const stepIds = () => orderList().getByRole('listitem').evaluateAll(rows => rows.map(row => row.getAttribute('data-objective-id')))

  async function openPanel() {
    await studio().getByRole('button', { name: '新建学习概览', exact: true }).click()
    await goals().waitFor()
    await pathRegion().waitFor()
  }

  await openPanel()

  // Create the two knowledge points through the real UI.
  for (const title of [prerequisiteTitle, dependentTitle]) {
    await goals().getByLabel('目标标题').fill(title)
    await goals().getByRole('button', { name: '创建学习目标', exact: true }).click()
    await goals().getByRole('region', { name: '学习目标详情', exact: true }).getByText(title, { exact: true }).waitFor()
  }
  const objectives = await must('GET', objectiveBase)
  const first = objectives.find(item => item.title === prerequisiteTitle)
  const second = objectives.find(item => item.title === dependentTitle)
  assert.ok(first && second && first.id !== second.id)

  // Link dependent -> prerequisite and read the ordered path with its reasons.
  await pathRegion().getByLabel('后续目标', { exact: true }).selectOption(second.id)
  await pathRegion().getByLabel('先修目标', { exact: true }).selectOption(first.id)
  await pathRegion().getByRole('button', { name: '添加先修关系', exact: true }).click()
  const edgeRow = edgeList().getByRole('listitem')
  await edgeRow.waitFor()
  assert.equal(await edgeRow.count(), 1)
  assert.equal(await edgeRow.getAttribute('data-dependent-id'), second.id)
  assert.equal(await edgeRow.getAttribute('data-prerequisite-id'), first.id)
  assert.ok((await edgeRow.innerText()).includes(prerequisiteTitle))
  await page.waitForFunction(id => {
    const rows = [...document.querySelectorAll('[aria-label="推荐学习顺序"] li')]
    return rows.length === 2 && rows[0].getAttribute('data-objective-id') === id
  }, first.id)
  assert.deepEqual(await stepIds(), [first.id, second.id], 'the prerequisite is ordered before its dependent')
  const firstStep = orderList().locator(`li[data-objective-id="${first.id}"]`)
  const secondStep = orderList().locator(`li[data-objective-id="${second.id}"]`)
  assert.ok((await firstStep.getAttribute('data-reasons')).includes('prerequisite'))
  assert.ok((await firstStep.getAttribute('data-reasons')).includes('next'))
  assert.ok((await secondStep.getAttribute('data-reasons')).includes('weak_point'))
  assert.ok((await secondStep.getAttribute('data-reasons')).includes('prerequisite') === false)
  assert.ok((await firstStep.innerText()).includes('先修'), 'the reason code is rendered for reading')
  console.log('PASS created two objectives in the UI, linked a prerequisite, and read the ordered path with reasons')

  // Self edges and cycles are refused by the server; the panel shows the
  // stated reason and leaves the graph unchanged.
  await pathRegion().getByLabel('后续目标', { exact: true }).selectOption(first.id)
  await pathRegion().getByLabel('先修目标', { exact: true }).selectOption(first.id)
  await pathRegion().getByRole('button', { name: '添加先修关系', exact: true }).click()
  await pathRegion().getByRole('alert').getByText('先修关系不能指向目标自己', { exact: true }).waitFor()
  await pathRegion().getByLabel('后续目标', { exact: true }).selectOption(first.id)
  await pathRegion().getByLabel('先修目标', { exact: true }).selectOption(second.id)
  await pathRegion().getByRole('button', { name: '添加先修关系', exact: true }).click()
  await pathRegion().getByRole('alert').getByText('先修关系不能形成循环', { exact: true }).waitFor()
  assert.equal(await edgeList().getByRole('listitem').count(), 1, 'refused edges are never stored')
  assert.deepEqual(await stepIds(), [first.id, second.id], 'refused edges do not change the path')
  console.log('PASS self-edge and cycle refusals are shown in the panel and leave the graph unchanged')

  // Bind a submitted attempt so the path has an executable next step.
  await goals().getByRole('button', { name: `打开学习目标 ${prerequisiteTitle}`, exact: true }).click()
  await goals().getByLabel('选择测验').selectOption(quiz.id)
  await goals().getByLabel('选择作答').selectOption(attempt.id)
  await goals().getByRole('button', { name: '绑定整份作答', exact: true }).click()
  await goals().getByText('已绑定 3 条证据。', { exact: true }).waitFor()
  await page.waitForFunction(id => {
    const found = document.querySelector(`[aria-label="推荐学习顺序"] li[data-objective-id="${id}"]`)
    return !!found && found.getAttribute('data-state') === 'developing'
  }, first.id)
  assert.deepEqual(await stepIds(), [first.id, second.id], 'the prerequisite still leads after evidence is bound')

  // Continue learning opens the exact cited target: the quiz its evidence came from.
  await continueRegion().getByRole('button', { name: '继续学习', exact: true }).click()
  const quizDialog = page.getByRole('dialog', { name: '测验', exact: true })
  await quizDialog.getByRole('heading', { name: quizName }).waitFor()
  console.log('PASS 继续学习 opened the exact quiz the first path step cites')
  await quizDialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await quizDialog.waitFor({ state: 'hidden' })

  // Restart: the opaque relation document and the recomputed path survive.
  await app.close()
  app = undefined
  page = await launch()
  await openPanel()
  await page.waitForFunction(id => {
    const rows = [...document.querySelectorAll('[aria-label="推荐学习顺序"] li')]
    return rows.length === 2 && rows[0].getAttribute('data-objective-id') === id
  }, first.id)
  assert.equal(await edgeList().getByRole('listitem').count(), 1, 'the prerequisite edge survives a restart')
  assert.deepEqual(await stepIds(), [first.id, second.id])
  console.log('PASS restart kept the prerequisite graph and the ordered path')

  // Remove the edge in the UI: the path recomputes from mastery alone, so the
  // not-assessed dependent comes first and no step is a prerequisite any more.
  await edgeList().getByRole('button', { name: `删除先修关系 ${prerequisiteTitle} → ${dependentTitle}`, exact: true }).click()
  await page.waitForFunction(secondId => {
    const rows = [...document.querySelectorAll('[aria-label="推荐学习顺序"] li')]
    return rows.length === 2 && rows[0].getAttribute('data-objective-id') === secondId
  }, second.id)
  assert.equal(await edgeList().getByRole('listitem').count(), 0)
  assert.deepEqual(await stepIds(), [second.id, first.id], 'without the edge the not-assessed dependent leads')
  const removedReasons = await orderList().getByRole('listitem').evaluateAll(rows => rows.map(row => row.getAttribute('data-reasons')))
  assert.ok(removedReasons.every(reasons => !reasons.includes('prerequisite')), 'no step is a prerequisite any more')
  console.log('PASS removing the edge in the UI recomputed the path from mastery alone')

  const aria = await page.ariaSnapshot()
  assert.ok(aria.includes('学习路径'), 'the accessibility tree exposes the path region')
  assert.ok(aria.includes('继续学习'), 'the accessibility tree exposes the continue-learning entry')
  console.log('PASS the prerequisite editor, path and continue-learning entry are exposed in the accessibility tree')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts().catch(() => ''))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
