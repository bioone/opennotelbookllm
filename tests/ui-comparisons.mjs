// R3-T15 desktop evidence: pick ready sources, name one metric and its
// condition, and read the server's verdict. The row keeps each item with its
// own value, its own condition and its server-resolved locator; a result item
// opens the original source and returns. An error bar or a range is refused
// with a message that sends the reader back to the original text.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '比较验收'
const provider = await mockProvider({ reply: () => '{}' })
const area = await mkdtemp(path.join(tmpdir(), 'on-comparison-ui-'))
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
    await call('POST', '/api/providers', { name: '比较模型', kind: 'openai', base_url: provider.base_url, chat_model: 'compare-model', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '干燥条件：响应时间 42 ms（甲组）' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '干燥条件：响应时间 42 ms（乙组）' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文丙', kind: 'text', content: '干燥条件：响应时间 180 ± 42 ms（丙组）' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文丁', kind: 'text', content: '常温延时 96 ms，冷却时间 42 ms。' })
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.locator('.notebook-nav-item').filter({ hasText: bookName }).first().click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()

  await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '新建比较', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '跨资料比较', exact: true })
  await dialog.getByText('资料（最多 4 份）').waitFor()
  // The dialog preselects at most two ready sources; this check fixes the
  // exact pair regardless of workspace ordering.
  for (const [title, wanted] of [['论文甲', true], ['论文乙', true], ['论文丙', false]]) {
    const box = dialog.getByRole('checkbox', { name: `比较 ${title}` })
    if (await box.isChecked() !== wanted) await (wanted ? box.check() : box.uncheck())
  }
  await dialog.getByLabel('指标').fill('响应时间')
  await dialog.getByLabel('条件').fill('干燥')
  await dialog.getByLabel('单位').fill('ms')
  await dialog.getByLabel('值 · 论文甲').fill('42')
  await dialog.getByLabel('值 · 论文乙').fill('42')
  await dialog.getByRole('button', { name: '进行比较', exact: true }).click()

  const results = dialog.locator('[aria-label="比较结果"]')
  await results.getByText('可比', { exact: true }).waitFor()
  const text = await results.innerText()
  assert.match(text, /响应时间/)
  assert.match(text, /论文甲/)
  assert.match(text, /论文乙/)
  assert.match(text, /42 ms/)
  // The server-resolved position travels back with every item.
  assert.match(text, /字符 \d+–\d+/)

  // Each record confirms its own condition: overriding one item to another
  // condition keeps the two apart instead of silently ranking them.
  await dialog.getByLabel('单独确认 · 论文乙').fill('低温')
  await dialog.getByRole('button', { name: '进行比较', exact: true }).click()
  await results.getByText('不可直接比较', { exact: true }).waitFor()
  assert.match(await results.innerText(), /条件不同/)
  // Clearing the override returns to the group condition.
  await dialog.getByLabel('单独确认 · 论文乙').fill('')
  await dialog.getByRole('button', { name: '进行比较', exact: true }).click()
  await results.getByText('可比', { exact: true }).waitFor()

  // A result item opens the original source and returns to the same comparison.
  await results.locator('li').filter({ hasText: '论文甲' }).first()
    .getByRole('button', { name: '查看资料', exact: true }).click()
  const sourceDialog = page.getByRole('dialog', { name: /论文甲/ })
  await sourceDialog.waitFor()
  await sourceDialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await sourceDialog.waitFor({ state: 'hidden' })
  assert.match(await results.innerText(), /可比/)

  // A mean±error original is not a single measurement: the comparison is
  // refused and the message names the structure for the reader to confirm.
  await dialog.getByLabel('比较 论文乙').uncheck()
  await dialog.getByLabel('比较 论文丙').check()
  await dialog.getByLabel('值 · 论文丙').fill('42')
  await dialog.getByRole('button', { name: '进行比较', exact: true }).click()
  const errorBox = dialog.locator('.error-box')
  await errorBox.waitFor()
  assert.match(await errorBox.innerText(), /误差|核对/)
  assert.equal(await results.count(), 0)

  // A source with two same-unit candidates is ambiguous: the entry lists each
  // original context and asks for the exact span instead of silently choosing.
  await dialog.getByLabel('比较 论文丙').uncheck()
  await dialog.getByLabel('比较 论文丁').check()
  await dialog.getByLabel('值 · 论文丁').fill('42')
  await dialog.getByRole('button', { name: '进行比较', exact: true }).click()
  await errorBox.waitFor()
  const ambiguity = await errorBox.innerText()
  assert.match(ambiguity, /同单位候选/)
  assert.match(ambiguity, /96 ms/)
  assert.match(ambiguity, /42 ms/)
  // Confirming the exact span resolves the observation and the result keeps the
  // original phrase for precise jump-back.
  await dialog.getByLabel('原文跨度 · 论文丁').fill('16-21')
  await dialog.getByRole('button', { name: '进行比较', exact: true }).click()
  await results.getByText('可比', { exact: true }).waitFor()
  assert.match(await results.innerText(), /原文「42 ms」/)
  // Saving stores a revision that the user can keep appending to.
  await dialog.getByRole('button', { name: '保存比较', exact: true }).click()
  const savedStatus = dialog.locator('[role="status"]')
  await savedStatus.waitFor()
  assert.match(await savedStatus.innerText(), /修订 1/)
} finally {
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS comparison: per-item conditions and locators shown, uncertainty refused, source opens and returns')
