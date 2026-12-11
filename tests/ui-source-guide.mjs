// T20-B desktop evidence: open a source, see its scope, generate a guide and
// read the overview plus exactly three questions with their verbatim excerpts.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '来源指南验收'
const title = '潮位记录'
const material = '潮位计在正午报告读数，校准要求是零点核对。第二段记录风浪与船位。'
const questions = [
  { question: '校准要求是什么？', evidence_excerpt: '校准要求是零点核对' },
  { question: '记录了什么环境信息？', evidence_excerpt: '第二段记录风浪与船位' },
  { question: '读数在何时报告？', evidence_excerpt: '在正午报告读数' },
]
const provider = await mockProvider({
  reply(body) {
    assert.ok(String(body.messages[0]?.content || '').startsWith('你是资料导读助手'), 'only the guide may call this fixture')
    return JSON.stringify({ overview: '记录潮位读数与校准要求。', questions })
  },
})
const area = await mkdtemp(path.join(tmpdir(), 'on-source-guide-ui-'))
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
    await call('POST', '/api/sources', { notebook_id: book.id, title, kind: 'text', content: material })
    await call('POST', '/api/providers', {
      name: '指南模型', kind: 'openai', base_url: provider.base_url, chat_model: 'guide-fixture', is_default: true,
    })
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await page.locator('.source-open').filter({ hasText: title }).first().click()
  const dialog = page.getByRole('dialog')

  // The guide view shows the scope before anything is generated.
  await dialog.getByRole('button', { name: '来源指南', exact: true }).click()
  await dialog.getByTestId('guide-scope').waitFor()
  const scope = await dialog.getByTestId('guide-scope').innerText()
  assert.ok(scope.includes('字符') && scope.includes('个片段'), scope)
  await dialog.getByRole('button', { name: '生成来源指南', exact: true }).click()

  // Overview and exactly three questions, each with its verbatim excerpt.
  await dialog.getByRole('heading', { name: '3 个有据问题', exact: true }).waitFor()
  const items = dialog.locator('[data-testid="guide-question"]')
  assert.equal(await items.count(), 3)
  for (const [index, expected] of questions.entries()) {
    const text = await items.nth(index).innerText()
    assert.ok(text.includes(expected.question), text)
    assert.ok(text.includes(expected.evidence_excerpt), text)
    assert.ok(text.includes('去资料对话追问'))
  }
  assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 1)
  assert.ok((await dialog.locator('.guide-overview').innerText()).includes('记录潮位读数与校准要求'))
  assert.equal(await dialog.getByTestId('guide-stale').count(), 0)

  // G21 polish: a suggestion hands its question over to the source chat filled in.
  await items.nth(0).getByRole('button', { name: '去资料对话追问', exact: true }).click()
  const ask = dialog.getByLabel('向这份资料提问')
  await ask.waitFor()
  // R2-T26: the hand-off is complete when the field actually holds the
  // question, not merely when the panel is visible.
  const valueSettlesTo = async expected => {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await ask.inputValue() === expected) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  await valueSettlesTo(questions[0].question)
  assert.equal(await ask.inputValue(), questions[0].question)
  // Handing over another suggestion fills the same field again.
  await dialog.getByRole('button', { name: '来源指南', exact: true }).click()
  await items.nth(2).getByRole('button', { name: '去资料对话追问', exact: true }).click()
  await valueSettlesTo(questions[2].question)
  assert.equal(await ask.inputValue(), questions[2].question)
} finally {
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS source guide: scope, overview, three grounded questions and a prefilled follow-up')
