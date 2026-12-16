import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '郊野记录学习'
const overviewName = '从河岸到山径'
const focus = '沿途怎样辨认观测位置？核对第 10 页的压力阈值。'
const reading = '压力阈值为 731 kPa'
const log = { title: '沿途观测档案', pages: Array.from({ length: 20 }, (_, i) => ({
  page: i + 1, text: `第 ${i + 1} 页。${i === 9 ? reading : ''}${'当日的常规观测记录。'.repeat(75)}`,
})) }
const mapName = '山径核对图'
const deckName = '路标记忆卡'
const quizName = '路线复核测验'
const river = { title: '河岸台账', quote: '甲站每天上午八点读数。', text: '甲站每天上午八点读数。标尺零点与桥面平齐。' }
const trail = { title: '山径名录', quote: '入口标牌写着银杏小径。', text: '入口标牌写着银杏小径。走到木桥后转向东侧。终点设在观景台。' }
const first = { title: '河岸观测', body: '每天的读数取自甲站标尺。', question: '甲站在何时读数？' }
const second = { title: '山径路标', body: '把入口、木桥和终点连起来，沿路线核对三个位置。', question: '怎样用路标确认走到了终点？' }
const area = await mkdtemp(path.join(tmpdir(), 'on-overview-ui-'))
const dataDir = path.join(area, 'workspace')
let app
const provider = await mockProvider({ reply(body) {
  const instruction = body.messages[0].content
  const prompt = JSON.parse(body.messages.at(-1).content)
  const cite = (source, quote = source.quote) => {
    const item = prompt.evidence.find(ref => ref.title === source.title && ref.excerpt.includes(quote))
    assert.ok(item, 'source excerpt absent from the actual model request: ' + quote)
    return { ref: item.ref, quote }
  }
  if (instruction.startsWith('Learning overview generation.')) {
    assert.equal(prompt.chapter_count, 2)
    assert.equal(prompt.focus, focus)
    assert.ok(prompt.evidence.some(entry => entry.page === 10 && entry.excerpt.includes(reading)),
      'the requested page must be present in the actual model input')
    return JSON.stringify({ chapters: [
      { ...first, citations: [cite(river)], recommended: [] },
      { ...second, citations: [cite(trail)], recommended: ['flashcards', 'mind_map', 'quiz'] },
    ] })
  }
  if (instruction.startsWith('Mind map generation.')) {
    return JSON.stringify({ title: '林间路径', summary: '识别路标', citations: [], children: [
      { title: '入口指示牌', summary: '从银杏小径出发', citations: [cite(trail)], children: [] },
    ] })
  }
  assert.ok(instruction.startsWith('Quiz generation.'))
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt: '路线入口叫什么？', hint: '回想入口的牌子。', options: ['银杏小径', '松树小径'],
      correct_option_indexes: [0], explanation: '入口的牌子给出了路线名称。', citations: [cite(trail)] },
    { kind: 'multiple_choice', prompt: '资料提到哪些地标？', hint: '核对出发后的顺序。', options: ['木桥', '观景台', '隧道'],
      correct_option_indexes: [0, 1], explanation: '分别记录了途中与终点。', citations: [cite(trail, '走到木桥后转向东侧。终点设在观景台。')] },
    { kind: 'fill_blank', prompt: '终点设在 ____。', hint: '回想最后一处地点。', options: [],
      accepted_answers: ['观景台'], explanation: '终点有明确的位置记录。', citations: [cite(trail, '终点设在观景台。')] },
  ] })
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
  await page.getByTitle(bookName, { exact: true }).click()
  return page
}

try {
  const seed = await startCore(dataDir)
  let book, providerId, deck
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    const model = await request('POST', '/api/providers', { name: '本机导读测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'overview-fixture', source_chat_context_tokens: 8192, is_default: true })
    providerId = model.id
    const add = source => request('POST', '/api/sources', { notebook_id: book.id, title: source.title, kind: 'text', content: source.text })
    await add(river)
    const source = await add(trail)
    await request('POST', '/api/sources', { notebook_id: book.id, kind: 'pdf', ...log })
    const cards = [
      { prompt: '入口写着什么？', answer: '银杏小径', citation: trail.quote },
      { prompt: '在哪里转向？', answer: '木桥', citation: '走到木桥后转向东侧。' },
      { prompt: '终点在哪里？', answer: '观景台', citation: '终点设在观景台。' },
    ]
    deck = await request('POST', '/api/notebooks/' + book.id + '/learning-decks', {
      title: deckName, cards: cards.map(card => ({ ...card, source_id: source.id })),
    })
    await request('POST', '/api/notebooks/' + book.id + '/mind-maps', { title: mapName, source_ids: [source.id], provider_id: providerId })
  } finally { await seed.cleanup() }

  let page = await launch()
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '学习概览', exact: true })
  const chapter = () => dialog().getByRole('region', { name: '章节内容' })
  const activities = () => dialog().getByRole('region', { name: '章节活动' })
  const embedded = () => dialog().getByRole('region', { name: '当前学习活动' })
  const go = title => button(dialog(), '打开章节 ' + title)
  const closeActivity = async () => {
    await button(dialog(), '收起学习活动').click()
    await embedded().waitFor({ state: 'hidden' })
  }
  const selectExisting = async (kind, title) => {
    await activities().getByRole('combobox', { name: '加入已有' + kind }).selectOption({ label: title })
    await button(activities(), '添加' + kind).click()
    await button(activities(), '打开' + kind + ' ' + title).waitFor()
  }
  const openOverview = () => button(studio(), '打开学习概览 ' + overviewName).click()

  await button(studio(), '新建学习概览').click()
  await dialog().getByLabel('概览标题').fill(overviewName)
  await dialog().getByLabel('学习重点').fill(focus)
  await dialog().getByLabel('章节数量').fill('2')
  await dialog().getByRole('combobox', { name: '生成模型' }).selectOption(providerId)
  for (const source of [river, trail, log]) await dialog().getByRole('checkbox', { name: source.title, exact: true }).check()
  await button(dialog(), '生成学习概览').click()
  await chapter().getByText(first.body, { exact: true }).waitFor({ timeout: 20_000 })
  const coverage = () => dialog().locator('.lo-studio > [data-testid="studio-coverage"]')
  assert.equal(await coverage().getAttribute('data-mode'), 'partial')
  await coverage().locator('summary').click()
  assert.ok((await coverage().getByTestId('coverage-focus').innerText()).includes(focus))
  const sourceRows = coverage().getByTestId('coverage-source')
  assert.equal(await sourceRows.count(), 3)
  for (const source of [river, trail]) {
    assert.match(await sourceRows.filter({ hasText: source.title }).innerText(), /已送出 1\/1 个片段/)
  }
  const selectedPages = await sourceRows.filter({ hasText: log.title }).innerText()
  assert.match(selectedPages, /取自第 .*10.* 页/)
  assert.match(selectedPages, /未送出第 .* 页/)
  assert.match(selectedPages, /仅送出部分正文/)
  await coverage().locator('summary').click()
  await chapter().getByRole('button', { name: /^核对引用 .*河岸台账$/ }).click()
  const snapshot = dialog().getByRole('region', { name: '章节引用快照' })
  await snapshot.getByText(river.quote, { exact: true }).waitFor()
  await button(snapshot, '打开当前原文').click()
  const reader = page.getByRole('dialog', { name: river.title, exact: true })
  await reader.locator('.reader-chunk.highlighted').getByText(river.text, { exact: true }).waitFor()
  await button(reader, '返回学习概览').click()
  await button(chapter(), '标记本章完成').click()
  await button(chapter(), '撤销本章完成').waitFor()
  await go(second.title).click()
  await chapter().getByText(second.body, { exact: true }).waitFor()
  for (const kind of ['学习卡片', '思维导图', '测验']) {
    await activities().getByRole('region', { name: kind, exact: true }).getByText('推荐', { exact: true }).waitFor()
  }

  await selectExisting('学习卡片', deckName)
  await button(activities(), '打开学习卡片 ' + deckName).click()
  await embedded().getByRole('heading', { name: '入口写着什么？', exact: true }).waitFor()
  const draftAnswer = embedded().getByRole('textbox', { name: '当前答案', exact: true })
  const collapse = disabled => embedded().getByRole('button', { name: '收起学习活动', exact: true, disabled })
  assert.equal(await draftAnswer.inputValue(), '银杏小径')
  await draftAnswer.press('End')
  await page.keyboard.type('A')
  await collapse(true).waitFor()
  assert.ok(await button(embedded(), '下一张').isDisabled())
  // Send the second keystroke to the current focus. Relocating the input
  // through a Playwright locator here would hide a focus reset on locking.
  assert.ok(await draftAnswer.evaluate(input => document.activeElement === input))
  await page.keyboard.type('B')
  assert.equal(await draftAnswer.inputValue(), '银杏小径AB')
  await button(embedded(), '撤销未保存的修改').click()
  await collapse(false).waitFor()
  assert.equal(await draftAnswer.inputValue(), '银杏小径')
  assert.ok(await button(embedded(), '下一张').isEnabled())

  // R3-T20 flip practice: the answer must not be readable before the reveal,
  // the reveal is a keyboard-reachable control, and grading stays separate
  // from editing.
  await button(embedded(), '开始翻面练习').click()
  const flip = embedded().getByRole('button', { name: '翻面', exact: true })
  await flip.waitFor()
  assert.equal(await flip.getAttribute('aria-expanded'), 'false')
  assert.equal(await embedded().getByRole('textbox', { name: '当前答案', exact: true }).count(), 0, 'practice hides the editor')
  assert.equal(await embedded().getByText('银杏小径', { exact: true }).count(), 0, 'the answer is absent before the reveal')
  await flip.focus()
  await page.keyboard.press('Enter')
  const reveal = embedded().getByRole('button', { name: '收起答案', exact: true })
  await reveal.waitFor()
  assert.equal(await reveal.getAttribute('aria-expanded'), 'true')
  assert.equal(await reveal.getAttribute('aria-controls'), 'flashcard-answer')
  const answerRegion = embedded().getByRole('region', { name: '卡片答案' })
  await answerRegion.getByText('银杏小径', { exact: true }).waitFor()
  assert.equal(await answerRegion.getByText('银杏小径', { exact: true }).count(), 1, 'only the current face shows')
  assert.equal(await embedded().getByRole('textbox', { name: '当前答案', exact: true }).count(), 0, 'answering stays separate from self-rating')
  // R4-T14: the practice self-rating is explicitly labelled as a self-rating;
  // it never counts as independent evidence.
  await button(embedded(), '记住了（翻面后自评）').click()
  await embedded().getByRole('heading', { name: '在哪里转向？', exact: true }).waitFor()
  assert.equal(await embedded().getByText('银杏小径', { exact: true }).count(), 0, 'the next card starts hidden')
  const reviewEvents = await page.evaluate(id => window.notebook.request('GET', '/api/learning-cards/' + id + '/review-events'), deck.cards[0].id)
  assert.equal(reviewEvents.events.length, 1)
  assert.equal(reviewEvents.events[0].grade, 'known')
  assert.equal(reviewEvents.events[0].card_revision, 1)
  await button(embedded(), '退出练习').click()
  const savedDeck = await page.evaluate(id => window.notebook.request('GET', '/api/learning-decks/' + id), deck.id)
  assert.equal(savedDeck.cards[0].mastery, 'known')
  assert.equal(savedDeck.position, 2)
  // The desktop shows the card's own grading history and can reopen the
  // revision each event rated, not only the current card.
  await button(embedded(), '上一张').click()
  await embedded().getByRole('heading', { name: '入口写着什么？', exact: true }).waitFor()
  await embedded().getByText('评分历史（1 次）', { exact: true }).click()
  const historyRow = embedded().locator('.card-history li').first()
  await historyRow.getByText(/卡片第 1 版/).waitFor()
  await historyRow.getByRole('button', { name: '查看该版本', exact: true }).click()
  await embedded().locator('.card-revision-detail').getByText('银杏小径', { exact: true }).waitFor()
  await button(embedded(), '下一张').click()
  await closeActivity()

  await selectExisting('思维导图', mapName)
  await button(activities(), '打开思维导图 ' + mapName).click()
  await button(embedded(), '选择节点 入口指示牌').click()
  assert.equal(await embedded().getByTestId('studio-coverage').getAttribute('data-mode'), 'complete')
  const nodeDetails = embedded().getByRole('region', { name: '节点详情' })
  await nodeDetails.getByText('从银杏小径出发', { exact: true }).waitFor()
  await button(nodeDetails, '编辑节点标题').click()
  const draftNode = nodeDetails.getByRole('textbox', { name: '节点标题', exact: true })
  await draftNode.waitFor()
  await page.keyboard.press('End')
  await page.keyboard.type('A')
  await collapse(true).waitFor()
  assert.ok(await draftNode.evaluate(input => document.activeElement === input))
  await page.keyboard.type('B')
  assert.equal(await draftNode.inputValue(), '入口指示牌AB')
  await button(nodeDetails, '取消').click()
  await collapse(false).waitFor()
  await nodeDetails.getByRole('heading', { name: '入口指示牌', exact: true }).waitFor()
  await nodeDetails.getByRole('button', { name: /^核对引用 .*山径名录$/ }).click()
  const nodeSnapshot = nodeDetails.getByRole('region', { name: '节点引用快照' })
  await nodeSnapshot.getByText(trail.quote, { exact: true }).waitFor()
  await button(nodeSnapshot, '打开当前原文').click()
  const inlineReader = embedded().getByRole('region', { name: trail.title, exact: true })
  await inlineReader.locator('.reader-chunk.highlighted').getByText(trail.text, { exact: true }).waitFor()
  assert.equal(await page.locator('dialog, [role="dialog"]').count(), 1, 'an embedded citation must use the overview dialog')
  await button(inlineReader, '返回思维导图').click()
  await nodeDetails.getByText('从银杏小径出发', { exact: true }).waitFor()
  assert.equal(await button(embedded(), '选择节点 入口指示牌').getAttribute('aria-pressed'), 'true')
  assert.equal(await go(second.title).getAttribute('aria-current'), 'step')
  await closeActivity()
  await chapter().getByText(second.body, { exact: true }).waitFor()

  // Create the third activity through the embedded real QuizStudio. Its
  // successful save must link the specific quiz back to this chapter.
  await button(activities(), '新建测验').click()
  await embedded().getByLabel('测验标题').fill(quizName)
  await embedded().getByRole('combobox', { name: '出题模型' }).selectOption(providerId)
  await embedded().getByRole('checkbox', { name: trail.title, exact: true }).check()
  await button(embedded(), '生成测验').click()
  await button(activities(), '打开测验 ' + quizName).waitFor({ timeout: 20_000 })
  assert.equal(await embedded().getByTestId('studio-coverage').getAttribute('data-mode'), 'complete')
  await button(embedded(), '开始作答').click()
  const quizQuestion = embedded().getByRole('group', { name: '路线入口叫什么？' })
  await quizQuestion.getByRole('radio', { name: '银杏小径', exact: true }).check()
  await button(embedded(), '保存进度').click()
  await embedded().getByText('进度已保存。', { exact: true }).waitFor()
  await closeActivity()
  assert.equal(await go(second.title).getAttribute('aria-current'), 'step')

  await app.close()
  app = undefined
  page = await launch()
  const composer = page.getByRole('textbox', { name: '向资料提问' })
  const draft = '另一个已写的问题。'
  await composer.fill(draft)
  await openOverview()
  await chapter().getByText(second.body, { exact: true }).waitFor()
  assert.equal(await coverage().getAttribute('data-mode'), 'partial', 'reopening must retain the original scope')
  assert.equal(await go(second.title).getAttribute('aria-current'), 'step')
  for (const [kind, title] of [['学习卡片', deckName], ['思维导图', mapName], ['测验', quizName]]) {
    await button(activities(), '打开' + kind + ' ' + title).waitFor()
  }
  await button(activities(), '移除学习卡片 ' + deckName).click()
  await button(activities(), '打开学习卡片 ' + deckName).waitFor({ state: 'hidden' })
  const retainedDeck = await page.evaluate(id => window.notebook.request('GET', '/api/learning-decks/' + id), deck.id)
  assert.equal(retainedDeck.position, 2)
  assert.equal(retainedDeck.cards[0].mastery, 'known')
  await selectExisting('学习卡片', deckName)
  await button(activities(), '打开测验 ' + quizName).click()
  await button(embedded(), '继续作答').click()
  assert.ok(await embedded().getByRole('radio', { name: '银杏小径', exact: true }).isChecked())
  await closeActivity()
  await go(first.title).click()
  await button(chapter(), '撤销本章完成').waitFor()
  assert.equal(await button(activities(), '打开测验 ' + quizName).count(), 0, 'the saved quiz belongs only to chapter two')
  await go(second.title).click()
  await button(chapter(), '在对话中追问').click()
  await dialog().waitFor({ state: 'hidden' })
  const question = await composer.inputValue()
  assert.ok(question.includes(draft) && question.includes(second.question), question)
  assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 3)
  console.log('PASS protected unsaved card and node edits without losing keyboard focus, returned from single-dialog citations to the selected node and chapter, tracked progress, created a quiz, restored all activities after restart, and drafted the chapter question')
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
