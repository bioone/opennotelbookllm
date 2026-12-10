// T20-C desktop evidence: a person classifies a source, confirms one label,
// dismisses another, filters the library by a label with its basis shown, and
// the confirmed label survives a reload while the dismissal stays gone.
//
// What it does not prove: the same flow against a real provider. The classifier
// is this file's mock, and the default egress policy still allows it because it
// listens on loopback.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const title = '标签证据资料'
const sourceText = '抗体从头设计需要经过结构生成、序列设计与实验验证，BLI 用于测定亲和力。'
const provider = await mockProvider({
  reply(body) {
    const system = String(body.messages[0]?.content || '')
    assert.ok(system.startsWith('你是资料标签助手'), 'the tag scenario must not send anything else to the model')
    return JSON.stringify({ tags: [{ tag: '抗体设计', confidence: 0.88 }, { tag: '实验验证' }] })
  },
})
const area = await mkdtemp(path.join(tmpdir(), 'on-source-tags-ui-'))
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
    await call('POST', '/api/providers', {
      name: '标签模型', kind: 'openai', base_url: provider.base_url, chat_model: 'tag-fixture', is_default: true,
    })
    const book = await call('POST', '/api/notebooks', { name: '标签验收' })
    await call('POST', '/api/sources', { notebook_id: book.id, title, content: sourceText, kind: 'text' })
  } finally { await seed.cleanup() }

  const page = await launch()
  const openLibrary = async () => {
    await page.getByRole('button', { name: '打开全局资料库' }).click()
    await page.getByRole('heading', { name: '全局资料库', exact: true }).waitFor()
  }
  await openLibrary()
  const row = page.locator('.library-row').filter({ hasText: title })
  await row.waitFor()
  const tag = name => row.locator(`.source-tag[data-tag="${name}"]`)

  // One classification proposes both labels, and the screen says who decided.
  await row.getByRole('button', { name: '自动分类', exact: true }).click()
  await tag('抗体设计').waitFor({ timeout: 20_000 })
  assert.ok(
    (await tag('抗体设计').locator('.tag-basis').innerText()).includes('由 tag-fixture 于'),
    'the automatic basis names the connection and model that decided',
  )
  assert.equal(provider.calls.filter(call => call.path.endsWith('/chat/completions')).length, 1)
  assert.match(String(provider.calls[0].body.messages[1].content), /抗体从头设计/)

  // Confirming keeps the automatic basis and takes the proposal buttons away.
  await tag('抗体设计').getByRole('button', { name: '确认', exact: true }).click()
  await tag('抗体设计').getByRole('button', { name: '确认', exact: true }).waitFor({ state: 'detached' })
  assert.ok((await tag('抗体设计').getAttribute('class')).includes('confirmed'))
  assert.ok((await tag('抗体设计').locator('.tag-basis').innerText()).includes('由 tag-fixture 于'))

  // Dismissing takes the label off the source and off the library list.
  await tag('实验验证').getByRole('button', { name: '撤销', exact: true }).click()
  await tag('实验验证').waitFor({ state: 'detached' })

  // The confirmed label filters the library and the row shows the basis.
  await tag('抗体设计').getByRole('button', { name: '按标签「抗体设计」筛选', exact: true }).click()
  await page.locator('.library-tag-filter').waitFor()
  assert.ok((await page.locator('.library-tag-basis').first().innerText()).includes('筛选依据：抗体设计'))
  assert.equal(await row.count(), 1, 'filtering by a label keeps the source that carries it')

  // A reload keeps the confirmed label and does not revive the dismissal.
  await page.reload()
  await openLibrary()
  await row.waitFor()
  await tag('抗体设计').waitFor()
  assert.equal(await tag('实验验证').count(), 0)
} finally {
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS source tags: classify, confirm, dismiss, filter and reload')
