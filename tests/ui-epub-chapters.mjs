import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore, waitForJob } from './fixtures.mjs'
import { chapterFacts, chapterTexts, chapterTitles, makeEpub, sharedPhrase } from './epub-chapter-fixture.mjs'

const require = createRequire(import.meta.url)
const filename = 'survey-guide.epub'
const bookName = '现场手册的章节引文'
const noteTitle = '东门章节的中午检查'
const question = 'In the Eastern gate entry, what does the log say about the noon check?'
const area = await mkdtemp(path.join(tmpdir(), 'on-epub-chapters-'))
const dataDir = path.join(area, 'workspace')
const restoredDir = path.join(area, 'portable-copy')
const input = path.join(area, filename)
const backup = path.join(area, 'survey-notebook.json')
let app
const observed = [], errors = []
const provider = await mockProvider({ stream: async (body, res) => {
  try {
    assert.equal(body.stream, true)
    const system = body.messages[0].content
    assert.ok(system.includes('Grounded reply.'))
    const sourceOnly = system.startsWith('你是单资料研究助手')
    const current = body.messages.at(-1).content
    assert.ok(current.endsWith(question))
    const refs = [...current.matchAll(/\[(\d+)\][^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/g)]
    const chosen = refs.find(match => match[2].includes(chapterFacts[1]))
    assert.ok(chosen, 'the selected evidence must really contain the Eastern gate reading')
    assert.equal(chosen[2].split(sharedPhrase).length - 1, 1, 'quote must be unique within the cited record')
    if (sourceOnly) {
      assert.match(current, /EPUB_CHAPTER/)
      assert.equal(refs.length, 1)
      for (const other of [chapterFacts[0], chapterFacts[2]]) {
        assert.ok(!JSON.stringify(body.messages).includes(other), 'the chapter question sent another chapter')
      }
    } else {
      for (const fact of chapterFacts) assert.ok(refs.some(match => match[2].includes(fact)), 'whole-source chat lost an EPUB chapter')
    }
    observed.push({ sourceOnly, ref: Number(chosen[1]) })
    const reply = JSON.stringify({ outcome: 'answered', answer: sharedPhrase + ' [' + chosen[1] + ']',
      evidence: [{ ref: Number(chosen[1]), quote: sharedPhrase }] })
    const event = (delta, finish_reason = null) =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(event({ content: reply.slice(0, 21) }))
    await delay(15)
    res.end(event({ content: reply.slice(21) }) + event({}, 'stop') + 'data: [DONE]\r\n\r\n')
    return true
  } catch (error) { errors.push(error.stack || String(error)); throw error }
} })

async function launch(dir) {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  return page
}
async function stop() { await app.close(); app = undefined }

try {
  await writeFile(input, makeEpub())
  const seed = await startCore(dataDir)
  let book
  try {
    book = await seed.core.request('POST', '/api/notebooks', { name: bookName })
    await seed.core.request('POST', '/api/providers', { name: '本机章节模型', kind: 'openai', base_url: provider.base_url,
      chat_model: 'epub-fixture', is_default: true })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }
  let page = await launch(dataDir)
  const read = (method, route) => page.evaluate(([verb, url]) => window.notebook.request(verb, url), [method, route])
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const reader = () => page.getByRole('dialog').filter({ has: page.getByRole('navigation', { name: 'EPUB 目录' }) })
  const toc = () => reader().getByRole('navigation', { name: 'EPUB 目录' })
  const body = () => reader().getByRole('region', { name: '章节正文' })
  const sourceDialog = () => page.getByRole('dialog', { name: filename, exact: true })
  const openSource = () => page.locator('.source-open').filter({ hasText: filename }).click()
  async function expectChapter(i, marked = false) {
    await body().getByRole('heading', { name: chapterTitles[i], exact: true }).waitFor()
    assert.equal(await button(toc(), chapterTitles[i]).getAttribute('aria-current'), 'page')
    const text = await body().innerText()
    assert.ok(text.includes(chapterFacts[i]))
    for (let j = 0; j < chapterFacts.length; j++) if (j !== i) assert.ok(!text.includes(chapterFacts[j]))
    if (marked) {
      const highlight = body().locator('mark')
      assert.equal(await highlight.innerText(), sharedPhrase, 'exact shared quote in the selected chapter')
    }
  }
  async function directory() {
    await toc().waitFor()
    const table = await toc().innerText()
    assert.ok(table.indexOf(chapterTitles[0]) >= 0 && table.indexOf(chapterTitles[0]) < table.indexOf(chapterTitles[1]) &&
      table.indexOf(chapterTitles[1]) < table.indexOf(chapterTitles[2]), table)
    for (const title of chapterTitles) await button(toc(), title).waitFor()
  }
  async function savedCitation() {
    await button(page, '查看 ' + noteTitle + ' 的原答与引用').click()
    const origin = page.getByRole('dialog', { name: noteTitle, exact: true }).getByRole('region', { name: '原回答' })
    await origin.getByRole('button', { name: /^查看引用/ }).first().click()
    const resolution = page.getByRole('dialog', { name: /回答中的引用/ })
    await resolution.getByRole('region', { name: '保存的证据摘录' }).getByText(sharedPhrase, { exact: true }).waitFor()
    await resolution.getByRole('button', { name: /去当前段落|打开已核实原件|查看章节原文|打开章节原文/ }).click()
    await expectChapter(1, true)
  }

  await app.evaluate(({ dialog }, selected) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] }) }, input)
  const [job] = await page.evaluate(async id => {
    const selection = await window.notebook.pickImportFiles()
    return window.notebook.importFiles(selection.id, { notebook_ids: [id], transformation_ids: [], embed: false })
  }, book.id)
  const imported = await waitForJob(read, job)
  assert.equal(imported.status, 'completed', imported.error)
  const detail = await read('GET', '/api/sources/' + imported.source_id)
  assert.deepEqual(detail.chapters.map(ch => ch.title), chapterTitles)
  const chars = Array.from(detail.content)
  for (const [i, ch] of detail.chapters.entries()) {
    assert.equal(ch.ordinal, i)
    const slice = chars.slice(ch.start_char, ch.end_char).join('')
    assert.ok(slice.includes(chapterTexts[i]), 'chapter offsets are Unicode scalar positions')
  }

  await page.reload()
  await page.getByTitle(bookName, { exact: true }).click()
  await openSource()
  await directory()
  await button(toc(), chapterTitles[0]).click()
  await expectChapter(0)
  await button(reader(), '下一章').click()
  await expectChapter(1)
  await button(toc(), chapterTitles[2]).click()
  await expectChapter(2)
  await button(reader(), '上一章').click()
  await expectChapter(1)
  await button(reader(), '就本章提问').click()
  await sourceDialog().getByText(chapterTitles[1], { exact: false }).first().waitFor()
  await sourceDialog().getByRole('textbox', { name: '向本章提问' }).fill(question)
  await button(sourceDialog(), '发送本章问题').click()
  const turn = sourceDialog().locator('article[data-turn-id]').filter({ hasText: question })
  await turn.getByRole('button', { name: /^查看引用/ }).first().click()
  await sourceDialog().locator('.source-chat-citation blockquote').filter({ hasText: sharedPhrase }).waitFor()
  await button(sourceDialog(), '查看章节原文').click()
  await expectChapter(1, true)
  await button(reader(), '返回资料对话').click()
  await turn.waitFor()
  await button(sourceDialog(), '关闭窗口').click()

  const chat = page.getByRole('region', { name: '对话', exact: true })
  await page.getByRole('combobox', { name: '批量设置资料上下文' }).selectOption('full')
  await chat.getByRole('combobox', { name: '回答方式' }).selectOption('context')
  await chat.getByRole('textbox', { name: '向资料提问' }).fill(question)
  await button(chat, '发送问题').click()
  const message = chat.locator('article.message.assistant[data-message-id]').filter({ hasText: sharedPhrase })
  await message.getByRole('button', { name: /^查看引用/ }).first().click()
  await expectChapter(1, true)
  await button(reader(), '返回原消息').click()
  await button(message, '保存为笔记').click()
  const form = page.getByRole('dialog', { name: '记录一个发现' })
  await form.getByPlaceholder('笔记标题').fill(noteTitle)
  await button(form, '保存笔记').click()
  await form.waitFor({ state: 'hidden' })
  assert.deepEqual(observed.map(call => call.sourceOnly), [true, false])

  await app.evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }) }, backup)
  await button(page, '导出笔记本').click()
  await page.getByText(/笔记本已导出/).waitFor()
  assert.equal(JSON.parse(await readFile(backup, 'utf8')).notebook.name, bookName)
  await stop()
  page = await launch(dataDir)
  await page.getByTitle(bookName, { exact: true }).click()
  await savedCitation()
  await directory()
  await stop()

  // Native portable import in an entirely empty workspace: the first
  // workspace's source UUIDs, cached renderer state and asset directory are unavailable.
  page = await launch(restoredDir)
  await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, backup)
  await button(page, '导入笔记本').click()
  await page.locator('.source-open').filter({ hasText: filename }).waitFor({ timeout: 30_000 })
  const books = await read('GET', '/api/notebooks')
  assert.equal(books.length, 1)
  assert.notEqual(books[0].id, book.id)
  const copied = await read('GET', '/api/notebooks/' + books[0].id + '/workspace')
  const copySource = copied.sources.find(source => source.title === filename)
  assert.ok(copySource && copySource.id !== imported.source_id)
  const copyDetail = await read('GET', '/api/sources/' + copySource.id)
  assert.deepEqual(copyDetail.chapters, detail.chapters)
  await openSource()
  await directory()
  await button(toc(), chapterTitles[2]).click()
  await expectChapter(2)
  await button(reader(), '关闭窗口').click()
  await savedCitation()
  assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 2)
  assert.deepEqual(errors, [])
  console.log('PASS real EPUB spine and same-file fragments, Unicode chapter ranges, scoped source chat, repeated-quote navigation from ordinary chat and saved note, process restart and native portable restore')
} catch (error) {
  // R2-T26: report the product failure before best-effort diagnostics, so a
  // teardown race can never hide the reason the run failed.
  console.error('EPUB FAILURE:', error.stack || String(error))
  const page = app?.windows()[0]
  if (page) { try { console.error((await page.locator('body').innerText({ timeout: 2000 })).slice(-4500)) } catch { /* page already closed */ } }
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }).catch(cause => console.error('EPUB CLEANUP:', cause.code || cause.message))
  }
}
