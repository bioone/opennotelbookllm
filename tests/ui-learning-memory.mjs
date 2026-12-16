// phase-3 task-memory E2E: the desktop panel is opt-in, off by default and
// keyboard reachable. An entry added, edited and deleted in the panel changes
// the next real request (the mock provider captured it), survives a real app
// restart, and never mixes in the other notebook's private marker.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookA = '记忆验收本'
const bookB = '干扰笔记本'
const question = '潮位计记录的读数是什么时候？'
const fact = '潮位计在正午记录读数。'
const ALPHA = 'MEMORY_UI_ALPHA 偏好用表格比较'
const BETA = 'MEMORY_UI_BETA 改成了分点讲解'
const LATER = 'MEMORY_UI_LATER 重启后仍在'
const OTHER = 'MEMORY_UI_OTHER 干扰笔记本的私有标记'

const area = await mkdtemp(path.join(tmpdir(), 'on-memory-ui-'))
const dataDir = path.join(area, 'workspace')
let app

function memoryMarker(body) {
  const system = body.messages?.[0]?.content ?? ''
  if (!system.includes('[LEARNING_MEMORY]')) return 'MEMORY_ABSENT'
  if (system.includes(ALPHA)) return 'MEMORY_UI_ALPHA'
  if (system.includes(BETA)) return 'MEMORY_UI_BETA'
  if (system.includes(LATER)) return 'MEMORY_UI_LATER'
  if (system.includes(OTHER)) return 'MEMORY_UI_OTHER'
  return 'MEMORY_PRESENT'
}

const provider = await mockProvider({
  stream: async (body, res) => {
    if (!body.stream) return false
    const marker = memoryMarker(body)
    const answer = JSON.stringify({ outcome: 'answered', answer: `${marker}：读数在正午登记 [1]。`, evidence: [{ ref: 1, quote: fact }] })
    const event = (delta, finish_reason = null) =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(event({ content: answer.slice(0, 20) }))
    res.end(event({ content: answer.slice(20) }) + event({}, 'stop') + 'data: [DONE]\r\n\r\n')
    return true
  },
})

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
  return page
}

try {
  const seed = await startCore(dataDir)
  try {
    const request = seed.core.request.bind(seed.core)
    await request('POST', '/api/providers', {
      name: '记忆面板测试', kind: 'openai', base_url: provider.base_url,
      chat_model: 'memory-ui-fixture', is_default: true, source_chat_context_tokens: 8192,
    })
    const a = await request('POST', '/api/notebooks', { name: bookA })
    const b = await request('POST', '/api/notebooks', { name: bookB })
    await request('POST', '/api/sources', { notebook_id: a.id, title: '潮位记录', kind: 'text', content: `🧪 ${fact}仪器编号一致。` })
    await request('POST', '/api/sources', { notebook_id: b.id, title: '岛屿记录', kind: 'text', content: `${OTHER} 与潮位无关。` })
    await request('PUT', `/api/notebooks/${b.id}/memory`, { enabled: true })
    await request('POST', `/api/notebooks/${b.id}/memory/entries`, { text: OTHER, kind: 'fact', provenance: 'user_entered' })
  } finally { await seed.cleanup() }

  let page = await launch()
  const openBook = async name => {
    await page.getByTitle(name, { exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  const openMemory = async () => {
    await page.getByRole('button', { name: '学习记忆', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '学习记忆', exact: true })
    await dialog.waitFor()
    return dialog
  }
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  const lastSystem = () => chatCalls().at(-1)?.body?.messages?.[0]?.content ?? ''
  async function ask(message) {
    const open = page.getByRole('dialog')
    if (await open.count()) await open.getByRole('button', { name: '关闭窗口', exact: true }).click()
    const transcript = page.locator('.messages .message.assistant:not(.pending)')
    const before = await transcript.count()
    await page.getByRole('textbox', { name: '向资料提问' }).fill(message)
    await page.getByRole('button', { name: '发送问题' }).click()
    await page.waitForFunction(
      ({ selector, before }) => document.querySelectorAll(selector).length > before,
      { selector: '.messages .message.assistant:not(.pending)', before },
    )
    const last = transcript.last()
    await last.waitFor()
    return last.innerText()
  }

  await openBook(bookA)
  let dialog = await openMemory()
  assert.ok((await dialog.innerText()).includes('学习记忆已关闭'), await dialog.innerText())
  await dialog.locator('[data-memory-enabled="false"]').waitFor()

  // Keyboard reachability is a behavior: reach the explicit opt-in control with
  // Tab only and activate it with Enter.
  const enable = dialog.getByRole('button', { name: '启用学习记忆', exact: true })
  const close = dialog.getByRole('button', { name: '关闭窗口', exact: true })
  await close.waitFor()
  // The modal moves focus to its first control; give that one-shot settle, then
  // reach the opt-in button with Tab only — that is the keyboard path a user has.
  await page.waitForTimeout(150)
  let reached = false
  for (let step = 0; step < 8 && !reached; step++) {
    await page.keyboard.press('Tab')
    reached = await enable.evaluate(element => element === document.activeElement)
  }
  assert.equal(reached, true, 'the enable control must be reachable from the keyboard')
  await page.keyboard.press('Enter')
  await dialog.locator('[data-memory-enabled="true"]').waitFor()
  assert.ok((await dialog.innerText()).includes('启用的条目会随本笔记本的提问一起发送'), await dialog.innerText())
  console.log('PASS the panel starts off, states the default, and enables through the keyboard')

  // Add the first entry through the panel.
  await dialog.getByRole('textbox', { name: '记忆内容' }).fill(ALPHA)
  await dialog.getByRole('combobox', { name: '记忆类型' }).selectOption('preference')
  await dialog.getByRole('button', { name: '添加记忆' }).click()
  const firstRow = dialog.locator('[data-entry-id]').first()
  await firstRow.waitFor()
  assert.equal(await firstRow.getAttribute('data-provenance'), 'user_entered')
  assert.ok((await firstRow.innerText()).includes(ALPHA))
  assert.ok((await firstRow.innerText()).includes('手动输入'), await firstRow.innerText())

  // The next question carries the entry; the answer echoes that memory was present.
  let answer = await ask(question)
  assert.ok(answer.includes('MEMORY_UI_ALPHA'), answer)
  assert.ok(lastSystem().includes('[LEARNING_MEMORY]'), 'the request must delimit the memory block')
  assert.ok(lastSystem().includes(ALPHA), 'the entry text must reach the model')
  assert.ok(!lastSystem().includes(OTHER), 'the other notebook marker must not leak in')
  console.log('PASS an enabled entry reaches the real request and the reply echoes it')

  // Edit: the next request carries the new text and not the old one.
  dialog = await openMemory()
  let row = dialog.locator('[data-entry-id]').first()
  await row.waitFor()
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  await dialog.getByRole('textbox', { name: '编辑记忆内容' }).fill(BETA)
  await dialog.getByRole('button', { name: '保存修改', exact: true }).click()
  await dialog.getByText(BETA, { exact: true }).waitFor()
  answer = await ask(question)
  assert.ok(answer.includes('MEMORY_UI_BETA'), answer)
  assert.ok(lastSystem().includes(BETA))
  assert.ok(!lastSystem().includes(ALPHA), 'the old text must be gone from the next request')
  console.log('PASS editing the text changes the next request immediately')

  // Delete: the next request is free of the block.
  dialog = await openMemory()
  row = dialog.locator('[data-entry-id]').first()
  await row.waitFor()
  // R4-T04: deletion truncates history replay and now asks for an explicit
  // confirmation before it executes.
  await row.getByRole('button', { name: '删除', exact: true }).click()
  await row.getByRole('button', { name: '确认删除', exact: true }).click()
  await row.waitFor({ state: 'detached' })
  answer = await ask(question)
  assert.ok(answer.includes('MEMORY_ABSENT'), answer)
  assert.ok(!lastSystem().includes('[LEARNING_MEMORY]'), 'a deleted entry cannot be injected')
  console.log('PASS deleting an entry removes it from the very next request')

  // A fresh entry persists for the restart.
  dialog = await openMemory()
  await dialog.getByRole('textbox', { name: '记忆内容' }).fill(LATER)
  await dialog.getByRole('button', { name: '添加记忆' }).click()
  await dialog.getByText(LATER, { exact: true }).waitFor()
  assert.ok(!(await dialog.innerText()).includes(BETA), 'the deleted text is gone from the panel')
  await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()

  // A real app restart keeps the opt-in flag and the entry, and still excludes
  // the other notebook's marker.
  await app.close()
  app = undefined
  page = await launch()
  await openBook(bookA)
  dialog = await openMemory()
  await dialog.locator('[data-memory-enabled="true"]').waitFor()
  assert.ok((await dialog.innerText()).includes(LATER), 'the entry survives a real restart')
  assert.ok(!(await dialog.innerText()).includes(BETA))
  answer = await ask(question)
  assert.ok(answer.includes('MEMORY_UI_LATER'), answer)
  assert.ok(lastSystem().includes(LATER))
  assert.ok(!lastSystem().includes(OTHER), 'restart must not widen the scope to another notebook')
  console.log('PASS restart keeps the opt-in and the entry, and never widens the notebook scope')

  // The other notebook shows its own entry and none of this one's.
  await openBook(bookB)
  const otherDialog = await openMemory()
  await otherDialog.locator('[data-memory-enabled="true"]').waitFor()
  const otherText = await otherDialog.innerText()
  assert.ok(otherText.includes(OTHER), otherText)
  assert.ok(!otherText.includes(LATER), 'the second panel must only list its own entries')
  console.log('PASS each notebook panel lists only its own entries')

  console.log('PASS phase-3 learning-memory UI: opt-in off-by-default panel, keyboard reach, live request effect, edit/delete, restart persistence, notebook isolation')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.getByRole('dialog').allInnerTexts().catch(() => '')) || '')
  throw error
} finally {
  try {
    await app?.close()
  } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
