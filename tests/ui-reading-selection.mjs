// Phase-3 task-links, first slice, desktop evidence: a passage selected while
// reading becomes first-class evidence. Selecting in an EPUB chapter and on a
// PDF page offers 保存为笔记 / 提问 / 生成卡片 (cards only with a deck target),
// saving a note keeps the exact quote plus its source, parse version and
// locator, and the note's 回到原文 reopens the reader at that place — including
// after the whole app is restarted. A selection never travels between sources.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore, waitForJob } from './fixtures.mjs'
import { chapterFacts, chapterTitles, makeEpub, sharedPhrase } from './epub-chapter-fixture.mjs'
import { twoColumnPdf, TWO_COLUMN_BLOCKS } from './doc-block-fixture.mjs'

const require = createRequire(import.meta.url)
const bookName = '阅读选段验收'
const epubName = 'survey-guide.epub'
const pdfName = 'two-column.pdf'
const epubNote = '东门选段的证据'
const pdfNote = '左栏选段的证据'
const degradedNote = '无时间码选段'
const area = await mkdtemp(path.join(tmpdir(), 'on-reading-selection-'))
const dataDir = path.join(area, 'workspace')
const epubPath = path.join(area, epubName)
const pdfPath = path.join(area, pdfName)
let app
const errors = []
const askQuestions = []
const cardPrompts = []

const provider = await mockProvider({
  reply(body) {
    const system = String(body.messages[0].content)
    if (system.includes('学习卡编辑')) {
      const prompt = String(body.messages.at(-1).content)
      cardPrompts.push(prompt)
      return JSON.stringify({ cards: [1, 2, 3].map(n => ({ prompt: `选段问题 ${n}`, answer: `选段答案 ${n}`, citation: sharedPhrase })) })
    }
    return '选段问答。'
  },
  stream: async (body, res) => {
    if (body.stream !== true) return false
    try {
      const current = String(body.messages.at(-1).content)
      askQuestions.push(current)
      const refs = [...current.matchAll(/\[(\d+)\][^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/g)]
      const chosen = refs.find(match => match[2].includes(sharedPhrase))
      assert.ok(chosen, 'the chapter question must carry the selected passage as evidence')
      const reply = JSON.stringify({
        outcome: 'answered', answer: sharedPhrase + ' [' + chosen[1] + ']',
        evidence: [{ ref: Number(chosen[1]), quote: sharedPhrase }],
      })
      const event = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(event({ content: reply }))
      res.end(event({}, 'stop') + 'data: [DONE]\r\n\r\n')
      return true
    } catch (error) { errors.push(error.stack || String(error)); throw error }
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
  page.setDefaultTimeout(20_000)
  await page.waitForURL('notebook://app/index.html')
  return page
}
async function stop() { await app.close(); app = undefined }

// A real DOM selection over the first text node that contains `text`, followed
// by the mouseup the reader listens for — the same path a dragging user takes.
async function selectText(page, container, text) {
  return page.evaluate(([selector, wanted]) => {
    const host = document.querySelector(selector)
    if (!host) return false
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const at = node.textContent.indexOf(wanted)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + wanted.length)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      host.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return true
    }
    return false
  }, [container, text])
}

async function importWithPicker(page, bookId, file) {
  await app.evaluate(({ dialog }, selected) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] }) }, file)
  const read = (method, route, body) => page.evaluate(([verb, url, value]) => window.notebook.request(verb, url, value), [method, route, body])
  const [job] = await page.evaluate(async id => {
    const selection = await window.notebook.pickImportFiles()
    return window.notebook.importFiles(selection.id, { notebook_ids: [id], transformation_ids: [], embed: false })
  }, bookId)
  const settled = await waitForJob(read, job)
  assert.equal(settled.status, 'completed', settled.error)
  return settled
}

try {
  await writeFile(epubPath, makeEpub())
  await writeFile(pdfPath, twoColumnPdf())
  const seed = await startCore(dataDir)
  let book
  try {
    book = await seed.core.request('POST', '/api/notebooks', { name: bookName })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
    // A transcript without pages, chapters or timecodes: a repeated sentence has
    // no unique position, so the saved selection may only keep its char range.
    const transcript = await seed.core.request('POST', '/api/sources', {
      notebook_id: book.id, title: '无时间码转写', kind: 'text', content: '同一句话。\n中间。\n同一句话。',
    })
    const transcriptDetail = await seed.core.request('GET', `/api/sources/${transcript.id}`)
    await seed.core.request('POST', '/api/notes', {
      notebook_id: book.id, kind: 'manual', title: degradedNote, content: '同一句话。',
      request_id: crypto.randomUUID(),
      selection: { kind: 'text', source_id: transcript.id, version_id: transcriptDetail.source.version_id, quote: '同一句话。', source_start_char: 0, page: null },
    })
  } finally { await seed.cleanup() }

  let page = await launch()
  const read = (method, route, body) => page.evaluate(([verb, url, value]) => window.notebook.request(verb, url, value), [method, route, body])
  const reader = () => page.getByRole('dialog').filter({ has: page.getByRole('navigation', { name: 'EPUB 目录' }) })
  const body = () => reader().getByRole('region', { name: '章节正文' })
  const sourceDialog = name => page.getByRole('dialog', { name, exact: true })
  const openSource = name => page.locator('.source-open').filter({ hasText: name }).first().click()
  const actions = () => page.getByTestId('reading-selection-actions')
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  let epubSourceId, pdfSourceId

  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  const epubImport = await importWithPicker(page, book.id, epubPath)
  epubSourceId = epubImport.source_id
  const pdfImport = await importWithPicker(page, book.id, pdfPath)
  pdfSourceId = pdfImport.source_id
  await page.reload()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()

  // ---- Without a model there is no deck target, so 生成卡片 is hidden. ----
  await openSource(epubName)
  await reader().getByRole('navigation', { name: 'EPUB 目录' }).waitFor()
  await button(reader(), chapterTitles[1]).click()
  await body().getByRole('heading', { name: chapterTitles[1], exact: true }).waitFor()
  assert.ok(await selectText(page, '.epub-prose', sharedPhrase), 'the chapter passage was not selectable')
  await actions().waitFor()
  assert.equal(await actions().getByRole('button', { name: '保存为笔记', exact: true }).count(), 1)
  assert.equal(await actions().getByRole('button', { name: '提问', exact: true }).count(), 1)
  assert.equal(await actions().getByRole('button', { name: '生成卡片', exact: true }).count(), 0, 'no model means no card target')
  await button(actions(), '关闭选段操作').click()
  await actions().waitFor({ state: 'hidden' })
  await button(reader(), '关闭窗口').click()

  // ---- With a model, all three actions are offered. ----
  const model = await read('POST', '/api/providers', {
    name: '选段模型', kind: 'openai', base_url: provider.base_url, chat_model: 'selection-fixture', is_default: true,
  })
  await page.reload()
  await page.getByTitle(bookName, { exact: true }).click()
  await openSource(epubName)
  await reader().getByRole('navigation', { name: 'EPUB 目录' }).waitFor()
  await button(reader(), chapterTitles[1]).click()
  await body().getByRole('heading', { name: chapterTitles[1], exact: true }).waitFor()
  assert.ok(await selectText(page, '.epub-prose', sharedPhrase))
  await actions().waitFor()
  assert.equal(await actions().getByRole('button', { name: '生成卡片', exact: true }).count(), 1)

  // ---- Ask: the existing source chat opens prefilled with the quote. ----
  // A chapter switch must not carry the selection along.
  await button(reader(), '下一章').click()
  await actions().waitFor({ state: 'hidden' })
  await button(reader(), chapterTitles[1]).click()
  assert.ok(await selectText(page, '.epub-prose', sharedPhrase))
  await actions().waitFor()
  await button(actions(), '提问').click()
  const composer = sourceDialog(epubName).getByRole('textbox', { name: '向本章提问' })
  await composer.waitFor()
  assert.ok((await composer.inputValue()).includes(sharedPhrase), 'the question must be prefilled with the selected quote')
  await button(sourceDialog(epubName), '发送本章问题').click()
  await sourceDialog(epubName).locator('article[data-turn-id]').filter({ hasText: sharedPhrase }).waitFor({ timeout: 30_000 })
  const sessions = await read('GET', `/api/notebooks/${book.id}/sources/${epubSourceId}/chat/sessions`)
  const turns = await read('GET', `/api/notebooks/${book.id}/sources/${epubSourceId}/chat/sessions/${sessions[0].id}`)
  assert.ok(turns.turns.at(-1).question.includes(sharedPhrase), 'the stored question carries the selection')
  assert.ok(askQuestions.at(-1).includes(sharedPhrase), 'the model request carried the selected passage')

  // ---- Save as note: prefilled quote, then the source reopens at its chapter. ----
  await button(sourceDialog(epubName), '关闭窗口').click()
  await openSource(epubName)
  await reader().getByRole('navigation', { name: 'EPUB 目录' }).waitFor()
  await button(reader(), chapterTitles[1]).click()
  assert.ok(await selectText(page, '.epub-prose', sharedPhrase))
  await actions().waitFor()
  await button(actions(), '保存为笔记').click()
  const form = page.getByRole('dialog', { name: '记录一个发现', exact: true })
  await form.getByPlaceholder('笔记标题').fill(epubNote)
  assert.ok((await form.getByLabel('笔记正文').inputValue()).includes(sharedPhrase))
  await button(form, '保存笔记').click()
  await form.waitFor({ state: 'hidden' })
  // 保存 returns to the reader, at the same chapter.
  await body().getByRole('heading', { name: chapterTitles[1], exact: true }).waitFor()
  await button(reader(), '关闭窗口').click()

  // ---- Reopen the note: the excerpt is there and 回到原文 lands on it. ----
  const studio = page.getByRole('region', { name: '工作室' })
  await studio.locator('.note-card').filter({ hasText: epubNote }).waitFor()
  await button(page, `查看 ${epubNote} 的原答与引用`).click()
  const origin = page.getByRole('dialog', { name: epubNote, exact: true })
  const excerpt = origin.getByTestId('note-selection-excerpt')
  await excerpt.filter({ hasText: sharedPhrase }).waitFor()
  await button(excerpt, '回到原文').click()
  await body().locator('mark').filter({ hasText: sharedPhrase }).waitFor()
  await button(reader(), '关闭窗口').click()

  // ---- Turn the selection into cards: exactly three, only from the range. ----
  await openSource(epubName)
  await reader().getByRole('navigation', { name: 'EPUB 目录' }).waitFor()
  await button(reader(), chapterTitles[1]).click()
  assert.ok(await selectText(page, '.epub-prose', sharedPhrase))
  await actions().waitFor()
  await button(actions(), '生成卡片').click()
  const study = page.getByRole('dialog', { name: '学习卡片', exact: true })
  await study.getByRole('heading', { name: '选段问题 1', exact: true }).waitFor({ timeout: 45_000 })
  await study.getByText(/第 1 张 \/ 3/).waitFor()
  assert.ok(cardPrompts.at(-1).includes(sharedPhrase), 'the card request carried the selected range')
  assert.ok(!cardPrompts.at(-1).includes(chapterFacts[0]), 'the card request must not carry another chapter')
  await button(study, '关闭窗口').click()

  // ---- PDF: the text layer makes a page passage selectable, and the saved
  // box returns to the same page after the note is reopened. ----
  await openSource(pdfName)
  const pdfDialog = sourceDialog(pdfName)
  await button(pdfDialog, 'PDF 页面').click()
  await pdfDialog.locator('.pdf-text-layer span').first().waitFor({ timeout: 30_000 })
  const picked = await page.evaluate(() => {
    const span = [...document.querySelectorAll('.pdf-text-layer span')]
      .find(item => item.textContent.includes('Left column first line'))
    if (!span) return null
    const range = document.createRange()
    range.selectNodeContents(span)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    span.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    return span.textContent
  })
  assert.ok(picked, 'the PDF text layer did not expose the passage')
  await actions().waitFor()
  await button(actions(), '保存为笔记').click()
  const pdfForm = page.getByRole('dialog', { name: '记录一个发现', exact: true })
  await pdfForm.getByPlaceholder('笔记标题').fill(pdfNote)
  assert.ok((await pdfForm.getByLabel('笔记正文').inputValue()).includes(picked))
  await button(pdfForm, '保存笔记').click()
  await pdfForm.waitFor({ state: 'hidden' })
  await button(pdfDialog, '关闭窗口').click()
  await studio.locator('.note-card').filter({ hasText: pdfNote }).waitFor()
  await button(page, `查看 ${pdfNote} 的原答与引用`).click()
  const pdfOrigin = page.getByRole('dialog', { name: pdfNote, exact: true })
  await button(pdfOrigin.getByTestId('note-selection-excerpt'), '回到原文').click()
  const reopened = page.getByRole('dialog', { name: pdfName, exact: true })
  await reopened.getByTestId('pdf-anchor').waitFor({ timeout: 30_000 })
  assert.equal(await reopened.getByLabel('跳转页码').inputValue(), '1')
  await button(reopened, '关闭窗口').click()

  // ---- A passage with no page, chapter or timecode degrades to what is known:
  // the char range stays readable and the return path refuses to invent a spot. ----
  await studio.locator('.note-card').filter({ hasText: degradedNote }).waitFor()
  await button(page, `查看 ${degradedNote} 的原答与引用`).click()
  const degradedOrigin = page.getByRole('dialog', { name: degradedNote, exact: true })
  const degradedExcerpt = degradedOrigin.getByTestId('note-selection-excerpt')
  await degradedExcerpt.filter({ hasText: '同一句话。' }).waitFor()
  await degradedOrigin.getByTestId('selection-locator').filter({ hasText: '无页码或时间码' }).waitFor()
  await button(degradedExcerpt, '回到原文').click()
  await degradedOrigin.getByTestId('selection-return-notice').filter({ hasText: '字符位置' }).waitFor()
  assert.equal(await reader().count(), 0, 'a degraded selection must not open an invented position')
  await button(degradedOrigin, '完成').click()

  // ---- A selection must never carry into the next source. ----
  await openSource(epubName)
  await reader().getByRole('navigation', { name: 'EPUB 目录' }).waitFor()
  await button(reader(), chapterTitles[1]).click()
  assert.ok(await selectText(page, '.epub-prose', sharedPhrase))
  await actions().waitFor()
  await button(reader(), '关闭窗口').click()
  await openSource(pdfName)
  await sourceDialog(pdfName).waitFor()
  await actions().waitFor({ state: 'hidden' })
  assert.equal(await actions().count(), 0, 'a selection must not survive its reader or reach another source')
  await button(sourceDialog(pdfName), '关闭窗口').click()

  // ---- Restart the whole app: the note still returns to the saved place. ----
  await stop()
  page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await page.getByRole('region', { name: '工作室' }).locator('.note-card').filter({ hasText: epubNote }).waitFor()
  await page.getByRole('button', { name: `查看 ${epubNote} 的原答与引用`, exact: true }).click()
  const afterRestart = page.getByRole('dialog', { name: epubNote, exact: true })
  await button(afterRestart.getByTestId('note-selection-excerpt'), '回到原文').click()
  await page.getByRole('region', { name: '章节正文' }).locator('mark').filter({ hasText: sharedPhrase }).waitFor()
  await button(page.getByRole('dialog').filter({ has: page.getByRole('navigation', { name: 'EPUB 目录' }) }), '关闭窗口').click()

  assert.ok(model.id)
  assert.equal(epubSourceId !== pdfSourceId, true)
  assert.deepEqual(errors, [])
  console.log('PASS reading selection: EPUB and PDF passages save exact excerpts with pinned versions, the note returns to the saved chapter/page after an app restart, ask is prefilled with the quote, cards stay inside the selected range, and no selection crosses sources')
} catch (error) {
  console.error('READING SELECTION FAILURE:', error.stack || String(error))
  const page = app?.windows()[0]
  if (page) { try { console.error((await page.locator('body').innerText({ timeout: 2000 })).slice(-4500)) } catch { /* page already closed */ } }
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }).catch(cause => console.error('READING CLEANUP:', cause.code || cause.message))
  }
}
