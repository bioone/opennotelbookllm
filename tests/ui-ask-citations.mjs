// R2-T09. Opening a citation in a committed Ask result asks the server first.
// An unchanged record opens the live source; a record whose text moved on keeps
// showing the answer-time excerpt and never lands on the new words; a source
// that left the research scope offers nothing to open at all.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '引用核验笔记本'
const sourceTitle = '校准网页记录'
const question = '校准观测记录是什么？'
const oldText = 'OLD_SENTINEL 观测记录：校准在零点完成。'
const newText = 'NEW_SENTINEL 改版正文：校准改在正午完成。'
const area = await mkdtemp(path.join(tmpdir(), 'on-ask-citations-ui-'))
const dataDir = path.join(area, 'workspace')
const provider = await mockProvider({ reply: body => {
  const system = String(body.messages[0]?.content || '')
  const data = JSON.parse(body.messages.at(-1).content)
  if (system.startsWith('Ask planning')) return JSON.stringify({ reasoning: '查证校准记录。', searches: [{ term: '校准观测', instructions: '寻找记录。' }] })
  if (system.startsWith('Ask individual')) {
    return JSON.stringify({ blocks: [{ text: '旧观测记录。', citations: data.evidence.map(item => item.ref) }] })
  }
  const refs = [...new Set(data.answers.flatMap(answer => answer.blocks.flatMap(block => block.citations)))]
  return JSON.stringify({ blocks: [{ text: '汇总：记录显示校准在零点完成。', citations: refs }] })
} })
let app
let sourceId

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
async function stop() { await app.close(); app = undefined }
async function mutate(run) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try { run(db) } finally { db.close() }
}
async function openAsk(page) {
  await page.getByRole('button', { name: '全库搜索', exact: true }).click()
  await page.getByRole('button', { name: '全库 Ask', exact: true }).click({ timeout: 5_000 })
  const region = page.getByRole('region', { name: '全库 Ask', exact: true })
  await region.getByText('汇总：记录显示校准在零点完成。', { exact: true }).waitFor()
  return region
}
async function openCitation(page, region) {
  const final = region.getByRole('region', { name: '已完成研究结果' })
  await final.getByText(`[1] ${sourceTitle} · 资料`, { exact: true }).click()
  await final.getByRole('button', { name: `打开资料：${sourceTitle}`, exact: true }).click()
}

try {
  const seed = await startCore(dataDir)
  try {
    const call = seed.core.request.bind(seed.core)
    const model = name => call('POST', '/api/providers', { name, kind: 'openai', base_url: provider.base_url, chat_model: name })
    const plan = await model('ask-plan-fixture')
    const individual = await model('ask-individual-fixture')
    const synthesis = await model('ask-synthesis-fixture')
    const book = await call('POST', '/api/notebooks', { name: bookName })
    const source = await call('POST', '/api/sources', { notebook_id: book.id, title: sourceTitle, kind: 'web', url: 'https://example.org/page', content: oldText })
    sourceId = source.id
    const job = await call('POST', '/api/search/ask', {
      question, notebook_ids: [book.id], search_mode: 'text',
      strategy_provider_id: plan.id, answer_provider_id: individual.id, final_provider_id: synthesis.id,
    })
    let done = job
    for (let attempt = 0; attempt < 250 && ['queued', 'running'].includes(done.status); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 30))
      done = await call('GET', `/api/search/ask/${job.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
    assert.ok(done.result.citations.some(item => item.kind === 'source' && item.content.includes('OLD_SENTINEL')))
  } finally { await seed.cleanup() }

  // Unchanged: the server resolves the citation to the current text and the
  // source opens as usual.
  let page = await launch()
  let region = await openAsk(page)
  await openCitation(page, region)
  const dialog = page.getByRole('dialog').last()
  await dialog.waitFor()
  await dialog.getByText(sourceTitle, { exact: false }).first().waitFor()
  assert.match(await dialog.innerText(), new RegExp(sourceTitle))
  await dialog.getByRole('button', { name: '关闭窗口' }).click()
  await stop()

  // The page moves to v2: the citation keeps its own excerpt and does not open
  // the changed words.
  await mutate(db => {
    const hash = createHash('sha256').update(newText).digest('hex')
    db.prepare('UPDATE sources SET content=?, content_hash=? WHERE id=?').run(newText, hash, sourceId)
    db.prepare('UPDATE chunks SET content=?, content_hash=? WHERE source_id=?').run(newText, hash, sourceId)
  })
  page = await launch()
  region = await openAsk(page)
  await openCitation(page, region)
  // Re-created after each relaunch: a locator belongs to the page it was made on.
  const status = () => region.getByRole('region', { name: '已完成研究结果' }).locator('[data-testid^="ask-resolve-"]')
  await status().waitFor()
  assert.equal(await status().getAttribute('data-status'), 'snapshot_only')
  assert.match(await status().innerText(), /当前原文与回答时已不同/)
  assert.match(await region.getByRole('region', { name: '已完成研究结果' }).locator('blockquote').first().innerText(), /OLD_SENTINEL/)
  assert.ok(!(await region.innerText()).includes('NEW_SENTINEL'), 'the changed text must never appear in the Ask result')
  assert.equal(await page.getByRole('dialog').count(), 0, 'a stale citation must not open anything')
  await stop()

  // Out of scope: nothing current to offer, and the excerpt still stands.
  await mutate(db => { db.prepare('DELETE FROM notebook_sources WHERE source_id=?').run(sourceId) })
  page = await launch()
  region = await openAsk(page)
  await openCitation(page, region)
  await status().waitFor()
  assert.equal(await status().getAttribute('data-status'), 'unavailable')
  assert.match(await status().innerText(), /资料已不在本次研究范围内/)
  assert.equal(await page.getByRole('dialog').count(), 0)
  await stop()
  console.log('PASS Ask citations resolve on the server: unchanged opens, changed and unlinked keep the answer-time snapshot')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(-4000))
  throw error
} finally {
  try { await app?.close() } finally { await provider.close(); await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
}
