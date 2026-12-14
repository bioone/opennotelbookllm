// T11-E desktop evidence: an Ask result with gaps offers deep research; the
// report dialog runs two supplementary rounds against a real (loopback) search
// endpoint, then shows the rounds, the numbered evidence, the remaining
// unresolved questions and why it stopped.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '研究报告验收'
const question = '传感器在两种条件下的响应时间和工作电压是多少？'
const libraryText = '20 °C 干燥条件下中位响应时间 80 ms。'
const wetText = '35 °C 湿润条件下中位响应时间 0.12 s。'
const voltageText = '工作电压范围 3.3 V 至 5 V。'

const page = (index, title, extract) => ({ pageid: 10 + index, index, title, extract, fullurl: `https://zh.wikipedia.org/wiki/${encodeURIComponent(title)}` })
async function searchFixture() {
  const queries = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://placeholder')
    // R2-T15: the report candidate read fetches the page itself.
    if (url.pathname.startsWith('/page-')) {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<html><head><title>${url.pathname}</title></head><body><p>${url.pathname === '/page-wet' ? 'FULL_PAGE_WET_0.12_S' : 'FULL_PAGE_VOLTAGE_3.3_V'}</p></body></html>`)
      return
    }
    const query = url.searchParams.get('gsrsearch') || ''
    queries.push(query)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ batchcomplete: true, query: { pages: query.includes('工作电压') ? [page(1, '工作电压', voltageText)] : [page(2, '湿润条件', wetText)] } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { queries, base_url: `http://127.0.0.1:${server.address().port}`, close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}

let heldReport
const provider = await mockProvider({
  async reply(body) {
    const system = String(body.messages[0]?.content || '')
    const input = JSON.parse(body.messages.at(-1).content)
    if (system.startsWith('Ask planning')) return JSON.stringify({ reasoning: '先查库内记录。', searches: [{ term: '响应时间', instructions: '找出响应时间记录。' }] })
    if (system.startsWith('Ask individual')) return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: input.evidence.map(item => item.ref) }] })
    if (system.startsWith('Ask synthesis')) {
      const allowed = [...new Set(input.answers.flatMap(answer => answer.blocks.flatMap(block => block.citations)))]
      return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: allowed.slice(0, 1) }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] })
    }
    if (system.startsWith('你是研究报告助手')) {
      if (heldReport) {
        heldReport.received.resolve()
        await heldReport.release.promise
      }
      const web = input.evidence.filter(item => item.kind === 'web')
      if (web.length === 0) return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] })
      if (web.length === 1) return JSON.stringify({ blocks: [{ text: '湿润条件下中位响应时间 0.12 s。', citations: [2] }], gaps: [{ kind: 'unsupported', text: '工作电压范围' }] })
      return JSON.stringify({ blocks: [{ text: '干燥 80 ms、湿润 0.12 s，工作电压 3.3–5 V。', citations: [1, 2, 3] }], gaps: [] })
    }
    throw new Error(`unexpected prompt: ${system.slice(0, 50)}`)
  },
})

const area = await mkdtemp(path.join(tmpdir(), 'on-deep-research-ui-'))
const dataDir = path.join(area, 'workspace')
let app

const pageErrors = []
async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  page.on('pageerror', error => pageErrors.push(error.stack || String(error)))
  await page.waitForURL('notebook://app/index.html')
  return page
}

let fixture
let previousMap

try {
  const seed = await startCore(dataDir)
  fixture = await searchFixture()
  // R2-T15: the candidate read must reach the loopback page, not the internet.
  const mapPath = path.join(area, 'web-fixture-map.json')
  await writeFile(mapPath, JSON.stringify({
    [`https://zh.wikipedia.org/wiki/${encodeURIComponent('湿润条件')}`]: `${fixture.base_url}/page-wet`,
    [`https://zh.wikipedia.org/wiki/${encodeURIComponent('工作电压')}`]: `${fixture.base_url}/page-voltage`,
  }))
  previousMap = process.env.ON_WEB_FIXTURE_MAP
  process.env.ON_WEB_FIXTURE_MAP = mapPath
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    await call('POST', '/api/notebooks', { name: '空白笔记本' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: libraryText })
    await call('POST', '/api/providers', { name: '报告模型', kind: 'openai', base_url: provider.base_url, chat_model: 'report-fixture', is_default: true })
    // A successful live run against the loopback fixture remembers the endpoint,
    // which is where the report's own live rounds will search.
    await call('POST', `/api/notebooks/${book.id}/research-runs`, { query: '响应时间', mode: 'fast', budget: 1, search_base_url: fixture.base_url })
  } finally { await seed.cleanup() }

  const page = await launch()
  const region = page.getByRole('region', { name: '全库 Ask', exact: true })
  await page.getByRole('button', { name: '全库搜索', exact: true }).click()
  await page.getByRole('button', { name: '全库 Ask', exact: true }).click({ timeout: 5000 })
  await region.getByRole('textbox', { name: '研究问题' }).fill(question)
  await region.getByRole('group', { name: '研究范围' }).getByRole('checkbox', { name: bookName }).check()
  await region.getByRole('button', { name: '开始研究', exact: true }).click()
  await region.getByRole('region', { name: '证据缺口' }).waitFor({ timeout: 20_000 })
  assert.match(await region.getByRole('region', { name: '证据缺口' }).innerText(), /湿润条件下的响应时间/)

  await region.getByRole('button', { name: '深入外部研究', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '深入研究报告', exact: true })
  await dialog.waitFor()
  await dialog.getByRole('button', { name: '生成报告', exact: true }).click()

  await dialog.getByTestId('report-stop').waitFor({ timeout: 20_000 })
  assert.match(await dialog.getByTestId('report-stop').innerText(), /两轮补证后证据已补全/)
  assert.match(await dialog.getByTestId('report-stop').innerText(), /检索 2\/2 次/)

  // Two rounds, each with the previous gap as its query and the found candidate.
  const rounds = dialog.locator('.report-round')
  assert.equal(await rounds.count(), 2)
  const roundsText = await dialog.getByRole('region', { name: '补证轮次' }).innerText()
  assert.match(roundsText, /第 1 轮[\s\S]*湿润条件下的响应时间/)
  assert.match(roundsText, /第 2 轮[\s\S]*工作电压范围/)
  assert.match(roundsText, /湿润条件/)
  assert.match(roundsText, /工作电压/)

  // Evidence is numbered: the library first, then each round's page, and the
  // point cites all three.
  const evidence = dialog.getByRole('region', { name: '报告证据' })
  assert.equal(await evidence.locator('.report-evidence').count(), 3)
  const evidenceText = await evidence.innerText()
  assert.match(evidenceText, /\[1\][\s\S]*干燥记录[\s\S]*80 ms/)
  assert.match(evidenceText, /\[2\][\s\S]*湿润条件[\s\S]*0\.12 s/)
  assert.match(evidenceText, /\[3\][\s\S]*工作电压[\s\S]*3\.3 V/)
  assert.match(evidenceText, /zh\.wikipedia\.org\/wiki\//)
  assert.match(await dialog.getByRole('region', { name: '报告要点' }).innerText(), /\[1\] \[2\] \[3\]/)
  assert.equal(await dialog.getByRole('region', { name: '未解问题' }).count(), 0, 'a resolved report names no open gap')

  // The rounds really searched: two distinct queries reached the endpoint.
  assert.deepEqual(fixture.queries, ['响应时间', '湿润条件下的响应时间', '工作电压范围'])
  const reportPrompts = provider.calls.filter(call => String(call.body.messages[0]?.content || '').startsWith('你是研究报告助手'))
  assert.equal(reportPrompts.length, 3)

  const firstId = await dialog.getByTestId('report-stop').getAttribute('data-report-id')
  assert.ok(firstId)
  await dialog.getByRole('button', { name: '关闭研究报告' }).click()
  await dialog.waitFor({ state: 'hidden' })

  // R2-T14: after a restart the report is found by its notebook, reopens with
  // the same id and excerpts, and another notebook never shows it.
  await app.close(); app = null
  const restarted = await launch()
  const region2 = restarted.getByRole('region', { name: '全库 Ask', exact: true })
  await restarted.getByRole('button', { name: '全库搜索', exact: true }).click()
  await restarted.getByRole('button', { name: '全库 Ask', exact: true }).click({ timeout: 5000 })
  await region2.getByRole('textbox', { name: '研究问题' }).fill(question)
  await region2.getByRole('group', { name: '研究范围' }).getByRole('checkbox', { name: bookName }).check()
  await region2.getByRole('button', { name: '开始研究', exact: true }).click()
  await region2.getByRole('region', { name: '证据缺口' }).waitFor({ timeout: 20_000 })
  await region2.getByRole('button', { name: '深入外部研究', exact: true }).click()
  const dialog2 = restarted.getByRole('dialog', { name: '深入研究报告', exact: true })
  await dialog2.waitFor({ timeout: 10_000 })
  await dialog2.getByTestId('report-entry').first().waitFor({ timeout: 10_000 })
  assert.equal(await dialog2.getByTestId('report-entry').count(), 1)
  assert.match(await dialog2.getByTestId('report-entry').innerText(), /传感器在两种条件下的响应时间和工作电压是多少？/)
  assert.match(await dialog2.getByTestId('report-status').innerText(), /已完成/)
  await dialog2.getByRole('button', { name: '打开报告', exact: true }).click()
  await dialog2.getByTestId('report-stop').waitFor({ timeout: 10_000 })
  assert.equal(await dialog2.getByTestId('report-stop').getAttribute('data-report-id'), firstId, 'the reopened report is the same report')
  assert.match(await dialog2.getByTestId('report-stop').innerText(), /两轮补证后证据已补全/)
  assert.match(await dialog2.getByRole('region', { name: '报告证据' }).innerText(), /\[1\][\s\S]*干燥记录[\s\S]*80 ms/)
  // Switching the notebook shows that notebook's list: empty, with the entry.
  await dialog2.getByRole('button', { name: '返回报告列表', exact: true }).click()
  await dialog2.getByTestId('report-entry').first().waitFor()
  await dialog2.getByLabel('归档笔记本').selectOption({ label: '空白笔记本' })
  await dialog2.getByTestId('report-empty').waitFor({ timeout: 10_000 })
  assert.equal(await dialog2.getByTestId('report-entry').count(), 0)
  await dialog2.getByLabel('归档笔记本').selectOption({ label: bookName })
  await dialog2.getByTestId('report-entry').first().waitFor({ timeout: 10_000 })
  assert.equal(await dialog2.getByTestId('report-entry').count(), 1)

  // R2-T15: the pages this report read are inbox candidates, tied to their
  // round. The excerpt is what the report stored; reading fetches the page and
  // only then can it be approved. The other candidate is rejected.
  // Reopen the report after the notebook switch left the list view.
  await dialog2.getByRole('button', { name: '打开报告', exact: true }).click()
  await dialog2.getByTestId('report-stop').waitFor({ timeout: 10_000 })
  const candidates = dialog2.getByRole('region', { name: '收件箱候选' })
  const entries = candidates.getByTestId('report-candidate')
  await entries.first().waitFor({ timeout: 10_000 })
  assert.equal(await entries.count(), 2)
  const states = async () => (await candidates.getByTestId('candidate-state').allInnerTexts()).join(' | ')
  assert.match(await states(), /未阅读 · 第 1 轮/)
  assert.match(await states(), /未阅读 · 第 2 轮/)
  assert.doesNotMatch(await candidates.innerText(), /FULL_PAGE_WET_0\.12_S/, 'the stored excerpt is not the fetched page')
  await candidates.getByRole('button', { name: '阅读页面：湿润条件' }).click()
  await dialog2.getByRole('button', { name: '批准入库：湿润条件' }).waitFor({ timeout: 10_000 })
  assert.match(await candidates.locator('.report-page-preview').innerText(), /FULL_PAGE_WET_0\.12_S/, 'the reader can see the exact page before approval')
  await candidates.getByRole('button', { name: '批准入库：湿润条件' }).click()
  await candidates.getByText('已入库', { exact: false }).first().waitFor({ timeout: 10_000 })
  assert.match(await states(), /已入库 · 第 1 轮/)
  assert.doesNotMatch(await candidates.innerText(), /FULL_PAGE_VOLTAGE/, 'the rejected candidate page was never fetched')
  await candidates.getByRole('button', { name: '拒绝：工作电压' }).click()
  await candidates.getByText('已拒绝', { exact: false }).first().waitFor({ timeout: 10_000 })
  // Submitting the report again is idempotent: the same two candidates remain.
  await candidates.getByRole('button', { name: '把网页候选送入收件箱' }).click()
  await dialog2.getByTestId('report-candidate').nth(1).waitFor({ timeout: 10_000 })
  assert.equal(await dialog2.getByTestId('report-candidate').count(), 2)
  assert.match(await states(), /已入库 · 第 1 轮/)
  assert.match(await states(), /已拒绝 · 第 2 轮/)

  // R3-T13: a pending report survives a closed dialog, its ID is stable on
  // reopen, and cancelling never publishes a late answer or replays a call.
  heldReport = { received: Promise.withResolvers(), release: Promise.withResolvers() }
  await dialog2.getByRole('button', { name: '返回报告列表' }).click()
  await dialog2.getByRole('button', { name: '生成报告', exact: true }).click()
  const progress = dialog2.getByTestId('report-progress')
  await progress.getByRole('button', { name: '取消研究', exact: true }).waitFor()
  await Promise.race([
    heldReport.received.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('model call did not reach fixture')), 10_000).unref()),
  ])
  const pendingId = await progress.getAttribute('data-report-id')
  assert.ok(pendingId && pendingId !== firstId)
  await dialog2.getByRole('button', { name: '关闭研究报告' }).click()
  await region2.getByRole('button', { name: '深入外部研究', exact: true }).click()
  await dialog2.getByRole('button', { name: '查看进度', exact: true }).click()
  assert.equal(await progress.getAttribute('data-report-id'), pendingId)
  await progress.getByRole('button', { name: '取消研究', exact: true }).click()
  await progress.getByTestId('report-terminal').waitFor()
  assert.equal(await progress.getByTestId('report-terminal').innerText(), '已取消')
  heldReport.release.resolve()
  await dialog2.getByRole('button', { name: '返回报告列表' }).click()
  await dialog2.getByTestId('report-entry').filter({ hasText: '已取消' }).waitFor()
  assert.equal(await dialog2.getByTestId('report-entry').count(), 2)
  assert.equal(provider.calls.filter(call => String(call.body.messages[0]?.content || '').startsWith('你是研究报告助手')).length, 4)
  assert.deepEqual(pageErrors, [])
} finally {
  heldReport?.release.resolve()
  if (app) await app.close()
  await provider.close()
  if (fixture) await fixture.close()
  if (previousMap === undefined) delete process.env.ON_WEB_FIXTURE_MAP
  else process.env.ON_WEB_FIXTURE_MAP = previousMap
  await rm(area, { recursive: true, force: true })
}
console.log('PASS deep research: two supplementary rounds, numbered evidence, a stop reason, and read-before-approve inbox candidates')
