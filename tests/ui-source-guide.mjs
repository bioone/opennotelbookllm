// T20-B desktop evidence: open a source, see its scope, generate a guide and
// read the overview plus exactly three questions with their verbatim excerpts.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '来源指南验收'
const title = '潮位记录'
const longTitle = '分段导览样本'
const oldTitle = '历史导读样本'
const excerpts = ['开头校准日期', '中部温度测试', '末页检查结论']
const pages = Array.from({ length: 20 }, (_, index) => {
  const page = index + 1
  const start = page === 1 ? excerpts[0] : page === 10 ? excerpts[1] : ''
  return { page, text: `第${page}章 ${start}《资料${page}》\n${'常规流程说明。'.repeat(110)}${page === 20 ? excerpts[2] : ''}` }
})
const material = '潮位计在正午报告读数，校准要求是零点核对。第二段记录风浪与船位。'
const questions = [
  { question: '校准要求是什么？', evidence_excerpt: '校准要求是零点核对' },
  { question: '记录了什么环境信息？', evidence_excerpt: '第二段记录风浪与船位' },
  { question: '读数在何时报告？', evidence_excerpt: '在正午报告读数' },
]
const provider = await mockProvider({
  reply(body) {
    assert.ok(String(body.messages[0]?.content || '').startsWith('你是资料导读助手'), 'only the guide may call this fixture')
    const prompt = body.messages.at(-1).content
    if (prompt.includes(excerpts[0])) {
      assert.ok(excerpts.every(excerpt => prompt.includes(excerpt)), 'the request must reach the middle and end of the source')
      return JSON.stringify({ overview: '分段导览', questions: excerpts.map(evidence_excerpt =>
        ({ question: `${evidence_excerpt}如何核对？`, evidence_excerpt })) })
    }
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
  let longSource, oldVersion
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/sources', { notebook_id: book.id, title, kind: 'text', content: material })
    longSource = await call('POST', '/api/sources', { notebook_id: book.id, title: longTitle, kind: 'pdf', pages })
    const old = await call('POST', '/api/sources', { notebook_id: book.id, title: oldTitle, kind: 'text', content: '存档。' + material })
    // Recreate a pre-coverage guide as it exists in an upgraded workspace.
    const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
    try {
      oldVersion = db.prepare('SELECT version_id FROM sources WHERE id=?').get(old.id).version_id
      db.prepare('INSERT INTO source_guides (source_id, overview, questions_json, source_version_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(old.id, '历史指南正文', JSON.stringify(questions), oldVersion, new Date().toISOString())
    } finally { db.close() }
    await call('POST', '/api/providers', {
      name: '指南模型', kind: 'openai', base_url: provider.base_url, chat_model: 'guide-fixture', is_default: true,
      source_chat_context_tokens: 4096,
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
  assert.match(scope, /当前资料总量/)
  assert.equal(await dialog.getByTestId('guide-coverage').count(), 0)
  await dialog.getByRole('button', { name: '生成来源指南', exact: true }).click()

  // Overview and exactly three questions, each with its verbatim excerpt.
  await dialog.getByRole('heading', { name: '3 个有据问题', exact: true }).waitFor()
  const coverage = dialog.getByTestId('guide-coverage')
  assert.equal(await coverage.getAttribute('data-mode'), 'complete')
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

  async function switchGuide(name) {
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('.source-open').filter({ hasText: name }).first().click()
    await dialog.getByRole('button', { name: '来源指南', exact: true }).click()
    await dialog.getByTestId('guide-scope').waitFor()
  }
  await switchGuide(longTitle)
  await dialog.getByRole('button', { name: '生成来源指南', exact: true }).click()
  await coverage.waitFor()
  assert.equal(await coverage.getAttribute('data-mode'), 'partial')
  const receipt = await page.evaluate(id => window.notebook.request('GET', `/api/sources/${id}/guide`), longSource.id)
  const { sent_chunks, total_chunks } = receipt.guide.coverage
  assert.ok(sent_chunks < total_chunks)
  assert.equal(total_chunks, pages.length)
  const summary = await coverage.locator('summary').innerText()
  assert.ok(summary.includes(`${sent_chunks}/${total_chunks}`) && summary.includes('未送出'), summary)
  await coverage.locator('summary').click()
  assert.match(await coverage.innerText(), /4096 token/)
  assert.ok((await dialog.getByTestId('guide-version').innerText()).includes(receipt.guide.source_version_id))
  for (const [index, pageNumber] of [1, 10, 20].entries()) {
    const label = await items.nth(index).locator('.guide-location').innerText()
    assert.ok(label.includes(`第 ${pageNumber} 页`), label)
  }
  await switchGuide(oldTitle)
  assert.equal(await coverage.getAttribute('data-mode'), 'unknown')
  assert.match(await coverage.innerText(), /覆盖范围未知/)
  assert.ok((await dialog.getByTestId('guide-version').innerText()).includes(oldVersion))
  assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 2)
} finally {
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS source guide: document size, generated coverage, page anchors, legacy records and source follow-ups')
