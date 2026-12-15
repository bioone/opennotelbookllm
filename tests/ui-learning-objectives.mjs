// R3-T18 UI audit fix: the learning-goals panel inside the learning overview
// creates versioned objectives, links submitted quiz attempts, shows reading,
// self-assessment, practice and independent evidence apart, and never leaks an
// unsubmitted attempt's answer key, explanation or a future score through the
// API response, DOM, accessibility tree or public events.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const require = createRequire(import.meta.url)
const notebookName = '响应时间学习'
const otherName = '外部笔记本'
const overviewName = '响应时间导读'
const quizName = '响应时间小测'
const objectiveTitle = '掌握响应时间条件'
const revisedTitle = '掌握响应时间条件（二版）'
const foreignTitle = '外部目标标题'
const deckName = '响应时间卡片'
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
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
const secrets = [...items.map(item => item.explanation), ...items.map(item => item.quote), '120 毫秒']

const area = await mkdtemp(path.join(tmpdir(), 'on-objectives-ui-'))
const dataDir = path.join(area, 'workspace')
let app
const provider = await mockProvider({ reply(body) {
  const instruction = body.messages[0].content
  const prompt = JSON.parse(body.messages.at(-1).content)
  const cite = quote => {
    const item = prompt.evidence.find(ref => ref.excerpt.includes(quote))
    assert.ok(item, 'source excerpt absent from the actual model request: ' + quote)
    return { ref: item.ref, quote }
  }
  if (instruction.startsWith('Learning overview generation.')) {
    assert.equal(prompt.chapter_count, 2)
    return JSON.stringify({ chapters: [
      { title: '干燥记录', body: '干燥条件下的中位响应时间记录在 A 组。', question: '干燥与湿润的读数差多少？',
        citations: [cite(dryQuote)], recommended: [] },
      { title: '湿润记录', body: '湿润条件下的中位响应时间记录在 B 组。', question: '哪一组的响应更慢？',
        citations: [cite(wetQuote)], recommended: ['quiz'] },
    ] })
  }
  assert.ok(instruction.startsWith('Quiz generation.'))
  assert.equal(prompt.question_count, 3)
  return JSON.stringify({ questions: items.map(({ quote, ...item }) => ({ ...item, citations: [cite(quote)] })) })
} })

function correctAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id, question.options[1].id] }
    return { question_id: question.id, text: '120 ms' }
  })
}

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
  const text = JSON.stringify(dto)
  for (const secret of secrets) assert.ok(!text.includes(secret), 'answering DTO leaked ' + secret)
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
  let book, other, quiz, attempt, legacy, draft, foreign, foreignAttempt
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: notebookName })
    other = await request('POST', '/api/notebooks', { name: otherName })
    const model = await request('POST', '/api/providers', { name: '本机目标测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'objective-ui-fixture', is_default: true })
    const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
    const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
    const foreignDry = await request('POST', '/api/sources', { notebook_id: other.id, title: '外部干燥记录', kind: 'text', content: `外部资料。${dryQuote}` })
    const foreignWet = await request('POST', '/api/sources', { notebook_id: other.id, title: '外部湿润记录', kind: 'text', content: `外部资料。${wetQuote}` })

    const deck = await request('POST', `/api/notebooks/${book.id}/learning-decks`, { title: deckName, cards: [
      { prompt: '干燥条件的读数？', answer: '80 ms', citation: dryQuote, source_id: dry.id },
      { prompt: '湿润条件的读数？', answer: '120 ms', citation: wetQuote, source_id: wet.id },
      { prompt: '哪一组的中位响应时间为 80 ms？', answer: 'A 组', citation: dryQuote, source_id: dry.id },
    ] })
    const deckDetail = await request('GET', `/api/learning-decks/${deck.id}`)
    await request('PATCH', `/api/learning-decks/${deck.id}/cards/${deckDetail.cards[0].id}`, { mastery: 'known' })

    const overview = await publishedStudioJob(request, `/api/notebooks/${book.id}/learning-overviews`, {
      title: overviewName, focus: '对照干燥与湿润条件', source_ids: [dry.id, wet.id], provider_id: model.id, chapter_count: 2,
    }, 'learning_overview')
    await request('PATCH', `/api/notebooks/${book.id}/learning-overviews/${overview.id}/progress`, {
      base_version: overview.progress.version, chapter_id: overview.chapters[0].id, action: 'complete', completed: true,
    })

    quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
      title: quizName, source_ids: [dry.id, wet.id], kinds: items.map(item => item.kind), question_count: 3, provider_id: model.id,
    }, 'quiz', 1)
    attempt = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    const single = attempt.questions.find(question => question.kind === 'single_choice')
    await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}/help`, { question_id: single.id, kind: 'hint' })
    await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}/submit`, { base_version: attempt.version, answers: correctAnswers(attempt) })

    // An attempt stored before help tracking existed: rewrite the flag the
    // migration leaves behind, exactly like the sibling T18/T19 fixtures.
    const legacyAttempt = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${legacyAttempt.id}/submit`, { base_version: legacyAttempt.version, answers: correctAnswers(legacyAttempt) })
    const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { timeout: 5_000 })
    db.prepare('UPDATE quiz_attempts SET help_tracked=0 WHERE id=?').run(legacyAttempt.id)
    db.close()
    legacy = legacyAttempt

    // The legacy row is submitted, so starting again creates the draft attempt.
    draft = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    await request('PATCH', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${draft.id}`, { base_version: draft.version, answers: correctAnswers(draft).slice(0, 2) })

    foreign = await request('POST', `/api/notebooks/${other.id}/learning-objectives`, { title: foreignTitle })
    const foreignQuiz = await publishedStudioJob(request, `/api/notebooks/${other.id}/quizzes`, {
      title: '外部小测', source_ids: [foreignDry.id, foreignWet.id], kinds: items.map(item => item.kind), question_count: 3, provider_id: model.id,
    }, 'quiz', 1)
    foreignAttempt = await request('POST', `/api/notebooks/${other.id}/quizzes/${foreignQuiz.id}/attempts`, {})
    await request('POST', `/api/notebooks/${other.id}/quizzes/${foreignQuiz.id}/attempts/${foreignAttempt.id}/submit`, { base_version: foreignAttempt.version, answers: correctAnswers(foreignAttempt) })
  } finally { await seed.cleanup() }

  const page = await launch()
  const events = []
  page.on('console', message => events.push('console:' + message.text()))
  page.on('framenavigated', frame => events.push('navigation:' + frame.url()))
  const call = (method, url, body) => page.evaluate(([verb, route, payload]) => window.notebook
    .request(verb, route, payload)
    .then(data => ({ ok: true, data }), error => ({ ok: false, message: error.message })), [method, url, body])
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '学习概览', exact: true })
  const goals = () => dialog().getByRole('region', { name: '学习目标', exact: true })
  const evidence = label => goals().getByRole('region', { name: label, exact: true })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const objectiveBase = `/api/notebooks/${book.id}/learning-objectives`

  await button(studio(), '新建学习概览').click()
  const panel = goals()
  await panel.waitFor()

  // Reading completion comes from learning_overview_progress, self-assessment
  // from learner_state: both stay in their own labelled region.
  await evidence('阅读完成证据').getByText(`${overviewName}：已完成 1 / 2 章`, { exact: true }).waitFor()
  await evidence('自评记录').getByText(`${deckName}：已自评 1 / 3 张`, { exact: true }).waitFor()

  // Create the versioned objective through the real UI.
  await panel.getByLabel('目标标题').fill(objectiveTitle)
  await panel.getByLabel('目标说明').fill('能区分干燥与湿润两种条件。')
  await button(panel, '创建学习目标').click()
  const detail = () => panel.getByRole('region', { name: '学习目标详情', exact: true })
  await detail().getByText(objectiveTitle, { exact: true }).waitFor()
  await detail().getByText('当前第 1 版 · 共 1 个版本', { exact: true }).waitFor()
  const [created] = await call('GET', objectiveBase).then(result => result.data)
  assert.equal(created.title, objectiveTitle)
  assert.equal(created.revision, 1)

  // Link the existing quiz by binding its submitted attempt.
  await panel.getByLabel('选择测验').selectOption(quiz.id)
  await panel.getByLabel('选择作答').selectOption(attempt.id)
  await button(panel, '绑定整份作答').click()
  await panel.getByText('已绑定 3 条证据。', { exact: true }).waitFor()

  const counts = () => panel.getByLabel('证据计数')
  assert.equal((await counts().innerText()).trim(), '共 3 条证据')
  const independent = evidence('独立检验证据').getByRole('listitem')
  const assisted = evidence('提示练习证据').getByRole('listitem')
  assert.equal(await independent.count(), 2)
  assert.equal(await assisted.count(), 1)
  assert.equal(await evidence('未记录帮助的证据').getByRole('listitem').count(), 0)
  assert.equal(await evidence('答题错误证据').getByRole('listitem').count(), 0)
  assert.equal(await assisted.getAttribute('data-kind'), 'assisted')
  assert.equal(await assisted.getAttribute('data-help-seen'), 'true')
  assert.equal(await assisted.getAttribute('data-question-number'), '1')
  assert.equal(await assisted.getAttribute('data-attempt-id'), attempt.id)
  assert.equal(await assisted.getAttribute('data-quiz-revision'), '1')
  assert.equal(await assisted.getAttribute('data-objective-revision'), '1')
  assert.ok((await assisted.innerText()).includes(`原始作答 ${attempt.id}`))
  assert.ok((await assisted.innerText()).includes(`题目修订 第 1 版`))
  assert.ok((await assisted.innerText()).includes('题号 第 1 题'))
  assert.ok((await assisted.innerText()).includes('帮助状态 assisted（已提示）'))
  const numbers = await independent.evaluateAll(rows => rows.map(row => row.getAttribute('data-question-number')).sort())
  assert.deepEqual(numbers, ['2', '3'], 'independent rows keep their question numbers')
  assert.ok(await independent.evaluateAll(rows => rows.every(row => row.getAttribute('data-help-seen') === 'false')))

  // Binding the same valid submission twice must not double any count.
  await button(panel, '绑定整份作答').click()
  await panel.getByText('重复绑定同一份作答不会重复计数，原有证据与统计保持不变。', { exact: true }).waitFor()
  assert.equal((await counts().innerText()).trim(), '共 3 条证据')
  assert.equal(await independent.count(), 2)
  assert.equal(await assisted.count(), 1)

  // Editing the objective keeps old evidence, marks the current basis stale,
  // and leaves the graded attempt untouched.
  await button(panel, '修订目标').click()
  await panel.getByLabel('修订后标题').fill(revisedTitle)
  await button(panel, '保存目标修订').click()
  await detail().getByText('当前第 2 版 · 共 2 个版本', { exact: true }).waitFor()
  assert.equal(await detail().getByText('当前依据已过期', { exact: true }).count(), 3)
  const edited = await call('GET', `${objectiveBase}/${created.id}`).then(result => result.data)
  assert.equal(edited.revision, 2)
  assert.ok(edited.evidence.every(row => row.objective_revision === 1 && row.stale === true))
  assert.equal(edited.revisions.length, 2)
  const graded = await call('GET', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}`).then(result => result.data)
  assert.equal(graded.status, 'submitted')
  assert.equal(graded.correct, 3)

  // A legacy attempt without help records binds as the server's unknown kind;
  // reopening the panel re-reads it and never promotes it to independent.
  await panel.getByLabel('选择作答').selectOption(legacy.id)
  await button(panel, '绑定整份作答').click()
  await panel.getByText('已绑定 3 条证据。', { exact: true }).waitFor()
  const unknown = evidence('未记录帮助的证据').getByRole('listitem')
  assert.equal((await counts().innerText()).trim(), '共 6 条证据')
  assert.equal(await unknown.count(), 3)
  assert.ok(await unknown.evaluateAll(rows => rows.every(row => row.getAttribute('data-kind') === 'unknown')))
  assert.ok(await unknown.evaluateAll(rows => rows.every(row => row.getAttribute('data-help-seen') === 'false')))
  assert.ok(await unknown.evaluateAll((rows, id) => rows.every(row => row.getAttribute('data-attempt-id') === id), legacy.id))
  assert.deepEqual(await unknown.evaluateAll(rows => rows.map(row => row.getAttribute('data-question-number')).sort()), ['1', '2', '3'])
  assert.equal(await unknown.first().getAttribute('data-objective-revision'), '2')
  const legacyQuestion = unknown.filter({ hasText: '题号 第 1 题' })
  assert.equal(await legacyQuestion.count(), 1)
  const legacyRow = await legacyQuestion.innerText()
  assert.ok(legacyRow.includes(`原始作答 ${legacy.id}`))
  assert.ok(legacyRow.includes('题目修订 第 1 版'))
  assert.ok(legacyRow.includes('题号 第 1 题'))
  assert.ok(legacyRow.includes('目标修订 第 2 版'))
  assert.ok(legacyRow.includes('帮助状态 unknown（未知）'))
  assert.ok(legacyRow.includes('作答得分 3 / 3'))
  assert.equal(await unknown.filter({ hasText: '帮助状态 independent' }).count(), 0, 'a legacy attempt is never called independent')
  await button(dialog(), '关闭窗口').click()
  await button(studio(), '新建学习概览').click()
  await panel.getByRole('button', { name: `打开学习目标 ${revisedTitle}`, exact: true }).click()
  await panel.getByRole('region', { name: '学习目标详情', exact: true }).getByLabel('证据计数').waitFor()
  const unknownReopened = evidence('未记录帮助的证据').getByRole('listitem')
  assert.equal(await unknownReopened.count(), 3)
  assert.ok(await unknownReopened.evaluateAll(rows => rows.every(row => row.getAttribute('data-kind') === 'unknown')))
  assert.ok(await unknownReopened.evaluateAll(rows => rows.every(row => row.getAttribute('data-help-seen') === 'false')))
  assert.equal(await evidence('独立检验证据').getByRole('listitem').count(), 2)
  assert.equal((await counts().innerText()).trim(), '共 6 条证据')
  console.log('PASS legacy attempt without help records stays server-derived unknown in the UI, shows its attempt, question revision, question number and objective revision anchors, and reopening does not reclassify it as independent')

  // Removing a linked source moves no revision counter; the row keeps its
  // historical anchors and the affected current basis is marked expired.
  const beforeRemoval = await call('GET', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}`).then(result => result.data)
  assert.equal(beforeRemoval.correct, 3)
  await button(dialog(), '关闭窗口').click()
  await page.locator('.source-open').filter({ hasText: '干燥记录' }).hover()
  await page.getByRole('button', { name: '移除资料 干燥记录', exact: true }).click()
  const confirmRemoval = page.getByRole('dialog', { name: '从笔记本移出资料？', exact: true })
  await confirmRemoval.getByRole('button', { name: '确认移出', exact: true }).click()
  await page.locator('.source-open').filter({ hasText: '干燥记录' }).waitFor({ state: 'detached' })
  await button(studio(), '新建学习概览').click()
  await panel.getByRole('button', { name: `打开学习目标 ${revisedTitle}`, exact: true }).click()
  await detail().getByLabel('证据计数').waitFor()
  assert.equal(await detail().getByRole('alert').count(), 0)
  const missingBasis = detail().locator('[data-basis-missing="true"]')
  assert.equal(await missingBasis.count(), 2, 'only rows citing the removed source carry the expired basis')
  assert.deepEqual(await missingBasis.evaluateAll(rows => rows.map(row => row.getAttribute('data-question-number'))), ['1', '1'])
  assert.ok(await missingBasis.evaluateAll(rows => rows.every(row => ['assisted', 'unknown'].includes(row.getAttribute('data-kind')))))
  await missingBasis.first().getByText('当前依据的资料已移除，已过期', { exact: true }).waitFor()
  const unknownAfterRemoval = evidence('未记录帮助的证据').getByRole('listitem')
  assert.equal(await unknownAfterRemoval.count(), 3)
  const unknownFlagged = detail().locator('li[data-kind="unknown"][data-basis-missing="true"]')
  assert.equal(await unknownFlagged.count(), 1)
  const flaggedText = await unknownFlagged.innerText()
  assert.ok(flaggedText.includes(`原始作答 ${legacy.id}`))
  assert.ok(flaggedText.includes('题目修订 第 1 版'))
  assert.ok(flaggedText.includes('目标修订 第 2 版'))
  assert.ok(flaggedText.includes('帮助状态 unknown（未知）'))
  assert.ok(flaggedText.includes('作答得分 3 / 3'))
  const historical = await call('GET', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${attempt.id}`).then(result => result.data)
  assert.equal(historical.status, 'submitted')
  assert.equal(historical.revision, 1)
  assert.equal(historical.correct, 3)
  const objectiveAfterRemoval = await call('GET', `${objectiveBase}/${created.id}`).then(result => result.data)
  assert.equal(objectiveAfterRemoval.revision, 2)
  assert.deepEqual(objectiveAfterRemoval.evidence.filter(item => item.attempt_id === legacy.id).map(item => item.kind), ['unknown', 'unknown', 'unknown'])
  // The server now agrees with the UI: exactly the rows whose question cites
  // the removed source are expired history; the row citing the still-linked
  // source keeps current credit.
  const legacyRows = objectiveAfterRemoval.evidence.filter(item => item.attempt_id === legacy.id)
  assert.equal(legacyRows.filter(item => item.stale === true).length, 1, 'only the question citing the removed source expires')
  assert.equal(legacyRows.filter(item => item.stale === false).length, 2)
  console.log('PASS removing the linked source keeps the historical attempt, original question revision and score visible, marks only the affected current basis expired, and leaves the unknown rows intact')

  // Draft attempt: refused by the server, and nothing about its answer key,
  // explanation or future score appears anywhere public.
  await panel.getByLabel('选择测验').selectOption(quiz.id)
  await panel.getByLabel('选择作答').selectOption(draft.id)
  await button(panel, '绑定整份作答').click()
  await panel.getByRole('alert').getByText('只有已提交的作答可以绑定证据', { exact: true }).waitFor()
  assert.equal((await counts().innerText()).trim(), '共 6 条证据')
  const draftDto = await call('GET', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${draft.id}`).then(result => result.data)
  assertUnsubmitted(draftDto)
  const objectiveDto = await call('GET', `${objectiveBase}/${created.id}`).then(result => result.data)
  const objectiveText = JSON.stringify(objectiveDto)
  for (const key of ['correct_option_ids', 'accepted_answers', 'explanation', 'citations', 'result']) {
    assert.ok(!objectiveText.includes(key), 'objective detail leaked ' + key)
  }
  const dom = await dialog().textContent()
  for (const secret of secrets) assert.ok(!dom.includes(secret), 'overview DOM leaked ' + secret)
  const aria = await page.ariaSnapshot()
  assert.ok(aria.includes('学习目标'), 'the accessibility tree exposes the learning-goals region')
  assert.ok(aria.includes('独立检验证据'), 'the accessibility tree separates independent evidence')
  assert.ok(aria.includes('提示练习证据'), 'the accessibility tree separates practice evidence')
  for (const secret of secrets) assert.ok(!aria.includes(secret), 'accessibility tree leaked ' + secret)
  for (const secret of secrets) assert.ok(!events.join('\n').includes(secret), 'public events leaked ' + secret)

  // Another notebook's objective and attempt are refused and never shown here.
  assert.equal(await dialog().getByText(foreignTitle, { exact: true }).count(), 0)
  const listed = await call('GET', objectiveBase).then(result => result.data)
  assert.ok(!listed.some(item => item.id === foreign.id || item.title === foreignTitle))
  const foreignRead = await call('GET', `${objectiveBase}/${foreign.id}`)
  assert.equal(foreignRead.ok, false)
  const foreignBind = await call('POST', `${objectiveBase}/${created.id}/evidence`, { attempt_id: foreignAttempt.id })
  assert.equal(foreignBind.ok, false)
  assert.ok(!String(foreignBind.message).includes(foreignTitle), 'cross-notebook refusal must not leak the foreign objective')
  for (const secret of secrets) assert.ok(!String(foreignBind.message).includes(secret), 'cross-notebook refusal leaked ' + secret)
  assert.equal((await counts().innerText()).trim(), '共 6 条证据')
  assert.ok((await panel.innerText()).includes(`${revisedTitle}`), 'the local objective stays selected after refusals')

  console.log('PASS created a versioned learning objective in the learning overview, linked a submitted quiz attempt, showed reading/self-assessment/assisted/independent evidence separately with server-derived help state, kept rebinding idempotent, marked stale bases after revision, refused a draft attempt and a cross-notebook attempt without leaking answers, and exposed the panel in the accessibility tree')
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
