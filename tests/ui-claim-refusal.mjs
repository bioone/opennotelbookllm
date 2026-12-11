// T08, desktop side. Two things the reader has to get right:
//   1. an answer with nothing behind it is marked as such, and the two zero
//      citation states are drawn differently;
//   2. opening a citation from the chat or a saved note lands on the exact place in the
//      page — the reader asks the anchor endpoint for the phrase and occurrence
//      the server resolved, and draws that box.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { _electron as electron } from 'playwright'
import { root, binary, startCore, mockProvider, electronEnv } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const area = await mkdtemp(path.join(tmpdir(), 'on-claim-refusal-'))
const dataDir = path.join(area, 'active')
const selected = path.join(area, 'selected')
const fixture = 'rotated-two-words.pdf'
const title = 'T08 依据与页内定位'
// The reply text is the same for both zero citation turns: only the evidence
// behind the question changes, so the reader cannot be keying off the wording.
const UNCITED = '本次资料没有给出与该问题相关的结论。'
const MATCHING = 'NOLABEL signal'
const UNRELATED = 'NOLABEL quarterly salary forecast for 2031'
let app

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_TEST_PROFILE_DIR: path.join(area, 'profile'), ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(title, { exact: true }).click()
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
  return page
}

async function close() {
  const closing = app
  app = undefined
  if (!closing) return
  const launcher = closing.process()
  let watchdog
  try {
    await Promise.race([closing.close(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Electron did not close')), 5000)
    })])
    // R2-T26: close() resolves when the app has stopped accepting work; the
    // launcher's exit event may still be in flight. Wait for the real exit
    // state before asserting the code.
    for (let attempt = 0; attempt < 200 && launcher.exitCode === null && launcher.signalCode === null; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(launcher.exitCode, 0)
  } catch (error) {
    if (launcher.exitCode === null && launcher.signalCode === null) {
      if (process.platform === 'win32') {
        await exec('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F'], { timeout: 5000, windowsHide: true })
      } else launcher.kill('SIGKILL')
    }
    throw error
  } finally { clearTimeout(watchdog) }
}

const request = (page, method, url, body) => page.evaluate(([verb, route, value]) => window.notebook.request(verb, route, value), [method, url, body])

async function submit(page, files) {
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
  }, files.map(file => path.join(selected, file)))
  await page.getByRole('button', { name: '添加资料', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加研究资料' })
  await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
  await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
  return dialog
}

// The mock provider streams, because the desktop sends every turn through
// /api/chat/stream. Questions carrying NOLABEL get a reply with no citation.
async function provider() {
  const stream = async (body, res) => {
    if (!body.stream) return false
    const latest = String(body.messages?.at(-1)?.content ?? '')
    const content = latest.includes('NOLABEL') ? UNCITED : '同一基准点上可以核对读数。[1]'
    const frame = value => `data: ${JSON.stringify(value)}\r\n\r\n`
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
      + frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      + 'data: [DONE]\r\n\r\n')
    return true
  }
  return mockProvider({ reply: body => String(body.messages?.at(-1)?.content ?? '').includes('NOLABEL') ? UNCITED : '同一基准点上可以核对读数。[1]', stream })
}

async function ask(page, question, marker) {
  const region = page.getByRole('region', { name: '对话', exact: true })
  await region.getByRole('textbox', { name: '向资料提问' }).fill(question)
  await region.getByRole('button', { name: '发送问题', exact: true }).click()
  await page.getByText(marker).first().waitFor({ timeout: 20_000 })
  await page.waitForFunction(() => !document.querySelector('.composer textarea')?.disabled, null, { timeout: 20_000 })
}

async function assertSignalAnchor(reader, expected, otherOccurrence) {
  const canvas = reader.locator('.pdf-page-canvas')
  const highlight = reader.getByTestId('pdf-anchor')
  await highlight.waitFor({ timeout: 20_000 })
  assert.equal(await reader.getByLabel('跳转页码').inputValue(), '1')
  assert.equal(await reader.getByLabel('页内定位短语').inputValue(), 'signal')
  assert.equal(await reader.getByLabel('第几次出现').inputValue(), '0')
  const [pageBox, drawnBox] = await Promise.all([canvas.boundingBox(), highlight.boundingBox()])
  const actual = {
    x: (drawnBox.x - pageBox.x) / pageBox.width,
    y: (drawnBox.y - pageBox.y) / pageBox.height,
    width: drawnBox.width / pageBox.width,
    height: drawnBox.height / pageBox.height,
  }
  for (const dimension of Object.keys(actual)) {
    assert.ok(Math.abs(actual[dimension] - expected[dimension]) < 0.02,
      `highlight ${dimension}: ${actual[dimension]} vs ${expected[dimension]}`)
  }
  assert.ok(Math.abs(actual.x - otherOccurrence.x) > 0.02, 'the box must exclude the other occurrence of the same word')
  return actual
}

async function main() {
  let mock
  try {
    await mkdir(selected)
    await writeFile(path.join(selected, fixture), await readFile(path.join(root, 'agent-handoff/fixtures', fixture)))
    mock = await provider()
    const seed = await startCore(dataDir)
    try {
      await seed.core.request('POST', '/api/notebooks', { name: title })
      await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
    } finally { await seed.cleanup() }

    const page = await launch()
    const errors = []
    page.on('pageerror', error => { errors.push(error.message); console.log('PAGEERROR', error.message) })
    page.on('console', message => { if (message.type() === 'error') console.log('CONSOLE', message.text()) })

    // Import the rotated two-word page through the real import dialog, so the
    // reader has glyph boxes to draw inside.
    const importDialog = await submit(page, [fixture])
    let receipt
    for (let attempts = 0; attempts < 300; attempts++) {
      receipt = (await request(page, 'GET', '/api/source-imports')).find(item => item.label === fixture)
      if (receipt && ['completed', 'failed', 'cancelled'].includes(receipt.status)) break
      await delay(100)
    }
    // The dialog closes itself once every item settled, so the reason has to be
    // read before it can disappear.
    if (receipt?.status !== 'completed') {
      console.log('IMPORT_DIALOG', await importDialog.innerText({ timeout: 2_000 }).catch(() => '(already closed)'))
    }
    assert.equal(receipt?.status, 'completed', receipt?.error)
    const closeImport = importDialog.getByRole('button', { name: '关闭', exact: true })
    if (await closeImport.count()) await closeImport.click()

    const providerRow = await request(page, 'POST', '/api/providers', {
      name: 'T08 依据模型', kind: 'openai', base_url: mock.base_url, chat_model: 'fixture-t08', is_default: true,
    })
    await page.reload()
    await page.getByRole('button', { name: new RegExp(title) }).first().click()
    await page.getByRole('heading', { name: title, exact: true }).waitFor()
    const region = page.getByRole('region', { name: '对话', exact: true })
    await page.getByLabel('对话模型').selectOption({ label: 'T08 依据模型 · fixture-t08' })
    // The ranking is what the system side judges, so the turn has to be a
    // retrieval turn: full-text mode never claims the system found no evidence.
    await region.locator('.mode-select select').selectOption('retrieval')
    const book = (await request(page, 'GET', '/api/notebooks')).find(item => item.name === title)
    const source = (await request(page, 'GET', `/api/notebooks/${book.id}/workspace`)).sources.find(item => item.title === fixture)
    assert.ok(source, 'the rotated fixture was not imported')
    assert.ok(providerRow.id)

    // 1. A reply the model left uncited over evidence that did match.
    await ask(page, MATCHING, UNCITED)
    const omitted = region.getByTestId('answer-outcome')
    await omitted.last().waitFor({ timeout: 20_000 })
    assert.equal(await omitted.last().getAttribute('data-kind'), 'model_omitted_citations')
    assert.match(await omitted.last().innerText(), /没有给出引用/)

    // 2. The same reply text over evidence the ranking never matched. The reader
    //    must show the system's own refusal, not the same notice as above.
    await ask(page, UNRELATED, '依据不足')
    const refused = region.getByTestId('answer-outcome').last()
    await refused.waitFor({ timeout: 20_000 })
    assert.equal(await refused.getAttribute('data-kind'), 'insufficient_evidence', 'the two zero citation states must not look alike')
    assert.match(await refused.innerText(), /依据不足/)
    // The saved answer itself names the gap, and the notice is not the only place
    // that says so: the record does too.
    const sessions = (await request(page, 'GET', `/api/notebooks/${book.id}/workspace`)).sessions
    const session = await request(page, 'GET', `/api/sessions/${sessions[0].id}`)
    const last = session.messages.at(-1)
    assert.equal(last.role, 'assistant')
    assert.ok(last.content.includes('依据不足'), last.content)
    assert.deepEqual(last.citations, [])

    // Open the inline citation while the answer exists only in this chat.
    await ask(page, 'signal 出现在哪里？', '同一基准点')
    const anchor = await request(page, 'GET', `/api/sources/${source.id}/anchors?page=1&phrase=signal&occurrence=0`)
    const second = await request(page, 'GET', `/api/sources/${source.id}/anchors?page=1&phrase=signal&occurrence=1`)
    const article = region.locator('article.message.assistant').filter({ hasText: '同一基准点' })
    const messageId = await article.getAttribute('data-message-id')
    assert.ok(messageId)
    const composer = region.getByRole('textbox', { name: '向资料提问' })
    const draft = '第二处标记是否指向同一测点？'
    await composer.fill(draft)
    const inlineCitation = article.getByRole('button', { name: /^查看引用 1：/ })
    await inlineCitation.click()
    const directReader = page.getByRole('dialog').last()
    const measured = await assertSignalAnchor(directReader, anchor, second)
    await directReader.getByRole('button', { name: '返回原消息', exact: true }).click()
    await directReader.waitFor({ state: 'detached' })
    assert.equal(await article.getAttribute('data-message-id'), messageId)
    assert.ok(await inlineCitation.evaluate(element => {
      const button = element.getBoundingClientRect()
      const thread = element.closest('.chat-thread').getBoundingClientRect()
      return button.top >= thread.top && button.bottom <= thread.bottom
    }), 'the originating citation must be back in the conversation viewport')
    assert.equal(await composer.inputValue(), draft)
    assert.ok(await composer.evaluate(element => element === document.activeElement), 'returning restores the draft caret')

    // Independently open the saved-note copy through its own resolver after reload.
    const resolved = await page.evaluate(async bookId => {
      const workspace = await window.notebook.request('GET', `/api/notebooks/${bookId}/workspace`)
      const session = await window.notebook.request('GET', `/api/sessions/${workspace.sessions[0].id}`)
      const answer = session.messages.filter(message => message.role === 'assistant').at(-1)
      const saved = await window.notebook.request('POST', `/api/notebooks/${bookId}/messages/${answer.id}/save-as-note`, {
        title: '页内定位笔记', request_id: crypto.randomUUID(),
      })
      const label = answer.citations[0].label
      const result = await window.notebook.request('GET', `/api/notebooks/${bookId}/notes/${saved.note.id}/citations/${label}/resolve`)
      return { noteId: saved.note.id, resolve: result }
    }, book.id)
    assert.equal(resolved.resolve.locator.exact, true, JSON.stringify(resolved.resolve.locator))
    assert.equal(resolved.resolve.locator.phrase, 'signal')
    assert.equal(resolved.resolve.locator.occurrence, 0)
    await page.reload()
    await page.getByRole('button', { name: new RegExp(title) }).first().click()
    await page.getByRole('button', { name: '查看 页内定位笔记 的原答与引用', exact: true }).click()
    const origin = page.getByRole('dialog').last()
    await origin.locator('.citation-chip').first().waitFor()
    await origin.locator('.citation-chip').first().click()
    const inspector = page.getByRole('dialog').last()
    // The phrase and occurrence the server resolved are shown back to the user.
    const note = inspector.getByTestId('locator-note')
    await note.waitFor({ timeout: 20_000 })
    assert.match(await note.innerText(), /signal/, 'the reader must name the phrase the server located')
    await inspector.getByRole('button', { name: /去当前段落|打开已核实原件/ }).click()
    const reader = page.getByRole('dialog').last()
    await assertSignalAnchor(reader, anchor, second)
    await reader.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await reader.waitFor({ state: 'detached' })

    assert.deepEqual(errors, [], 'the application must render without runtime errors')
    console.log(`PASS T08/G29 distinguishes uncited answers from refusals, opens the same PDF box from chat and saved notes at ${measured.x.toFixed(3)}/${measured.y.toFixed(3)}, and restores the original answer and draft`)
  } finally {
    await close().catch(() => app?.close().catch(() => {}))
    await mock?.close()
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}

await main()
