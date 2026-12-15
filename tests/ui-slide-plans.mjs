// R3-T16 UI: create a plan-mode deck through the workspace editor (mode choice,
// goal, purpose, source), read the 5-page plan and its boundaries, edit one
// page, watch the review gate block generation until the plan is confirmed,
// generate, and check that regenerating one page leaves every untouched page's
// content hash alone. The revision pin stays available, and after a reorder the
// plan view follows the saved page order.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '内容计划验收'
const planTitle = '五页计划'
const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]
const area = await mkdtemp(path.join(tmpdir(), 'on-slide-plans-ui-'))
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
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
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
      pages: [{ page: null, text: '浓度比较\n42 mM\n原文引用 2。\n原文引用 3。\n原文引用 4。\n原文引用 5。' }],
      cells,
    })
    for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
      await delay(20)
      done = await call('GET', `/api/jobs/${done.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  // Phase-3 P1 #2: the plan is created through the desktop editor, not seeded
  // through the API.
  await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '从表格生成', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await dialog.getByRole('radio', { name: /计划式/ }).check()
  await dialog.getByLabel('计划标题').fill(planTitle)
  await dialog.getByLabel('计划目标').fill('R1 解释实验')
  await dialog.getByRole('button', { name: '创建内容计划', exact: true }).click()
  const plan = dialog.getByTestId('slide-plan')
  await plan.waitFor()
  const deckId = await dialog.locator('[data-deck-id]').getAttribute('data-deck-id')
  assert.ok(deckId, 'plan creation through the UI binds a deck')
  console.log('PASS the plan is created through the desktop editor')

  // The plan shows every page with its own boundary and evidence, and the
  // generation gate is closed until this revision is confirmed.
  const pages = plan.locator('article')
  assert.equal(await pages.count(), 5, 'all five plan pages render')
  assert.match(await dialog.getByTestId('plan-boundaries').innerText(), /5–8/)
  assert.ok((await dialog.getByTestId('plan-boundaries').innerText()).includes('当前 5 页'))
  for (let index = 0; index < 5; index++) {
    const heading = await pages.nth(index).locator('h4').innerText()
    assert.ok(heading.includes(`第 ${index + 1} / 5 页`), `page ${index + 1} boundary: ${heading}`)
  }
  assert.ok((await pages.nth(0).innerText()).includes('单元格 测量!B1'), 'the metric page names its cell')
  assert.ok((await pages.nth(2).innerText()).includes('原文引用 3'), 'a fact page names its quote')
  const reviewButton = dialog.getByTestId('plan-review')
  const generateButton = dialog.getByTestId('plan-generate')
  assert.equal(await generateButton.isDisabled(), true, 'generation is blocked before the review')
  assert.ok((await dialog.getByTestId('plan-review-gate').innerText()).includes('尚未审核'))

  // Editing one plan page creates a new revision, and the gate re-arms.
  await pages.nth(1).getByRole('button', { name: '编辑计划页', exact: true }).click()
  await pages.nth(1).getByLabel('计划第 2 页标题').fill('第一次修改标题')
  await pages.nth(1).getByLabel('计划第 2 页要点').fill('第一次修改要点。\n第二条要点。')
  await dialog.getByTestId('plan-save-2').click()
  await plan.locator('h3').filter({ hasText: '第 2 修订' }).waitFor()
  assert.ok((await plan.locator('h3').innerText()).includes('待审核'))
  assert.equal(await generateButton.isDisabled(), true, 'an edited plan must be reviewed again')

  // Confirming the revision opens the gate and generation produces the pages.
  await reviewButton.click()
  await plan.locator('h3').filter({ hasText: '已审核' }).waitFor()
  assert.equal(await generateButton.isDisabled(), false)
  await generateButton.click()
  await dialog.getByTestId('plan-generated').filter({ hasText: '第 2 修订已生成页面' }).waitFor()
  const hashes = async target => {
    const result = []
    for (let index = 0; index < 5; index++) {
      const text = await target.nth(index).getByTestId(`plan-page-hash-${index + 1}`).innerText()
      const match = text.match(/[0-9a-f]{12}/)
      assert.ok(match, `page ${index + 1} hash missing: ${text}`)
      result.push(match[0])
    }
    return result
  }
  const first = await hashes(pages)
  assert.equal(new Set(first).size, 5, 'every generated page has its own hash')

  // Closing and reopening keeps the confirmation and the edited text.
  await dialog.getByRole('button', { name: '关闭窗口' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: `打开幻灯片 ${planTitle}` }).click()
  const reopened = page.getByRole('dialog', { name: '幻灯片', exact: true })
  const plan2 = reopened.getByTestId('slide-plan')
  await plan2.waitFor()
  assert.ok((await plan2.locator('h3').innerText()).includes('第 2 修订'))
  assert.ok((await plan2.locator('h3').innerText()).includes('已审核'))
  const pages2 = plan2.locator('article')
  assert.ok((await pages2.nth(1).innerText()).includes('第一次修改标题'), 'the edited plan text persisted')

  // Re-generating one page: only its hash moves, untouched pages keep theirs,
  // and the earlier generated revision stays exported by pin.
  await pages2.nth(1).getByRole('button', { name: '编辑计划页', exact: true }).click()
  await pages2.nth(1).getByLabel('计划第 2 页标题').fill('第二次修改标题')
  await reopened.getByTestId('plan-save-2').click()
  await plan2.locator('h3').filter({ hasText: '第 3 修订' }).waitFor()
  assert.equal(await reopened.getByTestId('plan-generate').isDisabled(), true)
  await reopened.getByTestId('plan-review').click()
  await plan2.locator('h3').filter({ hasText: '已审核' }).waitFor()
  await reopened.getByTestId('plan-generate').click()
  await reopened.getByTestId('plan-generated').filter({ hasText: '第 3 修订已生成页面' }).waitFor()
  const second = await hashes(pages2)
  assert.notEqual(second[1], first[1], 'the edited page hash moves')
  for (const index of [0, 2, 3, 4]) assert.equal(second[index], first[index], `untouched page ${index + 1} keeps its hash`)
  assert.equal(await reopened.getByRole('button', { name: '导出第 2 修订（已固定）' }).count(), 1)
  assert.equal(await reopened.getByRole('button', { name: '导出第 3 修订（当前）' }).count(), 1)

  // The plan view renders the plan's own page order. Capture its titles now:
  // after a reorder the plan view must follow the moved pages.
  const planTitles = async target => (await target.locator('article h4').allInnerTexts()).map(text => text.split('·').at(-1).trim())
  const planTitlesBefore = await planTitles(plan2)
  assert.equal(planTitlesBefore.length, 5, 'the plan view renders five plan pages')

  // R3-T16 audit gap: reorder through the page list. Positions move, but page
  // ids, content hashes and the narration draft keyed by page id do not, and
  // the saved order survives a reopen.
  const rows = reopened.locator('section[data-page-id]')
  const orderOf = target => target.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-page-id')))
  const hashOf = async target => {
    const match = (await target.locator('.slide-page-meta').innerText()).match(/[0-9a-f]{12}/)
    assert.ok(match, 'a page row shows its content hash')
    return match[0]
  }
  const waitForOrder = expected => page.waitForFunction(wanted => {
    const nodes = document.querySelectorAll('section[data-page-id]')
    return [...nodes].map(node => node.getAttribute('data-page-id')).join(',') === wanted.join(',')
  }, expected)
  await reopened.getByLabel('第 2 场旁白').fill('第二页的旁白草稿')
  assert.equal(await reopened.getByRole('button', { name: '上移第 1 页', exact: true }).isDisabled(), true, 'the first page cannot move up')
  assert.equal(await reopened.getByRole('button', { name: '下移第 5 页', exact: true }).isDisabled(), true, 'the last page cannot move down')
  const before = await orderOf(rows)
  assert.equal(before.length, 5, 'five generated pages render in the page list')
  const hashesBefore = new Map()
  for (let index = 0; index < before.length; index++) hashesBefore.set(before[index], await hashOf(rows.nth(index)))

  // Move the current page 2 down: [1,2,3,4,5] -> [1,3,2,4,5].
  const moved = [before[0], before[2], before[1], before[3], before[4]]
  await reopened.getByRole('button', { name: '下移第 2 页', exact: true }).click()
  await waitForOrder(moved)
  assert.deepEqual(await orderOf(rows), moved, 'the visible order follows the move')
  const hashesAfterDown = new Map()
  for (let index = 0; index < 5; index++) hashesAfterDown.set(moved[index], await hashOf(rows.nth(index)))
  for (const id of before) assert.equal(hashesAfterDown.get(id), hashesBefore.get(id), `page ${id} keeps its content hash`)
  assert.equal(await reopened.getByLabel('第 3 场旁白').inputValue(), '第二页的旁白草稿', 'the narration draft stays bound to its page id')
  assert.equal(await reopened.getByLabel('第 2 场旁白').inputValue(), '', 'the page that moved up carries no narration draft')
  assert.ok((await rows.nth(1).locator('h3').innerText()).includes('第 2 页'), 'the moved page is numbered by its new position')

  // Move it back up: the same draft follows and the original order returns.
  await reopened.getByRole('button', { name: '上移第 3 页', exact: true }).click()
  await waitForOrder(before)
  assert.equal(await reopened.getByLabel('第 2 场旁白').inputValue(), '第二页的旁白草稿')

  // Keep a saved order different from the plan order, then reopen the deck.
  await reopened.getByRole('button', { name: '下移第 2 页', exact: true }).click()
  await waitForOrder(moved)
  await reopened.getByRole('button', { name: '关闭窗口' }).click()
  await reopened.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: `打开幻灯片 ${planTitle}` }).click()
  const saved = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await saved.getByTestId('slide-plan').waitFor()
  const savedRows = saved.locator('section[data-page-id]')
  await savedRows.first().waitFor()
  assert.deepEqual(await orderOf(savedRows), moved, 'the reopened deck shows the saved order')
  for (let index = 0; index < moved.length; index++) {
    assert.equal(await hashOf(savedRows.nth(index)), hashesBefore.get(moved[index]), `reopened page ${moved[index]} keeps its hash`)
  }

  // Phase-3 P1 #3: the plan view follows the saved page order after reopening,
  // and plan page N names the content hash of the page now at position N.
  const savedPlan = saved.getByTestId('slide-plan')
  const planArticles = savedPlan.locator('article')
  await planArticles.first().waitFor()
  assert.deepEqual(await planTitles(savedPlan),
    [planTitlesBefore[0], planTitlesBefore[2], planTitlesBefore[1], planTitlesBefore[3], planTitlesBefore[4]],
    'the plan view order follows the reordered pages after reopening')
  for (let index = 0; index < moved.length; index++) {
    const shown = await planArticles.nth(index).getByTestId(`plan-page-hash-${index + 1}`).innerText()
    assert.ok(shown.includes(hashesBefore.get(moved[index])), `plan page ${index + 1} names the hash of the page now at position ${index + 1}`)
  }
  // R3-T16: a deleted page stays deleted; only a manual restore brings it
  // back, under the same identity and content hash the page had.
  const deleteId = moved[4]
  const lastRow = savedRows.nth(4)
  await lastRow.getByRole('button', { name: '删除此页', exact: true }).click()
  await lastRow.getByRole('button', { name: '确认删除此页', exact: true }).click()
  await page.waitForFunction(id => !document.querySelector(`section[data-page-id="${id}"]`), deleteId)
  const deletedList = saved.getByTestId('plan-deleted-pages')
  await deletedList.waitFor()
  assert.match(await deletedList.innerText(), /已删除的页面/)
  await deletedList.getByRole('button', { name: '恢复这一页', exact: true }).click()
  await page.waitForFunction(id => Boolean(document.querySelector(`section[data-page-id="${id}"]`)), deleteId)
  const restoredRow = saved.locator(`section[data-page-id="${deleteId}"]`)
  await restoredRow.waitFor()
  assert.equal(await hashOf(restoredRow), hashesBefore.get(deleteId), 'the restored page keeps its content hash')
  console.log('PASS a deleted page is restored by hand under its original identity')
} finally {
  if (app) await app.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS slide plans: UI plan creation, boundaries, single-page edit, review gate, confirm, regenerate hash')
