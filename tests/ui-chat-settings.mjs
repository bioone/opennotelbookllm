import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookA = '河岸标记设置验收'
const bookB = '岛上独立笔记本'
const question = 'What distance does the selected marker log record?'
const role = 'Write like a field-note editor. Use the phrase Field Desk Willow.'
const records = [
  { title: 'North marker', quote: 'The north marker is 12 m from the path.' },
  { title: 'South marker', quote: 'The south marker is 28 m from the trail.' },
  { title: 'Island marker', quote: 'The island marker is 7 m from the dock.' },
]
const labels = { default: '研究', study: '学习', custom: '自定义' }
const lengthLabels = { default: '标准', short: '简短', long: '详细' }
const baseline = { style: 'default', length: 'default' }
const errors = []
const provider = await mockProvider({ stream: async (body, res) => {
  try {
    assert.equal(body.stream, true, 'the desktop must use the real streaming path')
    const current = body.messages.at(-1).content
    assert.ok(current.endsWith(question))
    const evidence = [...current.matchAll(/\[(\d+)\][^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/g)]
    assert.equal(evidence.length, 1, 'settings must not widen the one selected source')
    const record = records.find(item => evidence[0][2].includes(item.quote))
    assert.ok(record)
    const ref = Number(evidence[0][1])
    const answer = JSON.stringify({ outcome: 'answered', answer: record.quote + ' [' + ref + ']',
      evidence: [{ ref, quote: record.quote }] })
    const event = (delta, finish_reason = null) =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(event({ content: answer.slice(0, 16) }))
    await delay(20)
    res.end(event({ content: answer.slice(16) }) + event({}, 'stop') + 'data: [DONE]\r\n\r\n')
    return true
  } catch (error) { errors.push(error.stack || String(error)); throw error }
} })
const area = await mkdtemp(path.join(tmpdir(), 'on-chat-settings-ui-'))
const dataDir = path.join(area, 'workspace')
let app

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  return page
}

try {
  const seed = await startCore(dataDir)
  let a, b, m1, m2
  try {
    const rpc = seed.core.request.bind(seed.core)
    const connection = (name, isDefault) => rpc('POST', '/api/providers', { name, kind: 'openai', base_url: provider.base_url,
      chat_model: name, is_default: isDefault, source_chat_context_tokens: 4096 })
    m1 = await connection('settings-primary', true)
    m2 = await connection('settings-secondary', false)
    a = await rpc('POST', '/api/notebooks', { name: bookA })
    b = await rpc('POST', '/api/notebooks', { name: bookB })
    for (const [i, record] of records.entries()) await rpc('POST', '/api/sources', {
      notebook_id: i < 2 ? a.id : b.id, kind: 'text', title: record.title, content: record.quote,
    })
  } finally { await seed.cleanup() }

  let page = await launch()
  const openBook = async name => {
    await page.getByTitle(name, { exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  const read = url => page.evaluate(route => window.notebook.request('GET', route), url)
  const workspace = id => read('/api/notebooks/' + id + '/workspace')
  const chat = () => page.getByRole('region', { name: '对话', exact: true })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const composer = () => chat().getByRole('textbox', { name: '向资料提问' })
  const mode = () => chat().getByRole('combobox', { name: '回答方式' })
  const model = () => chat().getByRole('combobox', { name: '对话模型' })
  const bulk = () => page.getByRole('combobox', { name: '批量设置资料上下文' })
  const full = source => button(page, '资料上下文：' + source.title + '（全文）')
  const omitted = source => button(page, '资料上下文：' + source.title + '（排除）')
  const styleBox = form => form.getByRole('combobox', { name: '回答风格' })
  const lengthBox = form => form.getByRole('combobox', { name: '回答长度' })
  const calls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  async function settings() {
    const form = chat().getByRole('group', { name: '回答偏好设置' })
    if (!await form.isVisible()) await button(chat(), '回答偏好').click()
    await form.waitFor()
    return form
  }
  async function waitForDefaults(bookId, expected) {
    for (let i = 0; i < 80; i++) {
      const saved = (await workspace(bookId)).notebook.chat_settings ?? null
      if (expected === null ? saved === null : saved?.style === expected.style && saved.length === expected.length &&
        saved.custom_role === expected.custom_role) return
      await delay(60)
    }
    assert.deepEqual((await workspace(bookId)).notebook.chat_settings ?? null, expected)
  }
  async function save(form, desired) {
    const before = calls().length
    await button(form, '保存回答偏好').click()
    await waitForDefaults(a.id, desired)
    assert.equal(calls().length, before, 'saving settings must not submit a question')
    assert.equal(await composer().inputValue(), question, 'preferences must preserve the unsent draft')
    assert.equal(await model().inputValue(), m1.id)
    assert.equal(await mode().inputValue(), 'context')
    await omitted(records[1]).waitFor()
  }
  async function showSnapshot(article, config) {
    const detail = article.locator('details').filter({ hasText: '本轮回答设置' })
    if (!await detail.evaluate(el => el.open)) await detail.locator('summary').click()
    const text = await detail.innerText()
    assert.ok(text.includes(labels[config.style]) && text.includes(lengthLabels[config.length]), text)
    assert.equal(text.includes(role), config.style === 'custom')
  }
  const turns = []
  async function send(notebookId, config, record, connection) {
    const rows = chat().locator('article.message.assistant[data-message-id]')
    const next = rows.nth(await rows.count())
    const count = calls().length
    await composer().fill(question)
    await button(chat(), '发送问题').click()
    await next.waitFor({ timeout: 25_000 })
    await next.getByText(new RegExp(record.quote.replace(/[.]/g, '\\.'))).first().waitFor()
    await showSnapshot(next, config)
    assert.equal(calls().length, count + 1)
    const body = calls().at(-1).body
    assert.equal(body.model, connection.chat_model)
    const current = body.messages.at(-1).content
    assert.ok(current.includes(record.quote))
    for (const other of records.filter(other => other !== record)) assert.ok(!current.includes(other.quote), current)
    const messageId = await next.getAttribute('data-message-id')
    const sessions = (await workspace(notebookId)).sessions
    const histories = await Promise.all(sessions.map(session => read('/api/sessions/' + session.id)))
    const history = histories.find(session => session.messages.some(message => message.id === messageId))
    assert.ok(history)
    const stored = history.messages.find(message => message.id === messageId)
    assert.deepEqual(stored.chat_settings, config)
    assert.deepEqual(stored.citations.map(c => c.source_title), [record.title])
    assert.ok(history.messages.filter(message => message.role === 'user').every(message => !Object.hasOwn(message, 'chat_settings')))
    turns.push({ book: notebookId, id: messageId, config, sessionId: history.session.id })
    const proofStart = current.indexOf('本次证据：')
    assert.ok(proofStart >= 0)
    return { system: body.messages[0].content, cap: body.max_tokens ?? body.max_completion_tokens,
      current, evidenceAndQuestion: current.slice(proofStart) }
  }

  await openBook(bookA)
  await bulk().selectOption('full')
  await full(records[1]).click()
  await omitted(records[1]).waitFor()
  await model().selectOption(m1.id)
  await mode().selectOption('context')
  const ordinary = await send(a.id, baseline, records[0], m1)
  assert.ok(Number.isFinite(ordinary.cap) && ordinary.cap > 0)
  await composer().fill(question)
  let form = await settings()
  assert.equal(await styleBox(form).inputValue(), 'default')
  assert.equal(await lengthBox(form).inputValue(), 'default')
  await styleBox(form).selectOption('study')
  const study = { style: 'study', length: 'default' }
  await save(form, study)
  const teaching = await send(a.id, study, records[0], m1)
  assert.notEqual(teaching.system, ordinary.system)
  assert.match(teaching.system, /分步讲解/)
  assert.equal(teaching.cap, ordinary.cap, 'style alone must not change the output cap')
  assert.equal(teaching.current, ordinary.current, 'style alone must not change the evidence or question')

  await composer().fill(question)
  form = await settings()
  await lengthBox(form).selectOption('short')
  assert.equal(await styleBox(form).inputValue(), 'study')
  const concise = { style: 'study', length: 'short' }
  await save(form, concise)
  const shortStudy = await send(a.id, concise, records[0], m1)
  assert.ok(shortStudy.cap < teaching.cap)
  assert.match(shortStudy.system, /简短/)
  assert.equal(shortStudy.current, teaching.current)

  await composer().fill(question)
  form = await settings()
  await styleBox(form).selectOption('custom')
  assert.equal(await lengthBox(form).inputValue(), 'short')
  const roleBox = form.getByRole('textbox', { name: '自定义角色说明' })
  assert.ok(await button(form, '保存回答偏好').isDisabled())
  await roleBox.fill(role)
  const custom = { style: 'custom', length: 'short', custom_role: role }
  await save(form, custom)
  const shortCustom = await send(a.id, custom, records[0], m1)
  assert.equal(shortCustom.cap, shortStudy.cap)
  assert.ok(shortCustom.current.includes(JSON.stringify(role)) && !shortStudy.current.includes(role))
  assert.ok(!shortCustom.system.includes(role), 'the free-text role belongs to user preferences')
  assert.match(shortCustom.system, /证据范围、引用和输出规则优先/)
  assert.equal(shortCustom.evidenceAndQuestion, shortStudy.evidenceAndQuestion)

  await composer().fill(question)
  form = await settings()
  await lengthBox(form).selectOption('long')
  assert.equal(await styleBox(form).inputValue(), 'custom')
  assert.equal(await form.getByRole('textbox', { name: '自定义角色说明' }).inputValue(), role)
  const detailed = { ...custom, length: 'long' }
  await save(form, detailed)
  const longCustom = await send(a.id, detailed, records[0], m1)
  assert.ok(longCustom.cap > ordinary.cap && longCustom.current.includes(JSON.stringify(role)))
  assert.match(longCustom.system, /较长/)
  assert.equal(longCustom.evidenceAndQuestion, ordinary.evidenceAndQuestion)

  await bulk().selectOption('full')
  await full(records[0]).click()
  await omitted(records[0]).waitFor()
  await mode().selectOption('retrieval')
  await model().selectOption(m2.id)
  const switched = await send(a.id, detailed, records[1], m2)
  assert.equal(switched.cap, longCustom.cap)
  assert.ok(switched.current.includes(JSON.stringify(role)))
  assert.ok(!JSON.stringify(calls().at(-1).body.messages).includes(records[0].quote), 'old source must stay excluded')

  await openBook(bookB)
  await waitForDefaults(b.id, null)
  form = await settings()
  assert.equal(await styleBox(form).inputValue(), 'default')
  assert.equal(await lengthBox(form).inputValue(), 'default')
  await model().selectOption(m1.id)
  await mode().selectOption('context')
  await bulk().selectOption('full')
  const other = await send(b.id, baseline, records[2], m1)
  assert.equal(other.cap, ordinary.cap)
  assert.equal(other.system, ordinary.system)
  assert.ok(!JSON.stringify(calls().at(-1).body).includes(role))

  await app.close()
  app = undefined
  page = await launch()
  await openBook(bookA)
  form = await settings()
  assert.equal(await styleBox(form).inputValue(), 'custom')
  assert.equal(await lengthBox(form).inputValue(), 'long')
  assert.equal(await form.getByRole('textbox', { name: '自定义角色说明' }).inputValue(), role)
  await button(form, '恢复默认设置').click()
  await waitForDefaults(a.id, null)
  for (const [book, name] of [[a, bookA], [b, bookB]]) {
    await openBook(name)
    for (const turn of turns.filter(turn => turn.book === book.id)) {
      const article = chat().locator('[data-message-id="' + turn.id + '"]')
      await article.waitFor()
      await showSnapshot(article, turn.config)
      const persisted = (await read('/api/sessions/' + turn.sessionId)).messages.find(message => message.id === turn.id)
      assert.deepEqual(persisted.chat_settings, turn.config)
    }
  }
  assert.equal(calls().length, 7)
  assert.deepEqual(errors, [])
  console.log(`PASS three notebook chat styles, independent output caps ${shortStudy.cap}/${ordinary.cap}/${longCustom.cap}, scoped custom role, provider/source/mode switch, isolated book defaults, and seven SSE settings snapshots intact after restart and reset`)
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(-5000))
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
