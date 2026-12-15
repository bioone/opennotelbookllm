// T24 desktop entry: a saved data table can run a real registered multi-step
// analysis (filter → group_by → aggregate → chart) from the table editor, the
// result shows its table, chart, input digest and saved steps, a replay is
// identical, and the server's refusal message is what the user sees when the
// scope or revision does not match.
//
// The table and source are seeded through the same HTTP surface the desktop
// uses; every analysis step below is then performed through real UI controls.
// The wrong-revision and out-of-scope refusals travel the real renderer bridge
// (preload → IPC allowlist → Rust) so the typed not_found message is proven
// end to end, not asserted against a mock.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore, waitForJob } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-data-analysis-ui-'))
const dataDir = path.join(area, 'workspace')
const bookName = '分析验收本'
const otherBookName = '干扰本'
const tableTitle = '网格'
const otherTableTitle = '另一张表'
let app

const cells = [
  { sheet: 'S', coordinate: 'A1', raw: '名称', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B1', raw: '类别', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C1', raw: '数值', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A2', raw: '甲', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B2', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C2', raw: '1', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A3', raw: '乙', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B3', raw: 'X', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C3', raw: '2', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A4', raw: '丙', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B4', raw: 'Y', unit: null, missing: false },
  { sheet: 'S', coordinate: 'C4', raw: '=1+1', unit: null, missing: false },
]

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(12_000)
  await page.waitForURL('notebook://app/index.html')
  return page
}

const button = (where, name) => where.getByRole('button', { name, exact: true })

try {
  const seed = await startCore(dataDir)
  let book
  let otherBook
  let table
  let otherTable
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    otherBook = await request('POST', '/api/notebooks', { name: otherBookName })
    const stage = path.join(dataDir, 'import-staging')
    const asset = `${randomUUID()}.xlsx`
    await mkdir(stage, { recursive: true })
    await writeFile(path.join(stage, asset), 'staged grid bytes')
    const [job] = await request('POST', '/api/source-imports', {
      notebook_ids: [book.id], items: [{ kind: 'file', name: 'grid.xlsx', asset }], embed: false,
    })
    const accepted = await request('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: null, text: '名称 类别 数值' }], cells,
    })
    const done = await waitForJob(request, accepted)
    assert.equal(done.status, 'completed', done.error)
    table = await request('POST', `/api/notebooks/${book.id}/data-tables`, {
      title: tableTitle, ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:C4' }],
    })
    otherTable = await request('POST', `/api/notebooks/${book.id}/data-tables`, {
      title: otherTableTitle, ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:C4' }],
    })
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  const studio = page.getByRole('region', { name: '工作室' })
  await button(studio, '打开数据表 ' + tableTitle).click()
  const editor = page.getByRole('dialog', { name: '数据表', exact: true })
  await editor.getByRole('heading', { name: tableTitle }).waitFor()

  // 1. The editor offers the constrained analysis for the version on screen.
  await button(editor, '分析此版本').click()
  const panel = page.getByRole('region', { name: '受限分析' })
  await panel.waitFor()
  const scope = panel.locator('.an-scope')
  assert.equal(await scope.getAttribute('data-scope-table'), table.table.id)
  assert.equal(await scope.getAttribute('data-scope-revision'), table.revision.id)
  assert.match(await scope.innerText(), /范围：数据表《网格》/)

  // 2. Build filter → group_by → aggregate → chart through the real controls;
  //    the first step is added with the keyboard, not the mouse.
  await panel.getByText('还没有步骤。添加后点击「运行分析」。', { exact: true }).waitFor()
  const addFilter = button(panel, '添加筛选步骤')
  await addFilter.focus()
  await page.keyboard.press('Enter')
  await panel.getByLabel('筛选列').waitFor()
  await panel.getByLabel('筛选列').fill('类别')
  await panel.getByLabel('筛选操作符').selectOption('eq')
  await panel.getByLabel('筛选值').fill('X')
  await button(panel, '添加分组步骤').click()
  await panel.getByLabel('分组列').fill('类别')
  await button(panel, '添加聚合步骤').click()
  await panel.getByLabel('聚合列').fill('数值')
  await panel.getByLabel('聚合函数').selectOption('mean')
  await button(panel, '添加图表步骤').click()
  await panel.getByLabel('图表类型').selectOption('bar')
  assert.equal(await panel.getByText('分析步骤（4 / 8）', { exact: true }).count(), 1)
  await button(panel, '运行分析').click()

  const result = panel.getByRole('region', { name: '分析结果' })
  await result.waitFor()
  await result.getByRole('cell', { name: '1.5', exact: true }).waitFor()
  assert.equal(await result.getByRole('img', { name: '分析图表' }).count(), 1)
  assert.equal(await result.getByRole('list', { name: '保存的分析步骤' }).getByRole('listitem').count(), 4)
  const digest = await result.locator('code[data-digest]').innerText()
  assert.match(digest, /^[a-f0-9]{64}$/, 'the saved input digest must be visible')

  // 3. Replay against the same revision is identical.
  await button(panel, '重放分析').click()
  await panel.getByText(/重放结果与保存结果一致/).waitFor()
  assert.equal(await result.locator('code[data-digest]').innerText(), digest)
  assert.equal(await result.getByRole('cell', { name: '1.5', exact: true }).count(), 1)

  // 4. A server refusal (unregistered column) shows the server's own message.
  await panel.getByLabel('筛选列').fill('缺失列')
  await button(panel, '运行分析').click()
  const alert = panel.getByRole('alert')
  await alert.waitFor()
  assert.match(await alert.innerText(), /分析引用了不存在的列 缺失列/)

  // 5. The same bridge the UI uses is refused for a wrong revision and for an
  //    out-of-scope notebook, with the core's typed message.
  const negative = await page.evaluate(async ({ bookId, otherId, tableId, otherRevisionId }) => {
    const attempt = async (path, body) => {
      try { await window.notebook.request('POST', path, body); return null }
      catch (error) { return { message: error.message, code: error.code } }
    }
    return {
      wrongRevision: await attempt(`/api/notebooks/${bookId}/data-table-analyses`, {
        table_id: tableId, revision_id: otherRevisionId, steps: [{ op: 'group_by', column: '类别' }],
      }),
      outOfScope: await attempt(`/api/notebooks/${otherId}/data-table-analyses`, {
        table_id: tableId, steps: [{ op: 'group_by', column: '类别' }],
      }),
      stored: (await window.notebook.request('GET', `/api/notebooks/${bookId}/data-table-analyses`)).length,
    }
  }, { bookId: book.id, otherId: otherBook.id, tableId: table.table.id, otherRevisionId: otherTable.revision.id })
  // The typed code is not what the renderer shows here: the bridge copies the
  // message, and the message is the server's own refusal text either way.
  assert.match(negative.wrongRevision.message, /^数据表版本/)
  assert.match(negative.outOfScope.message, /^数据表版本/)
  assert.equal(negative.stored, 1, 'only the successful run may be stored')

  console.log('PASS T24 desktop: filter → group_by → aggregate → chart, digest/steps visible, identical replay, server refusals surfaced')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts().catch(() => ''))
  throw error
} finally {
  try { await app?.close() } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
