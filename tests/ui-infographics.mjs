import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore, waitForJob } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'
import { createRecognizer } from '../apps/desktop/electron/ocr.mjs'

const require = createRequire(import.meta.url)
const bookName = '两站数据复核'
const posterTitle = 'Field readings'
const csvName = 'monitor.csv'
const noteTitle = 'Field notes'
const noteQuote = 'Both stations were sampled at noon.'
const noteText = 'Survey log. ' + noteQuote + ' The notes were signed the same day.'
const csv = 'Station,Value\r\nValley,42 mM\r\nRidge,68 mM\r\n'
const area = await mkdtemp(path.join(tmpdir(), 'on-infographic-ui-'))
const dataDir = path.join(area, 'workspace')
const csvFile = path.join(area, csvName)
const posterBrief = 'Compare the two supported readings using their stated units.'
let app
const provider = await mockProvider({ reply(body) {
  assert.ok(body.messages[0].content.startsWith('Infographic generation.'))
  const prompt = JSON.parse(body.messages.at(-1).content)
  assert.deepEqual([prompt.title, prompt.orientation, prompt.detail, prompt.style, prompt.language],
    [posterTitle, 'landscape', 'detailed', 'technical', 'en'])
  const cite = (title, quote) => {
    const item = prompt.evidence.find(ref => ref.title === title && ref.excerpt.includes(quote))
    assert.ok(item, 'actual prompt missing ' + quote)
    return { ref: item.ref, quote }
  }
  return JSON.stringify({ cards: [
    { heading: 'Valley sample', body: 'The valley reading was 42 mM.', citations: [cite(csvName, 'Valley,42 mM')],
      metric: { label: 'Valley', value: '42', unit: 'mM' } },
    { heading: 'Ridge sample', body: 'The ridge reading was 68 mM.', citations: [cite(csvName, 'Ridge,68 mM')],
      metric: { label: 'Ridge', value: '68', unit: 'mM' } },
    { heading: 'Sampling time', body: noteQuote, citations: [cite(noteTitle, noteQuote)] },
  ] })
} })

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

// Parse a standalone downloaded document, outside the application's chart
// builder. Render it at its native size to resolve transforms on nested groups.
async function parseSvg(page, markup) {
  return page.evaluate(text => {
    const parsed = new DOMParser().parseFromString(text, 'image/svg+xml')
    if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg') throw new Error('Invalid SVG export')
    const svg = document.importNode(parsed.documentElement, true)
    const view = svg.viewBox.baseVal
    const host = document.createElement('div')
    Object.assign(host.style, { position: 'fixed', left: '-20000px', top: '0', width: view.width + 'px', height: view.height + 'px', pointerEvents: 'none' })
    host.append(svg); document.body.append(host)
    try {
      const chart = svg.querySelector('[data-comparison-unit="mM"]')
      if (!chart) throw new Error('Missing mM comparison in exported SVG')
      const intoView = svg.getScreenCTM().inverse()
      const bars = Array.from(chart.querySelectorAll('rect[data-metric-bar]'), bar => {
        const box = bar.getBBox()
        const matrix = intoView.multiply(bar.getScreenCTM())
        const start = new DOMPoint(box.x, box.y).matrixTransform(matrix)
        const end = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix)
        return { value: bar.getAttribute('data-value'), original: bar.getAttribute('data-original-value'),
          edited: bar.getAttribute('data-edited'), x: start.x, y: start.y, width: end.x - start.x,
          height: end.y - start.y, fill: getComputedStyle(bar).fill }
      })
      return { width: view.width, height: view.height, bars, max: Number(chart.getAttribute('data-domain-max')),
        zero: chart.querySelector('line[data-zero-axis]') !== null,
        labels: Array.from(svg.querySelectorAll('text'), item => item.textContent).join(' ') }
    } finally { host.remove() }
  }, markup)
}

async function inspectPng(bytes, diagram) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(bytes.toString('ascii', 12, 16), 'IHDR')
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
  assert.ok(width > height)
  assert.equal(width / height, diagram.width / diagram.height)
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(await loadImage(bytes), 0, 0)
  const palette = createCanvas(1, 1).getContext('2d')
  const pixel = (x, y) => Array.from(ctx.getImageData(Math.round(x * width / diagram.width),
    Math.round(y * height / diagram.height), 1, 1).data)
  for (const bar of diagram.bars) {
    palette.fillStyle = bar.fill; palette.fillRect(0, 0, 1, 1)
    const rgba = Array.from(palette.getImageData(0, 0, 1, 1).data)
    const actual = pixel(bar.x + 0.6 * bar.width, bar.y + bar.height / 2)
    assert.ok(actual.every((value, i) => Math.abs(value - rgba[i]) <= 6),
      `PNG bar ${bar.value} pixels ${actual} do not match SVG ${rgba}`)
  }
  const recognizer = createRecognizer()
  try {
    const printed = (await recognizer.text(bytes)).toUpperCase().replace(/[^A-Z0-9]/g, '')
    for (const number of ['142', '68', '42']) assert.ok(printed.includes(number), 'PNG OCR missing ' + number + ': ' + printed)
  } finally { await recognizer.close() }
  return { width, height }
}

try {
  await writeFile(csvFile, csv, 'utf8')
  const seed = await startCore(dataDir)
  let book, model
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    model = await request('POST', '/api/providers', { name: '本机信息图生成测试', kind: 'openai',
      base_url: provider.base_url, chat_model: 'infographic-fixture', is_default: true })
    await request('POST', '/api/sources', { notebook_id: book.id, title: noteTitle, content: noteText, kind: 'text' })
    await request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }

  let page = await launch()
  const request = (method, route) => page.evaluate(([verb, url]) => window.notebook.request(verb, url), [method, route])
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, csvFile)
  const [job] = await page.evaluate(async id => {
    const selection = await window.notebook.pickImportFiles()
    return window.notebook.importFiles(selection.id, { notebook_ids: [id], transformation_ids: [], embed: false })
  }, book.id)
  const imported = await waitForJob(request, job)
  assert.equal(imported.status, 'completed', imported.error)
  await page.reload()
  await page.getByTitle(bookName, { exact: true }).click()
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '信息图', exact: true })
  const card = i => dialog().getByRole('region', { name: '卡片 ' + i, exact: true })
  const preview = () => dialog().getByRole('img', { name: '信息图预览', exact: true })
  const liveDiagram = async () => {
    const src = await preview().getAttribute('src')
    assert.match(src, /^data:image\/svg\+xml[^,]*,/)
    return parseSvg(page, decodeURIComponent(src.slice(src.indexOf(',') + 1)))
  }
  const download = (kind, file) => readElectronDownload(app, button(dialog(), '下载 ' + kind), path.join(area, file))

  await button(studio(), '新建信息图').click()
  await dialog().getByLabel('信息图标题').fill(posterTitle)
  await dialog().getByRole('combobox', { name: '生成模型' }).selectOption(model.id)
  await dialog().getByRole('combobox', { name: '画布方向' }).selectOption('landscape')
  await dialog().getByRole('combobox', { name: '详略' }).selectOption('detailed')
  await dialog().getByRole('combobox', { name: '视觉风格' }).selectOption('technical')
  await dialog().getByLabel('输出语言').fill('en')
  await dialog().getByLabel('创作要求').fill(posterBrief)
  for (const name of [csvName, noteTitle]) await dialog().getByRole('checkbox', { name, exact: true }).check()
  await button(dialog(), '生成信息图').click()
  await card(1).waitFor()
  assert.equal(await card(3).getByLabel('卡片正文').inputValue(), noteQuote)
  await card(3).getByRole('button', { name: /^核对引用 .*Field notes$/ }).click()
  const noteSnapshot = dialog().getByRole('region', { name: '卡片引用快照' })
  await noteSnapshot.getByText(noteQuote, { exact: true }).waitFor()
  await button(noteSnapshot, '打开当前原文').click()
  const noteReader = page.getByRole('dialog', { name: noteTitle, exact: true })
  await noteReader.locator('.reader-chunk.highlighted').getByText(noteText, { exact: true }).waitFor()
  await button(noteReader, '返回信息图').click()

  async function checkCell(i, coord, raw) {
    await button(card(i), '查看原表单元格').click()
    const reader = page.getByRole('dialog', { name: csvName, exact: true })
    const original = reader.getByRole('button', { name: 'CSV!' + coord, exact: true, pressed: true })
    await original.getByText(raw, { exact: true }).waitFor()
    await button(reader, '返回信息图').click()
  }
  await checkCell(1, 'B2', '42 mM')
  await checkCell(2, 'B3', '68 mM')
  const before = await liveDiagram()
  assert.ok(before.zero && before.width > before.height)
  assert.equal(before.bars.length, 2)
  assert.ok(before.bars.find(bar => bar.value === '42').width < before.bars.find(bar => bar.value === '68').width)
  await card(1).getByLabel('展示数值').fill('142')
  await button(dialog(), '保存信息图').click()
  await card(1).getByText('人工已修改', { exact: true }).first().waitFor()
  const after = await liveDiagram()
  const changed = after.bars.find(bar => bar.value === '142')
  const ridge = after.bars.find(bar => bar.value === '68')
  assert.equal(changed.original, '42')
  assert.equal(changed.edited, 'true')
  assert.ok(after.max > before.max && changed.width > ridge.width)
  assert.ok(ridge.width < before.bars.find(bar => bar.value === '68').width)
  const zoom = dialog().getByLabel('缩放比例')
  const originalZoom = parseInt(await zoom.innerText(), 10)
  const beforeZoom = (await preview().boundingBox()).width
  await button(dialog(), '放大').click()
  assert.ok(parseInt(await zoom.innerText(), 10) > originalZoom)
  assert.ok((await preview().boundingBox()).width > beforeZoom + 2)

  const svg = await download('SVG', 'poster.svg')
  const png = await download('PNG', 'poster.png')
  assert.match(svg.name, /\.svg$/i)
  assert.match(png.name, /\.png$/i)
  const exported = await parseSvg(page, svg.bytes.toString('utf8'))
  assert.deepEqual(exported.bars, after.bars)
  assert.equal(exported.max, after.max)
  for (const label of [posterTitle, csvName, noteTitle, 'CSV!B2', 'CSV!B3', 'Sources', 'Evidence']) {
    assert.ok(exported.labels.includes(label), 'exported SVG missing ' + label)
  }
  assert.match(exported.labels, /Original value\s*[:：]?\s*42\s*mM/i)
  assert.doesNotMatch(exported.labels, /\p{Script=Han}/u, 'the English fixture should have English template labels')
  const raster = await inspectPng(png.bytes, exported)

  await app.close()
  app = undefined
  page = await launch()
  await button(studio(), '打开信息图 ' + posterTitle).click()
  assert.equal(await card(1).getByLabel('展示数值').inputValue(), '142')
  const restored = await liveDiagram()
  assert.deepEqual(restored.bars, after.bars)
  await checkCell(1, 'B2', '42 mM')
  assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 1)
  if (process.env.ON_INFOGRAPHIC_SAMPLE_OUT) await copyFile(path.join(area, 'poster.png'), process.env.ON_INFOGRAPHIC_SAMPLE_OUT)
  console.log(`PASS created a technical landscape infographic from CSV and text, opened precise sources, changed 42 to 142 mM with original intact, rescaled the two bars and axis, zoomed, checked native SVG and ${raster.width}x${raster.height} PNG geometry/OCR, and reopened the saved edit`)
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
