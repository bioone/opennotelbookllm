import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, resizeWindow, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-map-ui-'))
const dataDir = path.join(area, 'workspace')
const mapTitle = '观测台的两项记录'
const branchTitle = '晴天观测'
const leafTitle = '正午云量'
const editedTitle = '正午云量复核'
const notebookName = '思维导图端到端验收'
const sources = [
  { title: '观测台甲', quote: '晨间风向为正东。', context: '上午八点天气晴朗。' },
  { title: '观测台乙', quote: '正午云量为二成。', context: '这条记录来自正午十二点的观测。' },
]
let app
const allowReply = Promise.withResolvers()
const provider = await mockProvider({ async reply(body) {
  const prompt = JSON.parse(body.messages.at(-1).content)
  // Use the actual excerpts the service sent. A missing or incorrectly scoped
  // source cannot accidentally pass because a canned reply guessed its number.
  assert.deepEqual(prompt.evidence.map(item => item.title).sort(), sources.map(item => item.title).sort())
  const [first, second] = sources.map(source => {
    const item = prompt.evidence.find(ref => ref.title === source.title && ref.excerpt.includes(source.quote))
    assert.ok(item, 'missing evidence for ' + source.title)
    return { ref: item.ref, quote: source.quote }
  })
  await allowReply.promise
  return JSON.stringify({
    title: '两站天气', summary: '分时观测结果', citations: [first],
    children: [{ title: branchTitle, summary: '同日两项观测', citations: [first], children: [
      { title: leafTitle, summary: '正午观测站的云量记录', citations: [second], children: [] },
    ] }],
  })
} })

try {
  const seed = await startCore(dataDir)
  let book, model, leafSourceId
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: notebookName })
    model = await request('POST', '/api/providers', {
      name: '本机观测测试', kind: 'openai', base_url: provider.base_url, chat_model: 'map-fixture', is_default: true,
    })
    for (const source of sources) {
      const saved = await request('POST', '/api/sources', {
        notebook_id: book.id, title: source.title, kind: 'text', content: source.context + source.quote,
      })
      if (source === sources[1]) leafSourceId = saved.id
    }
  } finally { await seed.cleanup() }

  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(12_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(notebookName, { exact: true }).click()
  const studio = page.getByRole('region', { name: '工作室' })
  const dialog = page.getByRole('dialog', { name: '思维导图', exact: true })
  const inspector = dialog.getByRole('region', { name: '节点详情' })
  const snapshot = dialog.getByRole('region', { name: '节点引用快照' })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const node = title => button(dialog, '选择节点 ' + title)
  async function revealLeaf(title) {
    if (await node(title).isVisible()) return
    const expandBranch = button(dialog, '展开 ' + branchTitle)
    if (!await expandBranch.isVisible()) await button(dialog, '展开 两站天气').click()
    await expandBranch.click()
    await node(title).waitFor()
  }

  await button(studio, '新建思维导图').click()
  await dialog.getByRole('textbox', { name: '导图标题' }).fill(mapTitle)
  await dialog.getByRole('combobox', { name: '生成模型' }).selectOption(model.id)
  for (const source of sources) {
    await dialog.getByRole('checkbox', { name: source.title, exact: true }).check()
  }
  await button(dialog, '生成思维导图').click()
  // Hold the provider reply until a real task receipt makes cancellation
  // available. Closing detaches from the job while the form stays read-only.
  try {
    await button(dialog, '取消任务').waitFor()
    assert.equal(await button(dialog, '取消任务').isEnabled(), true)
    assert.equal(await button(dialog, '关闭窗口').isEnabled(), true)
    assert.equal(await dialog.getByRole('textbox', { name: '导图标题' }).isDisabled(), true)
  } finally { allowReply.resolve() }
  await node('两站天气').waitFor({ timeout: 20_000 })
  await revealLeaf(leafTitle)
  await button(dialog, '收起 ' + branchTitle).click()
  await node(leafTitle).waitFor({ state: 'hidden' })
  await button(dialog, '展开 ' + branchTitle).click()
  await node(leafTitle).click()
  await inspector.getByText('正午观测站的云量记录', { exact: true }).waitFor()
  const zoomLabel = dialog.getByLabel('缩放比例')
  const initialZoom = parseInt(await zoomLabel.innerText(), 10)
  const originalWidth = (await node(leafTitle).boundingBox()).width
  await button(dialog, '放大').click()
  const magnification = parseInt(await zoomLabel.innerText(), 10) / initialZoom
  assert.ok(magnification > 1)
  assert.ok(Math.abs((await node(leafTitle).boundingBox()).width - originalWidth * magnification) < 2)
  await button(dialog, '缩小').click()
  assert.equal(parseInt(await zoomLabel.innerText(), 10), initialZoom)

  const verifyEvidence = () => inspector.getByRole('button', { name: /^核对引用 .*观测台乙$/ }).click()
  await verifyEvidence()
  await snapshot.getByText(sources[1].quote, { exact: true }).waitFor()
  await button(snapshot, '打开当前原文').click()
  const reader = page.getByRole('dialog', { name: sources[1].title, exact: true })
  await reader.locator('.reader-chunk.highlighted').getByText(sources[1].context + sources[1].quote, { exact: true }).waitFor()
  await button(reader, '返回思维导图').click()
  await button(inspector, '编辑节点标题').click()
  await inspector.getByRole('textbox', { name: '节点标题' }).fill(editedTitle)
  await button(inspector, '保存标题').click()
  await node(editedTitle).waitFor()

  await page.reload()
  await page.getByTitle(notebookName, { exact: true }).click()
  const draft = '还要核对记录时间。'
  const chat = page.getByRole('region', { name: '对话', exact: true })
  const composer = chat.getByRole('textbox', { name: '向资料提问' })
  await composer.fill(draft)
  await button(studio, '打开思维导图 ' + mapTitle).click()
  await node('两站天气').waitFor()
  await revealLeaf(editedTitle)
  await node(editedTitle).click()
  await inspector.getByText('人工已编辑', { exact: true }).waitFor()
  await verifyEvidence()
  await snapshot.getByText(sources[1].quote, { exact: true }).waitFor()
  // R2-T26: at every supported width the button's own center must be what a
  // click hits, so an overlay cannot silently swallow the export.
  for (const width of [1000, 1190, 1280]) {
    await resizeWindow(app, page, width, 900)
    await page.waitForFunction(expected => window.innerWidth === expected, width)
    const exportButton = button(dialog, '导出 PNG')
    const box = await exportButton.boundingBox()
    assert.ok(box && box.width > 0 && box.height > 0, `the export button must be laid out at ${width}px`)
    const hit = await page.evaluate(([x, y]) => {
      const element = document.elementFromPoint(x, y)
      const owner = element?.closest('button')
      return { element: element?.tagName ?? null, button: owner?.textContent?.trim() ?? null }
    }, [box.x + box.width / 2, box.y + box.height / 2])
    assert.equal(hit.button, '导出 PNG', `at ${width}px the button center must receive the click: ${JSON.stringify(hit)}`)
  }
  const png = await readElectronDownload(app, button(dialog, '导出 PNG'), path.join(area, 'map.png'))
  assert.match(png.name, /\.png$/i)
  assert.equal(png.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.bytes.toString('ascii', 12, 16), 'IHDR')
  assert.ok(png.bytes.readUInt32BE(16) > 100 && png.bytes.readUInt32BE(20) > 100)
  const colorCount = await app.evaluate(({ nativeImage }, base64) => {
    const image = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'))
    const bitmap = image.resize({ width: 160 }).toBitmap()
    const colors = new Set()
    for (let i = 0; i + 4 <= bitmap.length; i += 4) colors.add(bitmap.readUInt32LE(i))
    return colors.size
  }, png.bytes.toString('base64'))
  assert.ok(colorCount > 8, 'the decoded map must contain visible content')

  const calls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions')).length
  const readMessages = () => page.evaluate(async id => {
    const workspace = await window.notebook.request('GET', '/api/notebooks/' + id + '/workspace')
    return await Promise.all(workspace.sessions.map(async session => {
      const detail = await window.notebook.request('GET', '/api/sessions/' + session.id)
      return detail.messages.map(message => message.id)
    }))
  }, book.id)
  const before = await readMessages()
  assert.equal(calls(), 1)
  await button(inspector, '在对话中追问').click()
  await dialog.waitFor({ state: 'hidden' })
  const question = await composer.inputValue()
  for (const expected of [draft, editedTitle, mapTitle]) assert.ok(question.includes(expected), question)
  assert.deepEqual(await readMessages(), before, 'opening the draft must not commit a chat turn')
  assert.equal(calls(), 1, 'opening, editing, exporting and drafting must reuse the generated map')

  // After unlinking the second source, its saved quote is still readable.
  // Access to current text and the full historical chunk must both disappear.
  await page.evaluate(({ notebookId, sourceId }) => window.notebook.request(
    'DELETE', '/api/notebooks/' + notebookId + '/sources/' + sourceId,
  ), { notebookId: book.id, sourceId: leafSourceId })
  await button(studio, '打开思维导图 ' + mapTitle).click()
  await node('两站天气').waitFor()
  await revealLeaf(editedTitle)
  await node(editedTitle).click()
  await verifyEvidence()
  await snapshot.getByText('资料已不在当前笔记本中', { exact: true }).waitFor()
  await snapshot.getByText(sources[1].quote, { exact: true }).waitFor()
  assert.equal(await button(snapshot, '打开当前原文').count(), 0)
  assert.equal(await snapshot.getByText('查看节点生成时的解析段落', { exact: true }).count(), 0)
  console.log('PASS generated a two-source mind map, collapsed and zoomed nodes, opened its source, edited and reopened a node, downloaded PNG, drafted without sending, and retained only the quote after unlinking')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts())
  throw error
} finally {
  allowReply.resolve()
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
