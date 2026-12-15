// R3-T20 desktop evidence: generating a learning deck from a chapter is a
// metered background Studio job. The renderer must admit it, poll the task
// receipt, open the finished deck in the same StudySession, send only the
// selected range to the model, and keep the deck reopenable from the task
// center through the job's own result_ref.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '卡组生成验收'
const deckTitle = '河岸问答三张'
const kept = '唯一标记 KEEP-7412 的观测记录。'
const dropped = '唯一标记 DROP-9033 的内容不应送达模型。'
const content = dropped + kept.repeat(3) + dropped
const range = { start: Array.from(dropped).length, end: Array.from(dropped + kept.repeat(3)).length }
const sampleCards = [
  { prompt: '生成第一问', answer: '第一答', citation: 'KEEP-7412' },
  { prompt: '生成第二问', answer: '第二答', citation: '唯一标记' },
  { prompt: '生成第三问', answer: '第三答', citation: '观测记录。' },
]
const provider = await mockProvider({ reply(body) {
  const system = String(body.messages[0].content)
  if (!system.includes('学习卡编辑')) throw new Error('unexpected generation prompt: ' + system.slice(0, 40))
  return JSON.stringify({ cards: sampleCards })
} })

const area = await mkdtemp(path.join(tmpdir(), 'on-flashcard-generation-'))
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
  page.setDefaultTimeout(20_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  return page
}

try {
  const seed = await startCore(dataDir)
  try {
    const call = seed.core.request.bind(seed.core)
    await call('POST', '/api/providers', {
      name: '卡组生成模型', kind: 'openai', base_url: provider.base_url,
      chat_model: 'flashcard-fixture', is_default: true,
    })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '河岸资料', kind: 'text', content })
  } finally { await seed.cleanup() }

  const page = await launch()
  const dialog = page.getByRole('dialog', { name: '学习卡片', exact: true })
  const studio = page.getByRole('region', { name: '工作室' })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })

  await studio.locator('button[aria-label="新建一组"]').click()
  await dialog.getByLabel('卡片组标题').fill(deckTitle)
  await dialog.getByRole('radio', { name: '从资料生成' }).check()
  // The form must learn the Unicode length before it can default to the full text.
  await dialog.getByText(new RegExp(`资料共 ${Array.from(content).length} 字`)).waitFor()
  await dialog.getByLabel('起始位置').fill(String(range.start))
  await dialog.getByLabel('结束位置').fill(String(range.end))
  await button(dialog, '生成三张卡').click()

  // The background job completes through the UI and its deck opens in place.
  await dialog.getByRole('heading', { name: sampleCards[0].prompt, exact: true }).waitFor({ timeout: 30_000 })
  await dialog.getByText(/第 1 张 \/ 3/).waitFor()
  await button(dialog, '下一张').click()
  await dialog.getByRole('heading', { name: sampleCards[1].prompt, exact: true }).waitFor()
  await button(dialog, '下一张').click()
  await dialog.getByRole('heading', { name: sampleCards[2].prompt, exact: true }).waitFor()
  await dialog.getByText(/第 3 张 \/ 3/).waitFor()

  // The model request carried only the selected slice, not the dropped markers.
  const generations = provider.calls.filter(call => String(call.body.messages?.[0]?.content).includes('学习卡编辑'))
  assert.equal(generations.length, 1, 'one chapter generation must dispatch exactly one model request')
  const sent = String(generations[0].body.messages.at(-1).content)
  assert.ok(sent.includes('KEEP-7412'), 'the selected slice must reach the model')
  assert.equal(sent.split('KEEP-7412').length - 1, 3, 'only the three kept paragraphs travel')
  assert.ok(!sent.includes('DROP-9033'), 'text outside the selected range must not reach the model')
  assert.ok(sent.includes(`${range.start}–${range.end}`), 'the chosen Unicode range must be named in the request')

  // The finished deck is a completed job whose receipt names the very deck.
  const center = await page.evaluate(() => window.notebook.request('GET', '/api/jobs/center'))
  const job = center.jobs.find(item => item.kind === 'learning_deck')
  assert.ok(job, 'the generated deck must appear in the task center')
  assert.equal(job.status, 'completed')
  assert.equal(job.result.result_ref.kind, 'learning_deck')
  const deckId = job.result.result_ref.id
  assert.ok(deckId, 'the completed job must name its deck')
  const stored = await page.evaluate(id => window.notebook.request('GET', '/api/learning-decks/' + id), deckId)
  assert.deepEqual(stored.cards.map(card => card.prompt), sampleCards.map(card => card.prompt))

  await button(dialog, '关闭窗口').click()
  await dialog.waitFor({ state: 'hidden' })

  // Deliverable 1: the task center reopens the same deck, with no new dispatch.
  await page.locator('.sidebar-action[aria-label="任务中心"]').click()
  const tasks = page.getByRole('dialog', { name: '任务中心', exact: true })
  await tasks.locator(`li[data-job-id="${job.id}"] button`).click()
  await tasks.locator(`[aria-label="任务详情"][data-job-id="${job.id}"]`).waitFor()
  await button(tasks, '打开卡组').click()
  await dialog.getByText(deckTitle, { exact: false }).waitFor()
  await dialog.getByRole('heading', { name: sampleCards[2].prompt, exact: true }).waitFor()
  await dialog.getByText(/第 3 张 \/ 3/).waitFor()
  assert.equal(generations.length, 1, 'reopening a finished deck must not call the model again')
  console.log('PASS flashcard generation: background deck job, selected-range prompt, task-center reopen')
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
