// T20-A. Opening a citation from a long conversation has to remember where it
// came from. The reader returns to the same answer, at the same reading
// position, and the question that was still being typed is not dropped.
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { _electron as electron } from 'playwright'
import { createRequire } from 'node:module'
import { binary, electronEnv, mockProvider, root } from './fixtures.mjs'

const require = createRequire(import.meta.url)
export const citationReturnBook = 'T20-A 长会话返回'
export const citationReturnProvider = { name: 'T20-A 长会话模型', model: 'fixture-t20a' }
export const citationReturnQuestion = turn => `T20A-QUESTION-${turn}`
export const citationReturnMarker = turn => `T20A-ANSWER-${turn}`
const draft = '还没写完的问题：如果第二处引文和第一处结论冲突，应该先核对哪一份？'
const sources = [
  { title: 'T20-A 资料甲', body: '资料甲记录：结构预测给出候选构象，判断是否结合仍需要独立的实验测定。'.repeat(14) },
  { title: 'T20-A 资料乙', body: '资料乙记录：两次独立测定的亲和力必须在同一批次内比较，并保留原始片段与页码。'.repeat(14) },
]

// The answer is long enough to make a real conversation scroll, and it cites
// both sources so that the second citation of one answer can be inspected.
function answer(turn) {
  return [
    `${citationReturnMarker(turn)}：这条回答用来把会话拉长，第二处引文就在这条回答里。`,
    '结构预测给出的是候选构象，判断是否结合仍需要单独的实验测定。',
    '两次独立测定应分别记录亲和力与动力学参数，并在同一批次里比较。',
    '如果两份资料给出不同结论，先核对页码与版本，再回到原页复核。',
    '核对时保留原始片段与页码，改写正文不应移动已经保存的证据快照。',
  ].join('\n\n') + '\n\n本次结论同时依据两份资料。[1] 第二处引文在这里，用于核对快照。[2]'
}

const chunk = (content, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason }] })}\r\n\r\n`

export async function citationReturnRespond(body, res) {
  const match = (body.messages ?? [])
    .map(message => /T20A-QUESTION-(\d+)/.exec(String(message.content ?? '')))
    .filter(Boolean).at(-1)
  if (!match) return false
  if (!body.stream) { res.writeHead(422); res.end('{}'); return true }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(chunk(answer(Number(match[1]))) + chunk(null, 'stop') + 'data: [DONE]\r\n\r\n')
  return true
}

export async function exerciseCitationReturn(page, app, providerBaseUrl) {
  const call = (method, url, body) => page.evaluate(([m, u, b]) => window.notebook.request(m, u, b), [method, url, body])
  const book = await call('POST', '/api/notebooks', { name: citationReturnBook })
  for (const [index, source] of sources.entries()) {
    await call('POST', '/api/sources', { notebook_id: book.id, title: source.title, kind: 'web',
      content: source.body, url: `https://example.invalid/citation-return/${index}` })
  }
  await call('POST', '/api/providers', { name: citationReturnProvider.name, kind: 'openai', base_url: providerBaseUrl, chat_model: citationReturnProvider.model, is_default: false })
  await page.reload()
  await page.getByRole('button', { name: new RegExp(citationReturnBook) }).first().click()
  await page.getByRole('heading', { name: citationReturnBook, exact: true }).waitFor()
  const region = page.getByRole('region', { name: '对话', exact: true })
  const box = region.getByRole('textbox', { name: '向资料提问' })
  const thread = region.locator('.chat-thread')
  const answerArticle = () => region.locator('article.message.assistant').nth(1)
  const secondCitation = () => answerArticle().locator('.citation-list .citation-chip').nth(1)
  await page.getByLabel('对话模型').selectOption({ label: `${citationReturnProvider.name} · ${citationReturnProvider.model}` })

  // A conversation long enough that the answer under the cursor sits below
  // earlier turns instead of at the end of the thread.
  for (const turn of [1, 2, 3]) {
    await box.fill(citationReturnQuestion(turn))
    await region.getByRole('button', { name: '发送问题', exact: true }).click()
    await region.getByText(citationReturnMarker(turn)).first().waitFor({ timeout: 20_000 })
    await page.waitForFunction(() => !document.querySelector('.composer textarea')?.disabled, null, { timeout: 20_000 })
  }
  const workspace = await call('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(workspace.sessions.length, 1, 'the conversation must be one session')
  const { messages } = await call('GET', `/api/sessions/${workspace.sessions[0].id}`)
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  assert.ok(messages[3].citations.length >= 2, `the second answer must carry two citations, got ${messages[3].citations.length}`)

  // The thread settles at the bottom after the last answer; a reading position
  // has to be taken after the smooth scroll finished.
  const settle = async () => {
    let previous = await thread.evaluate(element => element.scrollTop)
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 60))
      const current = await thread.evaluate(element => element.scrollTop)
      if (current === previous) return
      previous = current
    }
  }
  const measure = async () => {
    const [message, visible, chip] = await Promise.all([answerArticle().boundingBox(), thread.boundingBox(), secondCitation().boundingBox()])
    return {
      offset: message.y - visible.y,
      scrollTop: await thread.evaluate(element => element.scrollTop),
      chipInView: chip.y >= visible.y && chip.y + chip.height <= visible.y + visible.height,
      draft: await box.inputValue(),
      focused: await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? ''),
    }
  }
  // A short window cannot show the whole answer at once, so the reading
  // position is placed by the citation itself: the chip has to stay in view
  // whatever the viewport height is (CI runs a shorter desktop than the dev
  // machine, and placing the answer at a fixed offset left the chip below it).
  const placeCitation = async offset => {
    const [chip, view] = await Promise.all([secondCitation().boundingBox(), thread.boundingBox()])
    await thread.evaluate((element, delta) => { element.scrollTop += delta }, chip.y - view.y - offset)
  }

  await settle()
  await placeCitation(80)
  const before = await measure()
  assert.ok(before.chipInView, 'the second citation must be visible in the thread before it is opened')
  assert.ok(before.offset < 0, `the answer should start above the placed citation, offset ${before.offset}`)
  await box.fill(draft)

  // Viewing the snapshot must remember the answer and the unsent question.
  await secondCitation().click()
  const inspector = page.getByRole('dialog').last()
  await inspector.locator('.citation-context blockquote').waitFor()
  await inspector.locator('.reader-chunk.highlighted').waitFor()
  assert.match(await inspector.locator('.citation-context strong').innerText(), /\[2\]/, 'the snapshot must be the second citation')
  assert.match(await inspector.locator('.citation-context blockquote').innerText(), /资料[甲乙]记录/, 'the snapshot must show the cited text')
  assert.equal(await inspector.getByRole('button', { name: '返回原消息', exact: true }).count(), 1, 'the inspector must offer a way back to the message it came from')

  // A window change while the snapshot is open moves every following answer, so
  // the reading position can only be restored from the recorded anchor.
  const viewport = await app.browserWindow(page)
  const [width, height] = await viewport.evaluate(win => win.getContentSize())
  await viewport.evaluate((win, size) => win.setContentSize(size[0], size[1]), [1000, height])
  await page.waitForFunction(() => matchMedia('(max-width: 1190px)').matches, null, { timeout: 5_000 })
  await inspector.getByRole('button', { name: '返回原消息', exact: true }).click()
  await inspector.waitFor({ state: 'detached' })
  const resized = await measure()
  assert.ok(Math.abs(resized.offset - before.offset) <= 1, `returning kept the answer at ${resized.offset}, expected ${before.offset}`)
  assert.equal(resized.draft, draft, 'returning to the message must keep the unsent question')
  // A narrow viewport reflows the answer taller, so the citation can fall back
  // below the fold even though the answer is anchored exactly where it was;
  // what the return must keep is the answer and its reachable citation.
  assert.ok(await secondCitation().isVisible(), 'the second citation must still be reachable after returning')
  assert.equal(resized.focused, '向资料提问', 'the caret must be back in the composer that holds the draft')

  // Closing the snapshot the ordinary way restores the same way.
  await viewport.evaluate((win, size) => win.setContentSize(size[0], size[1]), [width, height])
  await page.waitForFunction(() => !matchMedia('(max-width: 1190px)').matches, null, { timeout: 5_000 })
  await settle()
  await placeCitation(48)
  const plain = await measure()
  assert.ok(plain.chipInView, 'the second citation must be visible before opening it the ordinary way')
  await secondCitation().click()
  const reopened = page.getByRole('dialog').last()
  await reopened.locator('.citation-context blockquote').waitFor()
  await reopened.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await reopened.waitFor({ state: 'detached' })
  const returned = await measure()
  assert.ok(Math.abs(returned.offset - plain.offset) <= 1, `closing kept the answer at ${returned.offset}, expected ${plain.offset}`)
  assert.equal(returned.draft, draft, 'closing must not drop the unsent question')
  assert.ok(await region.locator('.chat-thread').isVisible(), 'the workspace shell must stay rendered')

  // The way back exists only for evidence that was opened from a conversation,
  // and closing anything else must leave the reading position alone.
  await page.getByRole('region', { name: '资料', exact: true }).locator('.source-open').first().click()
  const fromLibrary = page.getByRole('dialog').last()
  await fromLibrary.getByRole('button', { name: '关闭窗口', exact: true }).waitFor()
  assert.equal(await fromLibrary.getByRole('button', { name: '返回原消息', exact: true }).count(), 0, 'evidence opened outside a conversation has no message to return to')
  await fromLibrary.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await fromLibrary.waitFor({ state: 'detached' })
  const untouched = await measure()
  assert.ok(Math.abs(untouched.offset - returned.offset) <= 1, 'closing evidence that did not come from the conversation must not move the thread')
  assert.equal(untouched.draft, draft, 'closing evidence must not touch the unsent question')

  // Hold a real successful resolve at the desktop boundary, then close its
  // loading dialog and open an unrelated source before that reply arrives.
  const citation = messages[3].citations[1]
  const resolvePath = `/api/notebooks/${book.id}/messages/${messages[3].id}/citations/${citation.label}/resolve`
  await app.evaluate((_electron, { entry, resolvePath }) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
    const request = CoreProcess.prototype.request
    const ready = Promise.withResolvers(), release = Promise.withResolvers(), returned = Promise.withResolvers()
    CoreProcess.prototype.request = async function (method, url, ...args) {
      const result = await request.call(this, method, url, ...args)
      if (method === 'GET' && url === resolvePath) {
        ready.resolve(); await release.promise; returned.resolve()
      }
      return result
    }
    globalThis.citationReply = { ready, release, returned, restore: () => { CoreProcess.prototype.request = request } }
  }, { entry: path.join(root, 'apps/desktop/electron/main.cjs'), resolvePath })
  try {
    await secondCitation().click()
    await inspector.getByText('正在读取引用位置…', { exact: true }).waitFor()
    await app.evaluate(() => Promise.race([globalThis.citationReply.ready.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('citation result did not arrive')), 5000))]))
    await inspector.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await page.getByRole('region', { name: '资料', exact: true }).locator('.source-open').first().click()
    await fromLibrary.locator('.reader-content').waitFor()
    await app.evaluate(async () => { globalThis.citationReply.release.resolve(); await globalThis.citationReply.returned.promise })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await fromLibrary.getByRole('button', { name: '返回原消息', exact: true }).count(), 0)
    await fromLibrary.getByRole('button', { name: '关闭窗口', exact: true }).click()
  } finally {
    await app.evaluate(() => { globalThis.citationReply.release.resolve(); globalThis.citationReply.restore(); delete globalThis.citationReply })
  }

  // The renderer still lists this captured webpage. Unlink it through the
  // core, then click the old answer without refreshing the workspace.
  await call('DELETE', `/api/notebooks/${book.id}/sources/${citation.source_id}`)
  await secondCitation().click()
  await inspector.getByText('资料引用快照', { exact: true }).waitFor()
  assert.equal(await inspector.locator('blockquote').innerText(), citation.content)
  assert.equal(await inspector.locator('.reader-content').count(), 0)
  assert.equal(await inspector.getByText('查看回答时的解析段落', { exact: true }).count(), 0)
  await inspector.getByRole('button', { name: '返回原消息', exact: true }).click()
  assert.equal(await box.inputValue(), draft)
}

async function main() {
  const area = await mkdtemp(path.join(tmpdir(), 'on-citation-return-'))
  const dataDir = path.join(area, 'active')
  const provider = await mockProvider({ stream: citationReturnRespond })
  let app, page
  try {
    const args = [path.join(root, 'tests/electron-harness.cjs')]
    if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
    if (process.getuid?.() === 0) args.unshift('--no-sandbox')
    app = await electron.launch({
      executablePath: require('electron'), args,
      env: electronEnv({ ON_DATA_DIR: dataDir, ON_TEST_PROFILE_DIR: path.join(area, 'profile'), ON_CORE_BIN: binary }),
      timeout: 30_000,
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    // T08-A: a renderer crash must fail the step instead of passing silently.
    const errors = []
    page.on('pageerror', error => { errors.push(error.message); console.log('PAGEERROR', error.message) })
    page.on('console', message => { if (message.type() === 'error') console.log('CONSOLE', message.text()) })
    try {
      await exerciseCitationReturn(page, app, provider.base_url)
    } catch (error) {
      console.log('FAILED_BODY', await page.locator('.chat-pane').innerText({ timeout: 2000 }).catch(() => '(unavailable)'))
      console.log('PROVIDER_CALLS', JSON.stringify(provider.calls.map(call => call.path)))
      throw error
    }
    assert.deepEqual(errors, [], 'the application must render without runtime errors')
    console.log('PASS T20-A citation snapshot returns to the answer and keeps the unsent draft')
  } finally {
    await app?.close().catch(() => {})
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
