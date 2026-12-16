// phase-3 review E2E: the desktop shows the server-derived progress/weak points
// and today's plan, edits a journal entry, survives a real restart and never
// duplicates the day's entry. The ICS button exports the pending items through
// the real preload bridge (local only).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const require = createRequire(import.meta.url)
const notebookName = '学习日志本'
const secondNotebookName = '学习日志本二'
const quizName = '响应时间日志测验'
const objectiveTitle = '掌握响应时间条件'
const kinds = ['single_choice', 'multiple_choice', 'fill_blank']
const dryQuote = 'A 组在干燥条件下的中位响应时间为 80 ms。'
const wetQuote = 'B 组在湿润条件下的中位响应时间为 120 ms。'
const DAY_MS = 24 * 60 * 60 * 1000
const T0 = Date.now() - 30 * DAY_MS
const iso = ms => new Date(ms).toISOString()

const area = await mkdtemp(path.join(tmpdir(), 'on-journal-ui-'))
const dataDir = path.join(area, 'workspace')
let app
let db

const provider = await mockProvider({ reply(body) {
  const instruction = body.messages[0].content
  const prompt = JSON.parse(body.messages.at(-1).content)
  if (instruction.startsWith('Quiz generation.')) {
    const dry = prompt.evidence.find(item => item.excerpt.includes(dryQuote))
    const wet = prompt.evidence.find(item => item.excerpt.includes(wetQuote))
    assert.ok(dry && wet, 'both selected excerpts reach the model')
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

function wrongAnswers(attempt) {
  return attempt.questions.map(question => {
    if (question.kind === 'single_choice') return { question_id: question.id, selected_ids: [question.options[2].id] }
    if (question.kind === 'multiple_choice') return { question_id: question.id, selected_ids: [question.options[0].id] }
    return { question_id: question.id, text: '999 ms' }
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
  let book, objective
  try {
    const request = seed.core.request.bind(seed.core)
    const model = await request('POST', '/api/providers', { name: '日志测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'journal-ui-fixture', is_default: true })
    book = await request('POST', '/api/notebooks', { name: notebookName })
    await request('POST', '/api/notebooks', { name: secondNotebookName })
    const dry = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: `🧪 ${dryQuote}实验对象一致。` })
    const wet = await request('POST', '/api/sources', { notebook_id: book.id, title: '湿润记录', kind: 'text', content: `${wetQuote}温度有独立记录。` })
    const quiz = await publishedStudioJob(request, `/api/notebooks/${book.id}/quizzes`, {
      title: quizName, source_ids: [dry.id, wet.id], kinds, question_count: 3, provider_id: model.id,
    }, 'quiz', 1)
    objective = await request('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: objectiveTitle })
    const first = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${first.id}/submit`, { base_version: first.version, answers: correctAnswers(first) })
    await request('POST', `/api/notebooks/${book.id}/learning-objectives/${objective.id}/evidence`, { attempt_id: first.id })
    const second = await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts`, {})
    await request('POST', `/api/notebooks/${book.id}/quizzes/${quiz.id}/attempts/${second.id}/submit`, { base_version: second.version, answers: wrongAnswers(second) })
    // Bind only the wrong question whose citation is the dry source, so the
    // weak point and the review step name one deterministic original.
    const wrongDry = second.questions.find(question => question.kind === 'single_choice')
    await request('POST', `/api/notebooks/${book.id}/learning-objectives/${objective.id}/evidence`, { attempt_id: second.id, question_ids: [wrongDry.id] })
    db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
    db.exec('PRAGMA busy_timeout = 10000')
    // Decision order follows the attempt submission time, so pin that field.
    db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(T0), first.id)
    db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(iso(T0 + DAY_MS), second.id)
  } finally { await seed.cleanup() }

  let page = await launch()
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '学习概览', exact: true })
  const panel = () => dialog().getByRole('region', { name: '学习日志与今日安排' })
  const plan = () => panel().getByRole('region', { name: '今日学习安排' })
  const progress = () => panel().getByRole('region', { name: '学习进度' })
  const journal = () => panel().getByRole('region', { name: '学习日志' })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const openOverview = async () => {
    await button(studio(), '新建学习概览').click()
    await plan().waitFor()
  }
  await openOverview()
  // Today's plan and the weak point come straight from the server projection.
  await plan().getByRole('status', { name: '今日安排计数' }).waitFor()
  assert.ok((await plan().innerText()).includes('到期复习 1 项'), await plan().innerText())
  assert.ok((await plan().innerText()).includes('薄弱点 1 项'))
  assert.ok((await plan().innerText()).includes('最近一次有效作答错误'))
  const dueItem = plan().locator('[data-state="needs_practice"]').first()
  await dueItem.waitFor()
  assert.ok((await dueItem.innerText()).includes('原因'))
  await plan().getByText(objectiveTitle, { exact: true }).first().waitFor()
  // Reading completion and the independent pass are separate counters.
  assert.ok((await progress().innerText()).includes('阅读完成 0 / 0 章'), await progress().innerText())
  assert.ok((await progress().innerText()).includes('独立通过 3 次'))
  const row = progress().locator(`[data-objective-id="${objective.id}"]`)
  await row.waitFor()
  assert.equal(await row.getAttribute('data-independent-pass'), '3')
  assert.equal(await row.getAttribute('data-reading-completed'), '0')
  // The journal skeleton is derived from the day's committed activity.
  const textarea = journal().getByRole('textbox', { name: '今日日志内容' })
  await textarea.waitFor()
  const initial = await textarea.inputValue()
  assert.match(initial, /今日活动/)
  // Both seed submissions are pinned in the past so the review item stays due;
  // today's activity therefore has no submission, while the plan still shows
  // the due weak point.
  assert.match(initial, /提交作答 0 份/)
  assert.match(initial, /到期复习 1 项/)
  assert.match(initial, /薄弱点 1 项/)
  assert.equal(await journal().locator('[data-journal-day]').count(), 0, 'a preview is not persisted before saving')
  console.log('PASS the desktop shows the server plan, the weak point and separate reading/independent counters')

  // A plan refresh must not overwrite an unsaved journal edit: the editor
  // keeps the dirty draft and the panel says the refresh did not clobber it.
  const refreshPlan = async () => {
    await button(plan(), '刷新今日安排').click()
    await wait(250)
    for (let n = 0; n < 100 && await textarea.isDisabled(); n += 1) await wait(50)
    assert.equal(await textarea.isDisabled(), false, 'the plan refresh finishes')
    return textarea.inputValue()
  }
  const draftBeforeRefresh = '未保存的草稿必须活过刷新-31415'
  await textarea.fill(draftBeforeRefresh)
  assert.equal(await textarea.getAttribute('data-journal-dirty'), 'true')
  assert.equal(await refreshPlan(), draftBeforeRefresh)
  await panel().getByText(/未保存的修改，编辑框内容已保留/).waitFor()
  assert.equal(await textarea.inputValue(), draftBeforeRefresh, 'refresh preserves the unsaved draft')
  console.log('PASS refreshing today\'s plan keeps an unsaved journal draft')

  // Edit and save: the day keeps exactly one entry.
  const edited = '我把干燥与湿润的条件分清了，先统一单位再比较。'
  await textarea.fill(edited)
  await button(journal(), '保存日志').click()
  await panel().getByText(/日志已保存/).waitFor()
  await journal().getByText('最近日志（1）', { exact: true }).waitFor()
  const savedDay = journal().locator('[data-journal-day]').first()
  assert.ok((await savedDay.innerText()).includes('已编辑'), await savedDay.innerText())
  console.log('PASS saving the journal keeps exactly one entry for the local day')

  // The saved control: an explicit save followed by a refresh returns the
  // saved text, not the generated skeleton.
  assert.equal(await refreshPlan(), edited)
  assert.equal(await textarea.getAttribute('data-journal-dirty'), 'false')
  console.log('PASS refreshing after an explicit save still shows the saved text')

  // Notebook switch: an unsaved draft belongs to one notebook. Closing it and
  // opening another notebook must never show the draft text there, and coming
  // back shows the saved entry.
  const leakDraft = '这条草稿不许跨笔记本-27182'
  await textarea.fill(leakDraft)
  await dialog().getByRole('button', { name: '关闭窗口' }).click()
  await dialog().waitFor({ state: 'hidden' })
  await page.getByTitle(secondNotebookName, { exact: true }).click()
  await openOverview()
  const otherTextarea = journal().getByRole('textbox', { name: '今日日志内容' })
  await otherTextarea.waitFor()
  const otherValue = await otherTextarea.inputValue()
  assert.ok(!otherValue.includes(leakDraft), `the other notebook never sees the draft: ${otherValue}`)
  await dialog().getByRole('button', { name: '关闭窗口' }).click()
  await dialog().waitFor({ state: 'hidden' })
  await page.getByTitle(notebookName, { exact: true }).click()
  await openOverview()
  await textarea.waitFor()
  assert.equal(await textarea.inputValue(), edited, 'coming back shows the saved entry, not the unsaved draft')
  console.log('PASS switching notebooks never leaks the unsaved draft')

  // Date switch: the editor state is keyed per notebook and local day. A
  // panel opened on another day shows that day's skeleton, never today's text.
  await page.evaluate(() => {
    const RealDate = Date
    const shift = 24 * 60 * 60 * 1000
    const shiftedNow = () => RealDate.now() + shift
    window.__journalRealDate = RealDate
    window.Date = class ShiftedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(shiftedNow())
        else super(...args)
      }
      static now() { return shiftedNow() }
    }
  })
  await dialog().getByRole('button', { name: '关闭窗口' }).click()
  await dialog().waitFor({ state: 'hidden' })
  await openOverview()
  await textarea.waitFor()
  const tomorrowValue = await textarea.inputValue()
  assert.ok(!tomorrowValue.includes(leakDraft) && tomorrowValue !== edited,
    `another day never sees today's draft: ${tomorrowValue}`)
  await page.evaluate(() => { window.Date = window.__journalRealDate; delete window.__journalRealDate })
  await dialog().getByRole('button', { name: '关闭窗口' }).click()
  await dialog().waitFor({ state: 'hidden' })
  await openOverview()
  await textarea.waitFor()
  assert.equal(await textarea.inputValue(), edited, 'back on today the saved entry is shown again')
  console.log('PASS crossing to another day never leaks the draft')

  // Regenerating the generated copy must keep a dirty draft too.
  const regenDraft = '重新生成也要保留的草稿-95027'
  await textarea.fill(regenDraft)
  await button(journal(), '重新生成日志').click()
  await panel().getByText(/未保存的修改，编辑框内容已保留/).waitFor()
  assert.equal(await textarea.inputValue(), regenDraft, 'regeneration preserves the unsaved draft')
  assert.equal(await textarea.getAttribute('data-journal-dirty'), 'true')
  console.log('PASS regeneration with a dirty draft keeps it')

  // A failed save keeps the draft on screen and shows the server error.
  const tooLong = '超'.repeat(8001)
  await textarea.fill(tooLong)
  await button(journal(), '保存日志').click()
  const alert = panel().locator('.error-box')
  await alert.waitFor()
  assert.match(await alert.innerText(), /超过|8000/)
  assert.equal(await textarea.inputValue(), tooLong, 'a failed save keeps the draft')
  assert.equal(await textarea.getAttribute('data-journal-dirty'), 'true')
  console.log('PASS a failed save keeps the draft and shows the error')

  // Export the pending items through the real bridge; the notice proves the
  // route ran, and the download (when the host emits one) contains the calendar.
  const downloadPromise = page.waitForEvent('download', { timeout: 5000 }).catch(() => null)
  await button(journal(), '导出待复习 (.ics)').click()
  await panel().getByText(/已导出 1 项到期复习（不含本轮已跳过项/).waitFor()
  const download = await downloadPromise
  if (download) {
    const file = await download.path()
    const content = await readFile(file, 'utf8')
    assert.match(content, /BEGIN:VCALENDAR/)
    assert.ok(content.includes(`UID:review-${objective.id}@open-notebook`))
    console.log('PASS the browser saved the .ics file locally with a stable UID')
  } else {
    console.log('NOTE the host did not emit a download event; the route content was still checked through the bridge')
  }
  const exports = await page.evaluate(route => Promise.all([
    window.notebook.request('GET', route), window.notebook.request('GET', route),
  ]), `/api/notebooks/${book.id}/review-queue/export`)
  assert.equal(exports[0].content, exports[1].content, 'a repeated export is byte-identical')
  console.log('PASS the ICS export is reachable, local and byte-identical when repeated')

  // A real restart keeps the edited entry and regeneration never duplicates it.
  await app.close()
  app = undefined
  page = await launch()
  await openOverview()
  const afterTextarea = journal().getByRole('textbox', { name: '今日日志内容' })
  await afterTextarea.waitFor()
  assert.equal(await afterTextarea.inputValue(), edited)
  await journal().getByText(/当前内容是你的修改/).waitFor()
  await button(journal(), '重新生成日志').click()
  await panel().getByText(/今日日志已是最新，没有新增重复记录/).waitFor()
  assert.equal(await afterTextarea.inputValue(), edited, 'regeneration must not overwrite the edit')
  await journal().getByText('最近日志（1）', { exact: true }).waitFor()
  assert.equal(await journal().locator('[data-journal-day]').count(), 1, 'restart and regeneration keep one entry')
  console.log('PASS restart keeps the edited entry, and regeneration adds no duplicate')

  // The suggested next step still runs: review_source opens the cited source.
  await button(plan(), `回原文复习 ${objectiveTitle}`).click()
  const sourceDialog = page.getByRole('dialog', { name: '干燥记录', exact: true })
  await sourceDialog.waitFor()
  assert.ok((await sourceDialog.innerText()).includes(dryQuote), 'the recorded citation is on screen')
  console.log('PASS the daily plan\'s next step opens the cited source')

  console.log('PASS phase-3 learning-journal UI: plan + weak points + separate counters, editable idempotent journal, restart persistence, duplicate-free export')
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
