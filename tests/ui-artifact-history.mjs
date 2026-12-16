// R2-T16/T17. The artifact editor's history view must be honest in both
// directions. Restoring a viewed historical revision submits the *current head*
// as its CAS base, not the viewed revision; an export started while reading
// history downloads that revision, not the head. On the audited source the
// restore button always submitted the viewed revision as its base (409), and
// both exports silently followed the head.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const bookName = '版本历史笔记本'
const title = '版本历史报告'
const r1Body = 'R1-SENTINEL-OLD-MEASUREMENT'
const r2Body = 'R2-SENTINEL-NEW-MEASUREMENT'
const answer = `## 核心结论\n\n${r1Body}，浓度 42 mM。[1]\n`
const errors = []
const provider = await mockProvider({ reply() { return answer } })
const area = await mkdtemp(path.join(tmpdir(), 'on-artifact-history-ui-'))
const dataDir = path.join(area, 'workspace')
const downloads = path.join(area, 'downloads')
await mkdir(downloads, { recursive: true })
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
  page.on('pageerror', error => errors.push(error.stack || String(error)))
  await page.waitForURL('notebook://app/index.html')
  return page
}
async function stop() { await app.close(); app = undefined }

try {
  const seed = await startCore(dataDir)
  let artifactId
  let bookId
  try {
    const call = seed.core.request.bind(seed.core)
    await call('POST', '/api/providers', { name: 'history-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'history-fixture', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    bookId = book.id
    const first = await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', content: '样本 A 的测量值 ALPHA-SCOPE-MARKER 是 42 mM。', kind: 'text' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', content: `BETA-SCOPE-MARKER ${'乙'.repeat(60_000)}`, kind: 'text' })
    const created = await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title, source_ids: [first.id] })
    artifactId = created.artifact.id
    assert.ok(created.sections[0].body.includes(r1Body), 'the fixture model must write the R1 sentinel')
    const edited = await call('PATCH', `/api/artifacts/${artifactId}/sections/${created.sections[0].id}`, {
      base_revision_id: created.revision.id, body: `${r2Body}，浓度 42 mM。[1]`,
    })
    assert.equal(edited.revision.revision_number, 2)
  } finally { await seed.cleanup() }

  const page = await launch()
  const rpc = (method, route, data) => page.evaluate(([verb, url, body]) => window.notebook.request(verb, url, body), [method, route, data])
  const openBook = async name => {
    await page.getByTitle(name, { exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  const editor = () => page.getByRole('dialog', { name: '结构化作品', exact: true })
  const history = () => editor().locator('.artifact-history')
  const historyToggle = () => history().locator('.artifact-history-toggle')
  const expandHistory = async () => {
    const toggle = historyToggle()
    await toggle.waitFor()
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'the history disclosure is expanded')
    await history().locator('ul button').first().waitFor()
  }
  const layoutWidths = () => editor().locator('.artifact-layout').evaluate(element => {
    const body = element.querySelector('.artifact-sections').getBoundingClientRect()
    const section = element.querySelector('.artifact-history').getBoundingClientRect()
    return { body: Math.round(body.width), history: Math.round(section.width), overflow: element.scrollWidth > element.clientWidth + 1 }
  })
  const viewRevision = async number => {
    await expandHistory()
    await editor().getByRole('button', { name: `第 ${number} 版 模型生成`, exact: true }).click()
    await editor().getByText(new RegExp(`第 ${number} 版.*历史版本（只读）`)).waitFor()
  }

  await openBook(bookName)
  await page.getByRole('button', { name: /版本历史报告/ }).click()
  const aside = history()
  await aside.waitFor()
  // F14: the version history starts collapsed so the long-form body gets the
  // width. The toggle is a real keyboard-operable button with
  // aria-expanded/aria-controls; versions stay hidden until it is opened.
  const toggle = historyToggle()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'the version history is collapsed by default')
  assert.equal(await toggle.getAttribute('aria-controls'), await aside.locator('ul').getAttribute('id'), 'the toggle names the list it controls')
  assert.equal(await editor().getByRole('button', { name: '版本历史（2）', exact: true }).count(), 1, 'the disclosure has a clear accessible name with the revision count')
  assert.equal(await editor().getByRole('button', { name: '第 2 版 人工修订', exact: true }).isVisible(), false, 'version buttons are not shown while collapsed')
  const collapsed = await layoutWidths()
  assert.ok(collapsed.body >= 600, `collapsed history gives the long-form body the wide column: ${JSON.stringify(collapsed)}`)
  assert.ok(collapsed.history <= 64, `collapsed history is only a narrow strip: ${JSON.stringify(collapsed)}`)
  assert.equal(collapsed.overflow, false, `the collapsed editor has no horizontal overflow: ${JSON.stringify(collapsed)}`)

  // Expanding with the keyboard keeps focus on the toggle and opens the same
  // bounded history column; collapsing returns the width to the body.
  await toggle.focus()
  await page.keyboard.press('Enter')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Enter expands the history')
  assert.equal(await toggle.evaluate(element => element === document.activeElement), true, 'expanding keeps focus on the toggle')
  await editor().getByRole('button', { name: '第 2 版 人工修订', exact: true }).waitFor()
  const expanded = await layoutWidths()
  assert.ok(expanded.history >= 220 && expanded.history <= 250, `expanded history takes the bounded column: ${JSON.stringify(expanded)}`)
  assert.ok(collapsed.body > expanded.body + 100, `collapsing returns width to the body: ${JSON.stringify({ collapsed, expanded })}`)
  await page.keyboard.press('Space')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'Space collapses the history')
  assert.equal(await toggle.evaluate(element => element === document.activeElement), true, 'collapsing keeps focus on the toggle')
  assert.equal(await editor().getByRole('button', { name: '第 2 版 人工修订', exact: true }).isVisible(), false, 'collapsing hides the version buttons again')
  await page.keyboard.press('Enter')
  await editor().getByRole('button', { name: '第 2 版 人工修订', exact: true }).waitFor()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Enter re-expands the history')
  assert.ok((await editor().innerText()).includes(r2Body), 'the editor opens on the current head')

  // Reading R1: the editor shows the older text and its read-only banner.
  await viewRevision(1)
  const viewing = await editor().innerText()
  assert.ok(viewing.includes(r1Body))
  assert.ok(!viewing.includes(r2Body))
  assert.equal(await editor().getByRole('button', { name: '恢复此版本', exact: true }).count(), 1)

  // R2-T17: both exports carry the revision the user is reading, not the head.
  const md = await readElectronDownload(app, editor().getByRole('button', { name: '导出 Markdown', exact: true }), path.join(downloads, 'revision-one.md'))
  const html = await readElectronDownload(app, editor().getByRole('button', { name: '导出 HTML', exact: true }), path.join(downloads, 'revision-one.html'))
  const mdText = md.bytes.toString('utf8')
  const htmlText = html.bytes.toString('utf8')
  assert.ok(mdText.includes(r1Body), 'the Markdown download must carry the viewed R1 body')
  assert.ok(!mdText.includes(r2Body), 'the Markdown download must not silently read the head')
  assert.ok(htmlText.includes(r1Body), 'the HTML download must carry the viewed R1 body')
  assert.ok(!htmlText.includes(r2Body), 'the HTML download must not silently read the head')

  // R2-T16: restoring the viewed R1 with the current head R2 as its base.
  await editor().getByRole('button', { name: '恢复此版本', exact: true }).click()
  await editor().getByText(/已恢复并保存为第 3 版/).waitFor()
  const r3 = await rpc('GET', `/api/artifacts/${artifactId}`)
  assert.equal(r3.revision.revision_number, 3)
  assert.equal(r3.revision.origin, 'restored')
  assert.ok(r3.sections[0].body.includes(r1Body), 'the restored revision must equal the viewed R1')

  // Conflict path: the editor still shows R1 while another writer moves the head
  // to R4. The restore must report the conflict, keep the view on R1 and leave
  // the head alone; the refresh from the 409 makes the next click succeed.
  await viewRevision(1)
  const before = await rpc('GET', `/api/artifacts/${artifactId}`)
  const r4 = await rpc('PATCH', `/api/artifacts/${artifactId}/sections/${before.sections[0].id}`, {
    base_revision_id: before.revision.id, body: `${r2Body}，后续外部编辑。[1]`,
  })
  assert.equal(r4.revision.revision_number, 4)
  await editor().getByRole('button', { name: '恢复此版本', exact: true }).click()
  await editor().getByText(/已变化/).waitFor()
  assert.equal((await rpc('GET', `/api/artifacts/${artifactId}`)).revision.revision_number, 4, 'a conflicted restore must not append a revision')
  await editor().getByText(/第 1 版.*历史版本（只读）/).waitFor()

  await editor().getByRole('button', { name: '恢复此版本', exact: true }).click()
  await editor().getByText(/已恢复并保存为第 5 版/).waitFor()
  const r5 = await rpc('GET', `/api/artifacts/${artifactId}`)
  assert.equal(r5.revision.revision_number, 5)
  assert.ok(r5.sections[0].body.includes(r1Body))

  // R2-T21: the studio offers an explicit source scope for both the immediate
  // generation and the schedule, and an empty scope is never the whole book.
  await editor().getByRole('button', { name: '关闭', exact: true }).click()
  const callsBefore = provider.calls.length
  await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '生成', exact: true }).click()
  const create = editor()
  const picker = create.getByRole('group', { name: '选择来源' })
  await picker.waitFor()
  const generate = create.getByRole('button', { name: '生成研究报告', exact: true })
  assert.ok((await picker.innerText()).includes('论文甲'))
  assert.ok((await picker.innerText()).includes('论文乙'))
  await picker.getByRole('checkbox', { name: '论文甲', exact: true }).uncheck()
  await picker.getByRole('checkbox', { name: '论文乙', exact: true }).uncheck()
  assert.equal(await generate.isDisabled(), true, 'an empty scope must not fall back to the whole notebook')
  await picker.getByRole('checkbox', { name: '论文甲', exact: true }).check()
  assert.equal(await generate.isDisabled(), false)
  await generate.click()
  await create.getByText(/已生成第 1 版/).waitFor({ timeout: 30_000 })
  const scopedPrompt = JSON.stringify(provider.calls[provider.calls.length - 1].body)
  assert.ok(provider.calls.length > callsBefore)
  assert.ok(scopedPrompt.includes('ALPHA-SCOPE-MARKER'), 'the selected source must reach the model')
  assert.ok(!scopedPrompt.includes('BETA-SCOPE-MARKER'), 'the unselected source must never reach the prompt')
  const listed = await rpc('GET', `/api/notebooks/${bookId}/artifacts`)
  const created = await rpc('GET', `/api/artifacts/${listed.at(-1).id}`)
  assert.deepEqual([...new Set(created.sections.flatMap(section => (section.evidence ?? []).map(item => item.source_title)))], ['论文甲'])

  assert.deepEqual(errors, [])
  await stop()
  console.log('PASS restored a viewed historical revision with the current head as its CAS base, kept the view across a real conflict, and generated a scoped report from the chosen source only')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(-5500))
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
