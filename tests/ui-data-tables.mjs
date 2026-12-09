import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore, waitForJob } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const fixture = path.join(root, 'tests/fixtures/document-import/office/t12-measurements.xlsx')
const area = await mkdtemp(path.join(tmpdir(), 'on-data-tables-ui-'))
const dataDir = path.join(area, 'workspace')
const title = '检测记录修订'
let app

async function downloadWorkbook(editor) {
  const destination = path.join(area, 'downloaded.xlsx')
  const { name, bytes } = await readElectronDownload(app, editor.getByRole('button', { name: '导出 XLSX' }), destination)
  assert.match(name, /\.xlsx$/i)
  assert.equal(bytes.subarray(0, 4).toString('hex'), '504b0304')
  const extracted = spawnSync(binary, ['--extract-document', 'xlsx'], {
    input: bytes, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  })
  assert.equal(extracted.status, 0, extracted.error?.message ?? extracted.stderr)
  const result = JSON.parse(extracted.stdout)
  assert.ok(Array.isArray(result.cells), extracted.stdout)
  return result.cells
}

try {
  const seed = await startCore(dataDir)
  let book
  try {
    book = await seed.core.request('POST', '/api/notebooks', { name: '表格端到端验收' })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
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
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, fixture)
  // Only the OS picker is substituted. The desktop bridge stages and parses
  // actual XLSX bytes, and the normal import job persists the source.
  const [job] = await page.evaluate(async id => {
    const selection = await window.notebook.pickImportFiles()
    return window.notebook.importFiles(selection.id, { notebook_ids: [id], transformation_ids: [], embed: false })
  }, book.id)
  const done = await waitForJob((method, route) => page.evaluate(
    ([verb, url]) => window.notebook.request(verb, url), [method, route],
  ), job)
  assert.equal(done.status, 'completed', done.error)
  const workspace = await page.evaluate(id => window.notebook.request('GET', '/api/notebooks/' + id + '/workspace'), book.id)
  const source = workspace.sources.find(item => item.id === done.source_id)
  assert.deepEqual(source?.table_sheets?.sort(), ['对照', '测量'])
  await page.reload()
  await page.getByTitle(book.name, { exact: true }).click()
  const studio = page.getByRole('region', { name: '工作室' })
  const editor = page.getByRole('dialog', { name: '数据表', exact: true })
  const button = (where, name) => where.getByRole('button', { name, exact: true })
  const cell = address => button(editor, '选择 ' + address)
  const selected = address => editor.getByRole('region', { name: '单元格 ' + address, exact: true })

  await button(studio, '新建数据表').click()
  await editor.getByLabel('数据表标题').fill(title)
  await editor.getByLabel('来源资料').selectOption({ label: path.basename(fixture) })
  // The control sheet has another measurement at exactly E4.
  await editor.getByLabel('工作表').selectOption({ label: '测量' })
  await editor.getByLabel('单元格区域').fill('D4:F5')
  await button(editor, '添加区域').click()
  await button(editor, '创建数据表').click()
  await editor.getByRole('heading', { name: title }).waitFor()
  assert.equal(await editor.getByRole('table', { name: title }).getByRole('button').count(), 6)
  assert.equal(await cell('A1').innerText(), '007')
  await cell('C1').click()
  await selected('C1').getByText('原表空单元格', { exact: true }).waitFor()
  await button(selected('C1'), '核对来源').click()
  await editor.getByRole('region', { name: '原始单元格快照' }).getByText('测量!F4', { exact: true }).waitFor()
  await cell('B1').click()
  await selected('B1').getByText('来源原值', { exact: true }).waitFor()
  await button(selected('B1'), '编辑单元格').click()
  assert.equal(await editor.getByLabel('B1 数值').inputValue(), '42')
  assert.equal(await editor.getByLabel('B1 单位').inputValue(), 'mM')
  await editor.getByLabel('B1 数值').fill('9')
  await editor.getByLabel('B1 单位').fill('µM')
  await button(editor, '保存单元格').click()
  await selected('B1').getByText('人工修订', { exact: true }).waitFor()

  await page.reload()
  await page.getByTitle(book.name, { exact: true }).click()
  await button(studio, '打开数据表 ' + title).click()
  await cell('B1').click()
  await selected('B1').getByText('人工修订', { exact: true }).waitFor()
  assert.equal(await cell('B1').getByText('9', { exact: true }).count(), 1)
  assert.equal(await cell('B1').getByText('µM', { exact: true }).count(), 1)
  await button(selected('B1'), '核对来源').click()
  const snapshot = editor.getByRole('region', { name: '原始单元格快照' })
  await snapshot.getByText('42 mM', { exact: true }).waitFor()
  await snapshot.getByText('测量!E4', { exact: true }).waitFor()
  await button(snapshot, '打开原始单元格').click()
  const reader = page.getByRole('dialog', { name: path.basename(fixture), exact: true })
  const sourceCell = reader.getByRole('button', { name: '测量!E4', exact: true, pressed: true })
  await sourceCell.getByText('42 mM', { exact: true }).waitFor()
  assert.equal(await button(reader, '对照!E4').getAttribute('aria-pressed'), 'false')
  await button(reader, '返回数据表').click()
  await selected('B1').getByText('人工修订', { exact: true }).waitFor()

  const versions = editor.getByLabel('查看版本')
  await versions.selectOption({ label: '第 1 版 · 从资料生成' })
  await selected('B1').getByText('来源原值', { exact: true }).waitFor()
  assert.equal(await cell('B1').getByText('42', { exact: true }).count(), 1)
  assert.equal(await button(selected('B1'), '编辑单元格').count(), 0)
  await versions.selectOption({ label: '第 2 版 · 人工修订' })
  await selected('B1').getByText('人工修订', { exact: true }).waitFor()

  const exported = await downloadWorkbook(editor)
  const at = (sheet, coordinate) => exported.find(c => c.sheet === sheet && c.coordinate === coordinate)
  assert.deepEqual([...new Set(exported.map(c => c.sheet))], ['数据', '证据'])
  assert.equal(at('数据', 'A1')?.raw, '007')
  assert.equal(at('数据', 'B1')?.raw, '9')
  assert.equal(at('数据', 'C1')?.missing, true, 'an explicit source blank retains a cell record')
  assert.equal(at('数据', 'B2'), undefined, 'a coordinate absent from the source remains absent')
  // The third evidence row describes result B1, whose source is 测量!E4.
  const evidence = col => at('证据', col + '3')?.raw
  assert.deepEqual(['A', 'B', 'C', 'D', 'F', 'G', 'H', 'I', 'K', 'L'].map(evidence),
    ['B1', '手工', '9', 'µM', '42 mM', 'mM', path.basename(fixture), done.source_id, '测量', 'E4'])
  assert.ok(evidence('J'), 'the exported citation must identify the source version')
  assert.match(evidence('M'), /^[a-f0-9]{64}$/)
  assert.equal(at('证据', 'E4')?.raw, '源单元格为空')
  assert.equal(at('证据', 'E6')?.raw, '源工作表中没有该坐标')
  console.log('PASS XLSX import, Studio range creation, manual edit, reload, source cell navigation, revision history and downloaded data/evidence sheets')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts())
  throw error
} finally {
  try { await app?.close() } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
