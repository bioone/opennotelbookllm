import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'
import { answers, fixtureImages, localVisualProvider, measureVisualPixels, questions, sha256, visualKey } from './visual-answer-fixture.mjs'

const require = createRequire(import.meta.url)
const bookName = '形状和柱高核验'
const area = await mkdtemp(path.join(tmpdir(), 'on-visual-answer-ui-'))
const dataDir = path.join(area, 'workspace')
const originals = path.join(area, 'selected')
const samples = fixtureImages()
const provider = await localVisualProvider()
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
  await page.getByTitle(bookName, { exact: true }).click()
  return page
}

async function displayedHash(image) {
  await image.waitFor()
  const src = await image.evaluate(async el => {
    await el.decode()
    if (el.naturalWidth < 1 || el.naturalHeight < 1) throw new Error('image did not decode')
    return el.currentSrc
  })
  const match = /^data:image\/(?:png|jpeg);base64,(.+)$/.exec(src)
  assert.ok(match, 'expected the verified visual evidence bytes in the reader')
  return sha256(Buffer.from(match[1], 'base64'))
}

try {
  await mkdir(originals)
  const files = await Promise.all(Object.values(samples).map(async ({ name, bytes }) => {
    const file = path.join(originals, name)
    await writeFile(file, bytes)
    return file
  }))
  const seed = await startCore(dataDir)
  let book, openai
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    openai = await request('POST', '/api/providers', { name: '本机图像模型 A', kind: 'openai', base_url: provider.base + '/v1',
      chat_model: 'vision-fixture', is_default: true })
    await request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }
  let page = await launch()
  const call = (method, route, body) => page.evaluate(([verb, url, input]) => window.notebook.request(verb, url, input), [method, route, body])
  const gemini = await call('POST', '/api/providers', { name: '本机图像模型 B', kind: 'gemini', base_url: provider.base + '/v1beta',
    chat_model: 'vision-fixture', api_key: visualKey, is_default: false })
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
  }, files)
  const jobs = await page.evaluate(async id => {
    const selection = await window.notebook.pickImportFiles()
    return window.notebook.importFiles(selection.id, { notebook_ids: [id], transformation_ids: [], embed: false })
  }, book.id)
  assert.equal(jobs.length, 4)
  const deadline = Date.now() + 90_000
  for (;;) {
    const states = await Promise.all(jobs.map(job => call('GET', '/api/jobs/' + job.id)))
    if (states.every(job => !['queued', 'running'].includes(job.status))) {
      for (const job of states) assert.equal(job.status, 'completed', job.error)
      break
    }
    assert.ok(Date.now() < deadline, 'import timeout: ' + JSON.stringify(states))
    await delay(150)
  }
  const base = '/api/notebooks/' + book.id
  const workspace = await call('GET', base + '/workspace')
  const sources = Object.fromEntries(Object.entries(samples).map(([key, sample]) => {
    const item = workspace.sources.find(source => source.title === sample.name)
    assert.ok(item, 'the real import did not publish ' + sample.name)
    return [key, item]
  }))
  assert.notEqual(sources.first.id, sources.second.id)
  for (const key of ['first', 'second', 'shape']) {
    const saved = await call('GET', base + '/sources/' + sources[key].id + '/visual-original')
    assert.equal(saved.sha256, sha256(samples[key].bytes))
    assert.deepEqual(Buffer.from(saved.data_base64, 'base64'), samples[key].bytes)
  }
  const unrelated = await call('POST', '/api/notebooks', { name: '另一本视觉验收笔记本' })
  const pdfHash = await page.evaluate(async ([id, notebookId]) => {
    const bytes = await window.notebook.readSourcePdf(id, notebookId)
    const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  }, [sources.pdf.id, book.id])
  assert.equal(pdfHash, sha256(samples.pdf.bytes))
  assert(await page.evaluate(async ([id, notebookId]) =>
    await window.notebook.readSourcePdf(id, notebookId) === null, [sources.pdf.id, unrelated.id]))
  await page.reload()
  await page.getByTitle(bookName, { exact: true }).click()

  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const visual = () => page.getByRole('dialog', { name: '看图问答', exact: true })
  const evidence = () => visual().getByRole('region', { name: '视觉证据' })
  const result = () => visual().getByRole('region', { name: '视觉回答结果' })
  const reader = key => page.getByRole('dialog', { name: samples[key].name, exact: true })
  async function openQuestion(key, id) {
    // Several readers can return to the previous dialog. Close through their
    // real controls so every new question is opened from a named source.
    for (let i = 0; i < 3 && await page.getByRole('dialog').count(); i++) {
      await button(page.getByRole('dialog').last(), '关闭窗口').click()
    }
    await page.locator('.source-open').filter({ hasText: samples[key].name }).click()
    await button(reader(key), '看图问答').click()
    await visual().getByRole('combobox', { name: '视觉模型' }).selectOption(id)
  }
  async function send(key, q, expected) {
    const before = provider.calls.length
    await visual().getByRole('textbox', { name: '关于图像的问题' }).fill(q)
    await button(visual(), '发送视觉问题').click()
    const answer = result().getByText(expected, { exact: true })
    const failure = visual().getByRole('alert')
    await answer.or(failure).first().waitFor({ timeout: 25_000 })
    assert.ok(await answer.isVisible(), (await failure.allInnerTexts()).join('\n'))
    assert.equal(provider.calls.length, before + 1)
    const sent = provider.calls.at(-1)
    assert.equal(sent.question, q)
    assert.equal(sent.answer, expected)
    const saved = (await call('GET', base + '/visual-answers')).find(a => a.source_id === sources[key].id && a.question === q)
    assert.ok(saved, 'the answer should be persisted under this notebook/source')
    const reply = await call('GET', base + '/visual-answers/' + saved.id)
    assert.equal(reply.outcome, 'answered')
    assert.equal(reply.answer, expected)
    await button(visual(), '查看视觉证据').click()
    assert.equal(await displayedHash(evidence().getByRole('img', { name: '回答时的证据图' })), sent.sha256)
    const stored = await call('GET', base + '/visual-answers/' + saved.id + '/evidence')
    assert.equal(stored.open_current, true)
    assert.equal(stored.original_sha256, sha256(samples[key].bytes))
    assert.equal(stored.sha256, sent.sha256)
    assert.equal(sha256(Buffer.from(stored.data_base64, 'base64')), sent.sha256)
    return { reply, sent }
  }

  for (const [key, q, expected, model] of [
    ['first', questions.bars, answers.first, openai], ['second', questions.bars, answers.second, openai],
    ['shape', questions.shape, answers.shape, gemini],
  ]) {
    await openQuestion(key, model.id)
    assert.equal(await displayedHash(visual().getByRole('img', { name: '提问用原图' })), sha256(samples[key].bytes))
    const { sent } = await send(key, q, expected)
    assert.equal(sent.kind, key === 'shape' ? 'gemini' : 'openai')
    assert.equal(sent.sha256, sha256(samples[key].bytes))
    await button(evidence(), '打开当前原图').click()
    const originalReader = page.getByRole('dialog', { name: '原始图片', exact: true })
    const currentImage = originalReader.locator('img').first()
    assert.equal(await displayedHash(currentImage), sha256(samples[key].bytes))
    await button(originalReader, '返回视觉回答').click()
    await result().getByText(expected, { exact: true }).waitFor()
  }
  assert.ok(provider.calls[0].stats.red.height > provider.calls[0].stats.blue.height)
  assert.ok(provider.calls[1].stats.red.height < provider.calls[1].stats.blue.height)
  assert.deepEqual(provider.calls[2].colors, ['green'])

  await openQuestion('pdf', gemini.id)
  await visual().getByTestId('pdf-visual-canvas').waitFor()
  const selection = visual().getByRole('region', { name: 'PDF 视觉选区' })
  await selection.getByRole('spinbutton', { name: 'PDF 页码' }).fill('2')
  await button(selection, '选区').click()
  const inputs = [
    ['选区左侧百分比', '50'], ['选区顶部百分比', '10'], ['选区宽度百分比', '50'], ['选区高度百分比', '80'],
  ]
  for (const [name, value] of inputs) await selection.getByRole('spinbutton', { name }).fill(value)
  await button(visual(), '使用此选区').click()
  const confirmedCrop = await displayedHash(visual().getByRole('img', { name: '本次发送的 PDF 画面' }))
  const { reply, sent } = await send('pdf', questions.crop, answers.crop)
  assert.equal(reply.page, 2)
  assert.ok(Math.abs(reply.region.x - 0.5) < 0.01 && Math.abs(reply.region.width - 0.5) < 0.01)
  assert.ok(Math.abs(reply.region.y - 0.1) < 0.01 && Math.abs(reply.region.height - 0.8) < 0.01)
  assert.equal(sent.kind, 'gemini')
  assert.deepEqual(sent.colors, ['magenta'], 'the orange square outside the selected crop must never reach the model')
  assert.equal(sent.sha256, confirmedCrop)
  assert.notEqual(sent.sha256, pdfHash)
  await button(evidence(), '打开当前 PDF 页').click()
  const pdfReader = page.getByRole('dialog', { name: '原图所在 PDF 页面', exact: true })
  await pdfReader.getByTestId('pdf-anchor').waitFor({ timeout: 25_000 })
  assert.equal(await pdfReader.getByLabel('跳转页码').inputValue(), '2')
  const pdfCanvas = pdfReader.locator('canvas.pdf-page-canvas')
  const [surface, highlight] = await Promise.all([pdfCanvas.boundingBox(), pdfReader.getByTestId('pdf-anchor').boundingBox()])
  const drawn = { x: (highlight.x - surface.x) / surface.width, y: (highlight.y - surface.y) / surface.height,
    width: highlight.width / surface.width, height: highlight.height / surface.height }
  for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(drawn[key] - reply.region[key]) < 0.025,
    `the reopened original highlighted ${key}=${drawn[key]}, stored crop ${reply.region[key]}`)
  const rendered = await pdfCanvas.evaluate(canvas => canvas.toDataURL('image/png').split(',')[1])
  assert.deepEqual((await measureVisualPixels(Buffer.from(rendered, 'base64'))).colors, ['magenta', 'orange'])
  await button(pdfReader, '返回视觉回答').click()

  await call('DELETE', base + '/sources/' + sources.shape.id)
  await app.close()
  app = undefined
  page = await launch()
  const studio = page.getByRole('region', { name: '工作室' })
  await button(studio, '打开视觉回答 ' + questions.shape).click()
  await result().getByText(answers.shape, { exact: true }).waitFor()
  await button(visual(), '查看视觉证据').click()
  assert.equal(await displayedHash(evidence().getByRole('img', { name: '回答时的证据图' })), sha256(samples.shape.bytes))
  const [historyEntry] = await call('GET', base + '/sources/' + sources.shape.id + '/visual-answers')
  assert.equal((await call('GET', base + '/visual-answers/' + historyEntry.id + '/evidence')).open_current, false)
  assert.equal(await button(evidence(), '打开当前原图').count(), 0)
  assert.equal(provider.calls.length, 4, 'opening saved answers after a restart must not send their images again')
  assert.deepEqual(provider.errors, [])
  console.log('PASS imported three distinct original PNGs and a two-page PDF; identical labels produced opposite measured bar-height answers, a textless triangle was recognized, only the selected page-two crop reached the model, and detached evidence survived restart')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts())
  if (provider.errors.length) console.error(provider.errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
