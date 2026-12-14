// R3-T16 UI: open a plan-mode deck from the workspace, read the 5-page plan and
// its boundaries, edit one page, watch the review gate block generation until
// the plan is confirmed, generate, and check that regenerating one page leaves
// every untouched page's content hash alone. The revision pin stays available.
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

/// A plan of five unique pages: page 1 rests on a measured cell, the rest on
/// quoted facts. This is the same body shape the production API accepts.
function planBody(sourceId, marker) {
  const pages = []
  for (let index = 1; index <= 5; index++) {
    if (index === 1) {
      pages.push({
        title: `${marker} 指标页`,
        layout: 'metric',
        bullets: [`${marker} 第一页要点`],
        numbers: [{ label: '浓度', value: '42', unit: 'mM', source_cell: '测量!B1' }],
      })
    } else {
      pages.push({
        title: `${marker} 第 ${index} 页`,
        layout: 'note',
        bullets: [`${marker} 要点·第 ${index} 页`],
        facts: [{ text: `${marker} 事实 ${index}`, source_id: sourceId, page: index, quote: `${marker} 原文引用 ${index}` }],
      })
    }
  }
  return { goal: `${marker} 解释实验`, purpose: 'slides', source_ids: [sourceId], pages }
}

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
  let deckId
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
      pages: [{ page: null, text: '浓度比较\n42 mM' }],
      cells,
    })
    for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
      await delay(20)
      done = await call('GET', `/api/jobs/${done.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
    const deck = await call('POST', `/api/notebooks/${book.id}/slide-plans`, { title: planTitle, ...planBody(done.source_id, 'R1') })
    assert.equal(deck.plan_review_state, 'draft')
    assert.deepEqual(deck.pages, [], 'a plan starts with no generated pages')
    deckId = deck.id
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await page.getByRole('button', { name: `打开幻灯片 ${planTitle}` }).click()
  const dialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
  const plan = dialog.getByTestId('slide-plan')
  await plan.waitFor()
  assert.equal(await dialog.locator('[data-deck-id]').getAttribute('data-deck-id'), deckId)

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
  assert.ok((await pages.nth(2).innerText()).includes('R1 原文引用 3'), 'a fact page names its quote')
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
} finally {
  if (app) await app.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS slide plans: boundaries, single-page edit, review gate, confirm, regenerate hash')
