// T14-D desktop evidence: review a deck's outline, edit one page without moving
// the other page's hash, delete a page, and after the source table changes,
// re-check the deck, see old -> new and adopt the current value by name.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '大纲审核验收'
const otherBookName = '另一本笔记本'
const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]
const area = await mkdtemp(path.join(tmpdir(), 'on-slide-outline-ui-'))
const dataDir = path.join(area, 'workspace')
let app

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
  let sourceId
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/notebooks', { name: otherBookName })
    const stage = path.join(dataDir, 'import-staging')
    const key = `${randomUUID()}.xlsx`
    await mkdir(stage)
    await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
    const [job] = await call('POST', '/api/source-imports', {
      notebook_ids: [book.id],
      items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
      embed: false,
    })
    let done = await call('POST', `/api/source-imports/${job.id}/file`, {
      pages: [{ page: null, text: '浓度比较\n42 mM' }],
      cells,
    })
    for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
      await delay(20)
      done = await call('GET', `/api/jobs/${done.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
    sourceId = done.source_id
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '从表格生成', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await dialog.getByRole('button', { name: '生成幻灯片', exact: true }).click()
  const section = position => dialog.locator('section').nth(position - 1)
  await section(2).waitFor()
  const hashes = async () => (await dialog.locator('.slide-page-meta small').allInnerTexts()).map(text => text.replace('内容哈希 ', '').trim())

  // Every page carries its own hash, and the note page shows its outline.
  const before = await hashes()
  assert.equal(before.length, 2)
  assert.notEqual(before[0], before[1])
  assert.ok((await section(2).locator('.slide-outline').innerText()).includes('备注'))

  // Editing one page moves only its hash.
  await section(2).getByRole('button', { name: '编辑此页', exact: true }).click()
  await section(2).getByLabel('第 2 页标题').fill('备注与结论')
  await section(2).getByLabel('第 2 页要点').fill('第一点结论。\n第二点结论。')
  await section(2).getByLabel('第 2 页指令').fill('只写结论')
  await section(2).getByRole('button', { name: '保存这一页', exact: true }).click()
  await section(2).locator('.slide-outline').filter({ hasText: '第一点结论。' }).waitFor()
  const edited = await hashes()
  assert.equal(edited[0], before[0], 'editing one page must not move another page hash')
  assert.notEqual(edited[1], before[1])

  // Deleting a page closes the gap and leaves the other page alone.
  await section(2).getByRole('button', { name: '删除此页', exact: true }).click()
  await section(2).getByRole('button', { name: '确认删除此页', exact: true }).click()
  await section(2).waitFor({ state: 'detached' })
  assert.deepEqual(await hashes(), [edited[0]])

  // The table is republished behind the app's back: re-checking reports old -> new
  // and only an explicit rewrite touches the page.
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try { db.prepare("UPDATE source_cells SET raw_value='99 mM' WHERE source_id=? AND coordinate='B1'").run(sourceId) } finally { db.close() }
  await dialog.getByRole('button', { name: '刷新核对', exact: true }).click()
  const review = section(1).locator('.slide-review')
  await review.waitFor()
  assert.ok((await section(1).locator('.slide-review-flag').innerText()).includes('需重新核对'))
  assert.ok((await review.innerText()).includes('42 mM'))
  assert.ok((await review.innerText()).includes('99 mM'))
  assert.equal(await hashes().then(rows => rows[0]), edited[0], 'flagging alone must not move the hash')

  await review.getByRole('button', { name: '按最新数值重写这一页', exact: true }).click()
  await review.waitFor({ state: 'detached' })
  assert.ok((await section(1).innerText()).includes('99'))
  assert.notEqual(await hashes().then(rows => rows[0]), edited[0], 'adopting the value moves the hash')

  // R2-T18: the card reopens this deck, another notebook never shows it, and a
  // second deck in the same notebook does not replace the first.
  const firstDeckId = await dialog.locator('[data-deck-id]').getAttribute('data-deck-id')
  assert.ok(firstDeckId)
  await dialog.getByRole('button', { name: '关闭窗口' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByTitle(otherBookName, { exact: true }).click()
  await page.getByRole('heading', { name: otherBookName, exact: true }).waitFor()
  const studio = page.getByRole('region', { name: '工作室' })
  await studio.getByText('从带单位的表格生成一份幻灯片').waitFor()
  assert.equal(await studio.getByRole('button', { name: /^打开幻灯片/ }).count(), 0, 'another notebook never shows these decks')
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  const cards = studio.getByRole('button', { name: /^打开幻灯片/ })
  await cards.first().waitFor()
  assert.equal(await cards.count(), 1)
  await studio.getByRole('button', { name: '从表格生成', exact: true }).click()
  const secondDialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await secondDialog.getByRole('button', { name: '生成幻灯片', exact: true }).click()
  await secondDialog.locator('[data-deck-id]').waitFor()
  const secondDeckId = await secondDialog.locator('[data-deck-id]').getAttribute('data-deck-id')
  assert.notEqual(secondDeckId, firstDeckId, 'a new deck is a new deck')
  await secondDialog.getByRole('button', { name: '关闭窗口' }).click()
  await secondDialog.waitFor({ state: 'hidden' })
  await cards.first().waitFor()
  assert.equal(await cards.count(), 2, 'the first deck is still listed')
  const opened = []
  for (const index of [0, 1]) {
    await cards.nth(index).click()
    const cardDialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
    await cardDialog.locator('[data-deck-id]').waitFor()
    opened.push(await cardDialog.locator('[data-deck-id]').getAttribute('data-deck-id'))
    await cardDialog.getByRole('button', { name: '关闭窗口' }).click()
    await cardDialog.waitFor({ state: 'hidden' })
  }
  assert.deepEqual(opened.sort(), [firstDeckId, secondDeckId].sort(), 'each card opens its own deck')
} finally {
  if (app) await app.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS slide outline: page hashes, single-page edit, delete, review and adopt')
