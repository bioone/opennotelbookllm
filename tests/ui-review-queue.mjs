// R3-T19 UI audit fix: the review-queue explanation inside the learning-goals
// panel shows the server-derived state, next action, due time and reason trace
// unchanged; the 24-hour boundary changes the next action; repeated reads and a
// restart keep one queue item; skip and defer append actions and never mark
// completion.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const require = createRequire(import.meta.url)
const notebookName = '响应时间复习'
const quizName = '响应时间复习测验'
const objectiveTitle = '掌握响应时间条件'
const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const DAY_MS = 24 * 60 * 60 * 1000
// One fixed UTC instant, far enough in the past that the policy due dates land
// in the past and the item stays due across the run.
const T0 = Date.now() - 30 * DAY_MS
const iso = ms => new Date(ms).toISOString()

const area = await mkdtemp(path.join(tmpdir(), 'on-review-queue-ui-'))
const dataDir = path.join(area, 'workspace')
let app
let db

const provider = await mockProvider({ reply(body) {
  const instruction = body.messages[0].content
  const prompt = JSON.parse(body.messages.at(-1).content)
  if (instruction.startsWith('Quiz generation.')) {
    const dry = prompt.evidence.find(item => item.excerpt.includes(dryQuote))
    const wet = prompt.evidence.find(item => item.excerpt.includes(wetQuote))
    assert.ok(dry, 'dry excerpt absent from the actual model request')
    assert.ok(wet, 'wet excerpt absent from the actual model request')
    const dryEvidence = { ref: dry.ref, quote: dryQuote }
    const wetEvidence = { ref: wet.ref, quote: wetQuote }
    return JSON.stringify({ questions: [
      { kind: 'single_choice', prompt: '干燥条件下的读数是多少？', hint: '先辨认实验条件。', options: ['80 ms', '120 ms', '160 ms'], correct_option_indexes: [0], explanation: '干燥对应记录 A。', citations: [dryEvidence] },
      { kind: 'multiple_choice', prompt: '记录描述了哪些实验条件？', hint: '分别查看两个记录。', options: ['A 组为干燥条件', 'B 组为湿润条件', 'A 组为真空条件'], correct_option_indexes: [0, 1], explanation: '两组分别说明干燥与湿润。', citations: [dryEvidence, wetEvidence] },
      { kind: 'fill_blank', prompt: '请填写湿润条件下的读数，含单位。', hint: '查看记录 B。', options: [], accepted_answers: ['120 ms', '120 毫秒'], explanation: '读数取自湿润组。', citations: [wetEvidence] },
    ] })
  }
  throw new Error('unexpected provider request: ' + instruction.slice(0, 60))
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
  let book, quiz, objective
  try {
    const request = seed.core.request.bind(seed.core)
    const model = await request('POST', '/api/providers', { name: '复习队列测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'review-queue-ui-fixture', is_default: true })
    book = await request('POST', '/api/notebooks', { name: notebookName })
    const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
    const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
    quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
      title: quizName, source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: model.id,
    }, 'quiz', 1)
    objective = await request('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: objectiveTitle })
    const first = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    const graded = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${first.id}/submit`,
      { base_version: first.version, answers: correctAnswers(first) })
    assert.equal(graded.status, 'submitted')
    const bound = await request('POST', `/api/notebooks/${book.id}/learning-objectives/${objective.id}/evidence`, { attempt_id: first.id })
    assert.equal(bound.created, 3)
  } finally { await seed.cleanup() }

  // Pin the seeded evidence to the fixed instant while the core is stopped.
  // Decision order follows the attempt submission time, so the fixture pins
  // that field (binding time is no longer the event time).
  db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  db.exec('PRAGMA busy_timeout = 10000')
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id IN (SELECT DISTINCT attempt_id FROM objective_evidence WHERE objective_id=?)')
    .run(iso(T0), objective.id)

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
  const queue = () => dialog().getByRole('region', { name: '复习队列解释', exact: true })
  const item = () => queue().getByRole('listitem').first()
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const quizPath = `/api/notebooks/${book.id}/quizzes/${quiz.id}`
  const objectiveBase = `/api/notebooks/${book.id}/learning-objectives`
  const queueBase = `/api/notebooks/${book.id}/review-queue`
  const readItem = async () => ({
    state: await item().getAttribute('data-state'),
    action: await item().getAttribute('data-next-action'),
    due: await item().getAttribute('data-due'),
    dueAt: Number(await item().getAttribute('data-due-at')),
    policyVersion: Number(await item().getAttribute('data-policy-version')),
    evidenceCount: Number(await item().getAttribute('data-evidence-count')),
  })
  const waitForDecision = (state, action, dueAt) => page.waitForFunction(({ id, wanted, wantedAction, wantedDue }) => {
    const found = document.querySelector(`[data-objective-id="${id}"]`)
    return !!found && found.getAttribute('data-state') === wanted
      && found.getAttribute('data-next-action') === wantedAction && Number(found.getAttribute('data-due-at')) === wantedDue
  }, { id: objective.id, wanted: state, wantedAction: action, wantedDue: dueAt })

  await button(studio(), '新建学习概览').click()
  await queue().waitFor()
  await item().waitFor()

  // Seeded evidence: three independent corrects from one attempt are developing
  // and the panel prints the server fields verbatim.
  assert.equal(await item().getAttribute('data-objective-id'), objective.id)
  assert.equal(await item().getAttribute('data-state'), 'developing')
  assert.equal(await item().getAttribute('data-next-action'), 'independent_check')
  assert.equal(await item().getAttribute('data-due'), 'true')
  assert.equal(Number(await item().getAttribute('data-policy-version')), 1)
  assert.equal(Number(await item().getAttribute('data-due-at')), T0 + 3 * DAY_MS)
  assert.equal(Number(await item().getAttribute('data-evidence-count')), 3)
  const initialText = await item().innerText()
  assert.ok(initialText.includes('状态 developing（发展中）'), initialText)
  assert.ok(initialText.includes('建议动作 independent_check（独立检验）'), initialText)
  assert.match(initialText, /原因 .*独立/, initialText)
  assert.ok(initialText.includes('策略版本 v1'), initialText)
  assert.ok(initialText.includes('依据事件 3 条'), initialText)
  assert.match(initialText, /到期时间 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/, initialText)
  assert.ok(initialText.includes('已到期'), initialText)
  // The row explains its basis: evidence id, attempt, question and kind.
  const basis = item().locator('[data-basis-kind="independent"]')
  assert.equal(await basis.count(), 1, 'the row names the independent evidence basis')
  const basisText = await basis.innerText()
  assert.match(basisText, /证据 [a-f0-9-]{8}/, basisText)
  assert.match(basisText, /作答 [a-f0-9-]{8}/, basisText)
  assert.match(basisText, /题目 [a-f0-9-]{8}/, basisText)
  console.log('PASS the queue row names the evidence id, attempt, question and kind behind the decision')
  console.log('PASS seeded evidence shows the server-derived state, next action, due time and reason trace verbatim')

  // Phase-3 P1 #1: the suggested action runs. independent_check opens the quiz
  // the evidence came from in the existing quiz modal, and a check attempt can
  // actually be started there.
  await button(queue(), `独立检验 ${objectiveTitle}`).click()
  const quizDialog = page.getByRole('dialog', { name: '测验', exact: true })
  await quizDialog.getByRole('heading', { name: quizName }).waitFor()
  await quizDialog.getByRole('button', { name: '重新测验', exact: true }).click()
  await quizDialog.getByRole('button', { name: '交卷', exact: true }).waitFor()
  assert.equal(await quizDialog.getByRole('button', { name: '交卷', exact: true }).isDisabled(), false)
  console.log('PASS independent_check opens the linked quiz and starts a check attempt')
  await quizDialog.getByRole('button', { name: '返回测验概览', exact: true }).click()
  await quizDialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await quizDialog.waitFor({ state: 'hidden' })
  await button(studio(), '新建学习概览').click()
  await queue().waitFor()
  await item().waitFor()

  // A second submitted attempt linked to the objective at t0+23:59:59 is still
  // developing; at exactly t0+24:00:00 the same evidence demonstrates.
  const second = await must('POST', `${quizPath}/attempts`, {})
  const submitted = await must('POST', `${quizPath}/attempts/${second.id}/submit`, { base_version: second.version, answers: correctAnswers(second) })
  assert.equal(submitted.status, 'submitted')
  const rebindSecond = await must('POST', `${objectiveBase}/${objective.id}/evidence`, { attempt_id: second.id })
  assert.equal(rebindSecond.created, 3)
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(T0 + DAY_MS - 1000), second.id)
  await button(queue(), '刷新复习队列').click()
  await waitForDecision('developing', 'independent_check', T0 + DAY_MS - 1000 + 3 * DAY_MS)
  const beforeBoundary = await readItem()
  assert.equal(beforeBoundary.state, 'developing')
  assert.equal(beforeBoundary.action, 'independent_check')

  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(T0 + DAY_MS), second.id)
  await button(queue(), '刷新复习队列').click()
  await waitForDecision('demonstrated', 'review', T0 + DAY_MS + 7 * DAY_MS)
  const demonstrated = await readItem()
  assert.equal(demonstrated.state, 'demonstrated')
  assert.equal(demonstrated.action, 'review')
  assert.equal(demonstrated.dueAt, T0 + DAY_MS + 7 * DAY_MS)
  assert.match(await item().innerText(), /原因 .*24/, 'the demonstrated reason mentions the 24-hour rule')
  console.log('PASS t0+23:59:59 stays developing/independent_check while t0+24:00:00 becomes demonstrated/review')

  // Repeated consumption of the same event: rebinding adds no row, repeated
  // queue reads stay byte-identical, and the panel shows one item.
  const queueBeforeRepeat = await must('GET', queueBase)
  assert.equal(queueBeforeRepeat.items.length, 1)
  assert.equal(queueBeforeRepeat.items[0].evidence_count, 6)
  const repeat = await must('POST', `${objectiveBase}/${objective.id}/evidence`, { attempt_id: second.id })
  assert.equal(repeat.created, 0)
  const queueAfterRepeat = await must('GET', queueBase)
  assert.deepEqual(queueAfterRepeat.items, queueBeforeRepeat.items, 'repeated reads must not duplicate or change the queue')
  assert.equal(queueAfterRepeat.items.length, 1)
  assert.equal(Number(await item().getAttribute('data-evidence-count')), 6)
  assert.equal(await queue().getByRole('listitem').count(), 1)
  console.log('PASS repeated consumption of the same event keeps exactly one queue item with the same evidence count')

  // Skip appends an action and never completes the objective.
  const beforeSkip = await readItem()
  await button(queue(), `跳过 ${objectiveTitle}`).click()
  await dialog().getByText(`${objectiveTitle}：已跳过。跳过只是追加一条动作记录，不会把目标记为完成。`).waitFor()
  const afterSkip = await readItem()
  assert.equal(afterSkip.state, 'demonstrated', 'skip must not change the policy state')
  assert.equal(afterSkip.action, 'review')
  assert.equal(afterSkip.dueAt, beforeSkip.dueAt)
  assert.ok(!(await item().innerText()).includes('完成'), 'skip must not show completion')
  assert.equal(await queue().getByRole('listitem').count(), 1)
  console.log('PASS skip appends an action without marking the objective complete')

  // Defer moves the due time only; the state and the append-only history stay.
  const beforeDefer = await readItem()
  await button(queue(), `延期 24 小时 ${objectiveTitle}`).click()
  await dialog().getByText(`${objectiveTitle}：已延期 24 小时。延期只是追加一条动作记录，不会把目标记为完成。`).waitFor()
  await page.waitForFunction(({ id, dueAt }) => {
    const found = document.querySelector(`[data-objective-id="${id}"]`)
    return !!found && found.getAttribute('data-state') === 'demonstrated' && Number(found.getAttribute('data-due-at')) > dueAt
  }, { id: objective.id, dueAt: beforeDefer.dueAt })
  const afterDefer = await readItem()
  assert.equal(afterDefer.state, 'demonstrated', 'defer must not change the policy state')
  assert.ok(afterDefer.dueAt > beforeDefer.dueAt, 'defer must move the due time')
  assert.ok(!(await item().innerText()).includes('完成'), 'defer must not show completion')
  console.log('PASS defer moves the due time while the state stays demonstrated and never completes')

  // A real restart shows the same single item with the same due time.
  const beforeRestart = await readItem()
  const queueBeforeRestart = await must('GET', queueBase)
  await app.close()
  app = undefined
  page = await launch()
  await button(studio(), '新建学习概览').click()
  await queue().waitFor()
  await waitForDecision('demonstrated', 'review', beforeRestart.dueAt)
  assert.equal(await queue().getByRole('listitem').count(), 1, 'restart must not duplicate the queue item')
  assert.equal(await item().getAttribute('data-objective-id'), objective.id)
  const queueAfterRestart = await must('GET', queueBase)
  assert.equal(queueAfterRestart.items.length, 1)
  assert.equal(queueAfterRestart.items[0].objective_id, objective.id)
  assert.equal(queueAfterRestart.items[0].state, 'demonstrated')
  assert.equal(queueAfterRestart.items[0].due_at, queueBeforeRestart.items[0].due_at, 'the deferred due time survives restart')
  console.log('PASS restart keeps the same single queue item with the same due time, no duplicates')

  // The explanation and both actions are named in the accessibility tree.
  const aria = await page.ariaSnapshot()
  assert.ok(aria.includes('复习队列解释'), 'the accessibility tree exposes the review-queue region')
  assert.ok(aria.includes(`跳过 ${objectiveTitle}`), 'the skip action has an accessible name')
  assert.ok(aria.includes(`延期 24 小时 ${objectiveTitle}`), 'the defer action has an accessible name')
  console.log('PASS the review-queue explanation and its skip/defer actions are exposed in the accessibility tree')

  // Phase-3 P1 #1: review_source opens the source the recorded incorrect
  // evidence came from, at the citation the attempt actually stored.
  const third = await must('POST', `${quizPath}/attempts`, {})
  const wrongAnswers = third.questions.map(question => question.kind === 'fill_blank'
    ? { question_id: question.id, text: '错误的回答' }
    : { question_id: question.id, selected_ids: [question.options.at(-1).id] })
  const wrongGraded = await must('POST', `${quizPath}/attempts/${third.id}/submit`, { base_version: third.version, answers: wrongAnswers })
  assert.equal(wrongGraded.status, 'submitted')
  // Bind exactly the wrong question whose recorded citation is the wet source.
  // All wrong rows of one attempt now share the submission time, so binding a
  // single wrong question keeps the basis (and the source the queue opens)
  // deterministic instead of depending on a random question id.
  const wetQuestion = third.questions.find(question => question.kind === 'fill_blank')
  const reboundWrong = await must('POST', `${objectiveBase}/${objective.id}/evidence`, { attempt_id: third.id, question_ids: [wetQuestion.id] })
  assert.equal(reboundWrong.created, 1, 'the incorrect question binds one evidence row')
  db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(T0 + 2 * DAY_MS), third.id)
  await button(queue(), '刷新复习队列').click()
  await page.waitForFunction(id => {
    const found = document.querySelector(`[data-objective-id="${id}"]`)
    return !!found && found.getAttribute('data-state') === 'needs_practice' && found.getAttribute('data-next-action') === 'review_source'
  }, objective.id)
  assert.ok((await item().innerText()).includes('建议动作 review_source（回原文复习）'))
  await button(queue(), `回原文复习 ${objectiveTitle}`).click()
  const sourceDialog = page.getByRole('dialog', { name: '湿润记录', exact: true })
  await sourceDialog.waitFor()
  assert.ok((await sourceDialog.innerText()).includes(wetQuote), 'the recorded citation is on screen')
  console.log('PASS review_source opens the recorded source at the cited evidence')

  console.log('PASS R3-T19 review-queue UI: verbatim state/action/due/reason with policy version and evidence trace, the 24-hour boundary, unique queue across repeated events and restart, append-only skip/defer')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts().catch(() => ''))
  throw error
} finally {
  try {
    await app?.close()
    db?.close()
  } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
