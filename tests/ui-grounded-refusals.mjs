import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'
import { first, second, foreign, forbidden, questions, groundedFixture } from './grounded-refusal-fixture.mjs'

const require = createRequire(import.meta.url)
const bookName = '北站原始记录核对'
const refusalTitle = '校准人未见记载'
const conflictTitle = '两个雨量记录的分歧'
const area = await mkdtemp(path.join(tmpdir(), 'on-grounded-ui-'))
const dataDir = path.join(area, 'workspace')
const provider = await groundedFixture()
const sourceText = source => 'North station log for the same observation. ' + source.quote + ' Archive copy.'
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
  await page.getByTitle(bookName, { exact: true }).click()
  return page
}

try {
  const seed = await startCore(dataDir)
  let book
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    const other = await request('POST', '/api/notebooks', { name: '范围外笔记本' })
    await request('POST', '/api/providers', { name: '本机依据测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'grounded-fixture', embedding_model: '', is_default: true })
    for (const source of [first, second]) await request('POST', '/api/sources', {
      notebook_id: book.id, title: source.title, content: sourceText(source), kind: 'text',
    })
    await request('POST', '/api/sources', { notebook_id: other.id, title: 'Excluded log', kind: 'text', content: 'north gauge: ' + foreign })
  } finally { await seed.cleanup() }
  let page = await launch()
  const call = (method, route) => page.evaluate(([verb, url]) => window.notebook.request(verb, url), [method, route])
  const base = '/api/notebooks/' + book.id
  const workspace = () => call('GET', base + '/workspace')
  const noteDetail = id => call('GET', '/api/notes/' + id)
  const chat = () => page.getByRole('region', { name: '对话', exact: true })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const sourceDialog = () => page.getByRole('dialog', { name: first.title, exact: true })
  const bulk = () => page.getByRole('combobox', { name: '批量设置资料上下文' })
  const level = (source, state) => button(page, '资料上下文：' + source.title + '（' + state + '）')
  const markers = { insufficient: 'insufficient_evidence', partial: 'partial_evidence', conflict: 'conflicting_evidence' }
  const outcome = (turn, type) => turn.locator('[data-testid="answer-outcome"][data-kind="' + markers[type] + '"]')
  const noSecret = value => assert.ok(!JSON.stringify(value).includes(forbidden), 'unverified model statement must never escape')

  // Observe insertions as well as final HTML. The fixture streams the bad
  // sentence before finish_reason, so briefly displaying then removing it fails.
  await page.evaluate(marker => {
    window.observedGroundingLeak = false
    const contains = node => node?.textContent?.includes(marker)
    const observer = new MutationObserver(records => {
      if (records.some(record => contains(record.target) || [...record.addedNodes].some(contains) || record.oldValue?.includes(marker))) {
        window.observedGroundingLeak = true
      }
    })
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, characterDataOldValue: true })
  }, forbidden)

  async function askNotebook(question) {
    const turns = chat().locator('article.message.assistant[data-message-id]')
    const next = turns.nth(await turns.count())
    await chat().getByRole('textbox', { name: '向资料提问' }).fill(question)
    await button(chat(), '发送问题').click()
    await next.waitFor({ timeout: 25_000 })
    return next
  }
  async function saveNotebookTurn(turn, title) {
    await button(turn, '保存为笔记').click()
    const form = page.getByRole('dialog', { name: '记录一个发现' })
    await form.getByPlaceholder('笔记标题').fill(title)
    await button(form, '保存笔记').click()
    await form.waitFor({ state: 'hidden' })
    const note = (await workspace()).notes.find(item => item.title === title)
    assert.ok(note)
    return noteDetail(note.id)
  }
  async function openSourceChat() {
    await page.locator('.source-open').filter({ hasText: first.title }).click()
    await button(sourceDialog(), '资料对话').click()
  }
  async function askSource(question) {
    const turns = sourceDialog().locator('article[data-turn-id]')
    const next = turns.nth(await turns.count())
    await sourceDialog().getByRole('textbox', { name: '向这份资料提问' }).fill(question)
    await button(sourceDialog(), '发送资料问题').click()
    await next.waitFor({ timeout: 25_000 })
    return next
  }
  async function viewCitation(turn, source) {
    await turn.getByRole('button', { name: new RegExp('^查看引用 .*' + source.title) }).first().click()
    const reader = page.getByRole('dialog').last()
    await reader.locator('.reader-chunk.highlighted').getByText(sourceText(source), { exact: true }).waitFor()
    await button(reader, '返回原消息').click()
    await reader.waitFor({ state: 'hidden' })
  }

  await bulk().selectOption('full')
  await level(second, '全文').click()
  await level(second, '排除').waitFor()
  const supported = await askNotebook(questions.answer)
  await supported.getByText(/The north gauge measured 12 mm/).first().waitFor()
  await viewCitation(supported, first)
  const refused = await askNotebook(questions.missing)
  await outcome(refused, 'insufficient').waitFor()
  assert.equal(await refused.locator('.citation-chip').count(), 0)
  noSecret(await refused.innerText())
  const refusalNote = await saveNotebookTurn(refused, refusalTitle)
  assert.deepEqual(refusalNote.origin.snapshots, [])
  assert.match(refusalNote.content, /本轮所选资料没有足够证据回答这个问题/)
  noSecret(refusalNote)

  await bulk().selectOption('full')
  await level(second, '全文').waitFor()
  const conflict = await askNotebook(questions.conflict)
  await outcome(conflict, 'conflict').waitFor()
  await viewCitation(conflict, first)
  await viewCitation(conflict, second)
  const conflictNote = await saveNotebookTurn(conflict, conflictTitle)
  assert.deepEqual(conflictNote.origin.snapshots.map(c => c.source_title).sort(), [first.title, second.title].sort())
  await level(second, '全文').click()
  await level(second, '排除').waitFor()
  const isolated = await askNotebook(questions.again)
  await isolated.getByText(/The north gauge measured 12 mm/).first().waitFor()
  const resent = provider.turns.find(turn => turn.key === 'again')
  assert.ok(resent && !JSON.stringify(resent).includes(second.quote) && !JSON.stringify(resent.history).includes('28 mm'))
  assert.equal(await page.evaluate(() => window.observedGroundingLeak), false)

  await openSourceChat()
  const sourceAnswer = await askSource(questions.answer)
  await sourceAnswer.getByRole('button', { name: new RegExp('^查看引用 .*' + first.title) }).first().click()
  await sourceDialog().locator('.source-chat-citation blockquote').filter({ hasText: first.quote }).waitFor()
  await button(sourceDialog(), '关闭引用').click()
  const sourcePartial = await askSource(questions.partial)
  await outcome(sourcePartial, 'partial').waitFor()
  assert.ok(await sourcePartial.getByRole('button', { name: /^查看引用/ }).count() >= 1)
  const sourceRefusal = await askSource(questions.missing)
  await outcome(sourceRefusal, 'insufficient').waitFor()
  noSecret(await sourceRefusal.innerText())
  assert.equal(await sourceRefusal.getByRole('button', { name: /^查看引用/ }).count(), 0)
  const previous = new Set((await workspace()).notes.map(note => note.id))
  await button(sourceRefusal, '保存为笔记').click()
  await sourceRefusal.getByText('已保存为笔记', { exact: true }).waitFor()
  const added = (await workspace()).notes.find(note => !previous.has(note.id))
  assert.ok(added)
  const sourceNote = await noteDetail(added.id)
  assert.deepEqual(sourceNote.origin.snapshots, [])
  assert.match(sourceNote.content, /本轮所选资料没有足够证据回答这个问题/)
  noSecret(sourceNote)
  assert.equal(await page.evaluate(() => window.observedGroundingLeak), false)
  await button(sourceDialog(), '关闭窗口').click()

  await button(page, '全库搜索').click()
  await button(page, '全库 Ask').click()
  const ask = page.getByRole('region', { name: '全库 Ask', exact: true })
  await ask.getByRole('textbox', { name: '研究问题' }).fill(questions.ask)
  const scope = ask.getByRole('group', { name: '研究范围' })
  await scope.getByRole('checkbox', { name: bookName, exact: true }).check()
  assert.ok(!await scope.getByRole('checkbox', { name: '范围外笔记本', exact: true }).isChecked())
  await button(ask, '开始研究').click()
  const finished = ask.getByRole('region', { name: '已完成研究结果' })
  const save = finished.getByRole('group', { name: '保存到笔记本' })
  await save.waitFor({ timeout: 30_000 })
  await finished.getByText(/未找到足够证据/).first().waitFor()
  await save.getByRole('checkbox', { name: bookName, exact: true }).check()
  await button(save, '保存结果').click()
  await save.getByText(/已保存到 1 本笔记本/).waitFor()
  const savedAsk = (await workspace()).notes.find(note => note.title === questions.ask)
  assert.ok(savedAsk)
  const askNote = await noteDetail(savedAsk.id)
  assert.deepEqual(askNote.origin.snapshots, [])
  assert.match(askNote.content, /未找到足够证据/)
  assert.ok(askNote.content.includes(questions.ask) && askNote.content.includes(bookName))
  assert.ok(!askNote.content.includes('范围外笔记本'))
  noSecret(askNote)
  assert.deepEqual(provider.stages, ['plan', 'no supporting passage'])

  // Delete the conversation in this isolated test notebook. Saved answers
  // remain separately attributable after restarting both renderer and core.
  await page.getByTitle(bookName, { exact: true }).click()
  await button(page, '删除当前对话').click()
  const deletion = page.getByRole('dialog', { name: '删除这段对话？', exact: true })
  await button(deletion, '确认删除').click()
  await deletion.waitFor({ state: 'hidden' })
  await app.close()
  app = undefined
  page = await launch()
  assert.equal(await chat().locator('article.message.assistant[data-message-id]').count(), 0)
  for (const old of [refusalNote, conflictNote, sourceNote, askNote]) {
    const persisted = await noteDetail(old.id)
    assert.equal(persisted.content, old.content)
    assert.deepEqual(persisted.origin.snapshots, old.origin.snapshots)
    noSecret(persisted)
  }
  await openSourceChat()
  await sourceDialog().locator('article[data-turn-id]').filter({ hasText: questions.missing })
    .locator('[data-kind="insufficient_evidence"]').waitFor()
  assert.deepEqual(provider.errors, [])
  console.log('PASS grounded notebook and single-source turns, protected streaming refusal, opened both conflicting sources, preserved scope, saved unsupported Ask and reopened attributed notes after deleting the original chat')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(-5500))
  if (provider.errors.length) console.error(provider.errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
