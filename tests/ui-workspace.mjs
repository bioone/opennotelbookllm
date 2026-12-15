import { _electron as electron } from 'playwright'
import { createRequire } from 'node:module'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { binary, mockProvider, root, startCore, waitForJob, electronEnv } from './fixtures.mjs'
import { scanFixtures } from './ocr-fixture.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-workspace-ui-'))
const output = path.join(root, 'test-output')
await mkdir(output, { recursive: true })
const report = { environment: null }

// Read from the running process; never hardcoded.
async function environment(page) {
  const window = await app.browserWindow(page)
  return {
    platform: process.platform,
    architecture: process.arch,
    electron: await window.evaluate(win => process.versions.electron),
    window_visible: await window.evaluate(win => win.isVisible()),
    document_hidden: await page.evaluate(() => document.hidden),
    headless: process.platform === 'linux' && !process.env.DISPLAY,
    display: process.env.DISPLAY ?? null,
  }
}
const dataDir = path.join(area, 'active')
const archive = path.join(area, '完整工作区.onworkspace')
const invalidArchive = path.join(area, 'invalid.onworkspace')
const office = await readFile(path.join(root, 'tests/fixtures/document-import/office/modern-paper.docx'))
const mp3 = await readFile(path.join(root, 'crates/notebook-audio-preprocess/tests/fixtures/stereo-cbr.mp3'))
const { pdf } = scanFixtures()
const embeddingStarted = Promise.withResolvers()
const allowEmbedding = Promise.withResolvers()
const provider = await mockProvider({
  speechAudio: mp3,
  beforeEmbed: async () => { embeddingStarted.resolve(); await allowEmbedding.promise },
  reply: body => body.messages[0].content.startsWith('你是播客台词编辑')
    ? JSON.stringify({ lines: [{ speaker_id: 'speaker-host', text: '欢迎核对资料。', evidence_excerpt: '播客简报' }] })
    : '## 工作区播客提纲',
})
let app
try {
  const seed = await startCore(dataDir)
  let notebook, podcastAudio, podcastFile, episodeId, voiceJobId
  try {
    const request = seed.core.request.bind(seed.core)
    await request('POST', '/api/providers', { name: '工作区测试模型', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture', embedding_model: 'fixture-embedding', is_default: true })
    notebook = await request('POST', '/api/notebooks', { name: '工作区快照' })
    const podcast = await request('POST', `/api/notebooks/${notebook.id}/podcasts`, { title: '已生成播客', briefing: '播客简报', speaker_ids: ['speaker-host'] })
    const speech = await request('POST', `/api/notebooks/${notebook.id}/podcasts/${podcast.id}/speak`, {})
    assert.equal((await waitForJob(request, speech)).status, 'completed')
    const voice = await request('POST', `/api/notebooks/${notebook.id}/podcasts/${podcast.id}/voice`, {})
    assert.equal((await waitForJob(request, voice)).status, 'completed')
    episodeId = podcast.id
    voiceJobId = voice.id
    const [voiced] = await request('GET', `/api/notebooks/${notebook.id}/podcasts`)
    assert.equal(voiced.audio_format, 'wav')
    podcastFile = path.join(dataDir, 'assets', 'podcasts', `${voiced.timeline_id}.wav`)
    podcastAudio = await readFile(podcastFile)
    assert.equal(podcastAudio.toString('ascii', 8, 12), 'WAVE')
  } finally { await seed.cleanup() }
  await writeFile(invalidArchive, 'invalid archive')
  const inputPdf = path.join(area, 'PDF 原件.pdf')
  const inputOffice = path.join(area, 'Office 原件.docx')
  await Promise.all([writeFile(inputPdf, pdf), writeFile(inputOffice, office)])

  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  app = await electron.launch({
    executablePath: require('electron'), args,
    env: electronEnv({ ON_DATA_DIR: dataDir, ON_TEST_PROFILE_DIR: path.join(area, 'profile'), ON_CORE_BIN: binary }),
    timeout: 30_000,
  })
  let page = await app.firstWindow()
  await page.getByRole('heading', { name: notebook.name }).waitFor()
  // Read the environment after the window has really been shown, so
  // window_visible reflects the visible run instead of the launch moment.
  report.environment = await environment(page)
  report.headless_variant = report.environment.headless
    ? { status: 'passed', mode: 'offscreen' }
    : { status: 'not_run', reason: 'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome' }
  // R3-T21: a task and a filtered library entry open the same saved episode.
  const beforeOpen = provider.calls.length
  const library = page.getByRole('region', { name: '成果库', exact: true })
  const entry = library.getByRole('button', { name: '打开播客 已生成播客', exact: true })
  const podcastDialog = page.getByRole('dialog', { name: '播客提纲' })
  const checkEpisode = async () => {
    await podcastDialog.locator(`article[data-episode-id="${episodeId}"]`).waitFor()
    assert.equal(await podcastDialog.locator('article').count(), 1)
    await podcastDialog.getByRole('button', { name: '关闭窗口' }).click()
    await podcastDialog.waitFor({ state: 'hidden' })
  }
  await entry.waitFor()
  assert.equal(await entry.getAttribute('data-result-id'), episodeId)
  const viewport = page.viewportSize() ?? { width: 1280, height: 900 }
  await page.setViewportSize({ width: 820, height: 900 })
  assert.ok(await entry.evaluate(button => button.scrollWidth <= button.clientWidth + 1), 'narrow result name fits')
  await library.getByRole('button', { name: '学习', exact: true }).click()
  await entry.waitFor({ state: 'detached' })
  await library.getByRole('button', { name: '媒体', exact: true }).click()
  await library.getByRole('searchbox').fill('找不到的节目')
  await library.getByText('没有匹配的成果。').waitFor()
  await library.getByRole('searchbox').fill('已生成')
  await entry.press('Enter')
  await checkEpisode()
  assert.equal(await library.getByRole('searchbox').inputValue(), '已生成')
  await page.setViewportSize(viewport)
  await page.locator('.sidebar-action[aria-label="任务中心"]').click()
  const tasks = page.getByRole('dialog', { name: '任务中心' })
  await tasks.locator(`li[data-job-id="${voiceJobId}"] button`).click()
  await tasks.getByRole('button', { name: '打开播客', exact: true }).click()
  await checkEpisode()
  assert.equal(provider.calls.length, beforeOpen, 'opening an existing result must not call a provider')
  await app.evaluate(({ dialog }, paths) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.archive })
    dialog.showOpenDialog = async (_window, options) => ({
      canceled: false,
      filePaths: options.filters[0].extensions.includes('onworkspace') ? [paths.invalidArchive] : [paths.inputPdf, paths.inputOffice],
    })
    dialog.showMessageBox = async (_window, options) => {
      if (options.type === 'info') globalThis.restoreResult = options.detail
      return { response: 1 }
    }
  }, { archive, invalidArchive, inputPdf, inputOffice })
  const jobs = await page.evaluate(async notebookId => {
    const selection = await window.notebook.pickImportFiles()
    return window.notebook.importFiles(selection.id, { notebook_ids: [notebookId], transformation_ids: [], embed: false })
  }, notebook.id)
  const deadline = Date.now() + 30_000
  for (;;) {
    const statuses = await page.evaluate(ids => Promise.all(ids.map(id => window.notebook.request('GET', `/api/jobs/${id}`))), jobs.map(job => job.id))
    if (statuses.every(job => job.status === 'completed')) break
    if (statuses.some(job => job.status === 'failed') || Date.now() >= deadline) throw new Error(JSON.stringify(statuses))
    await delay(100)
  }
  const {sources} = await page.evaluate(id => window.notebook.request('GET', `/api/notebooks/${id}/workspace`), notebook.id)
  const pdfSource = sources.find(source => source.kind === 'pdf')
  const officeSource = sources.find(source => source.kind === 'document')
  assert.ok(pdfSource && officeSource)
  const scanned = await page.evaluate(id => window.notebook.request('GET', `/api/sources/${id}`), pdfSource.id)
  assert.match(scanned.content, /OFFLINE SCAN CHECK/i)
  const embeddingJob = await page.evaluate(({sourceId, notebookId}) => window.notebook.request(
    'POST', `/api/sources/${sourceId}/embed`, {notebook_id: notebookId}),
  {sourceId: pdfSource.id, notebookId: notebook.id})
  await embeddingStarted.promise
  await page.getByRole('button', { name: '工作区备份', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '工作区备份' })
  await dialog.getByRole('button', { name: '备份整个工作区' }).click()
  await dialog.getByRole('alert').getByText(/后台任务正在进行/).waitFor()
  await assert.rejects(access(archive), {code:'ENOENT'})
  const status = () => page.evaluate(id => window.notebook.request('GET', `/api/jobs/${id}`), embeddingJob.id)
  assert.equal((await status()).status, 'running')
  allowEmbedding.resolve()
  for (let attempts = 0; (await status()).status !== 'completed'; attempts++) {
    if (attempts >= 100) throw new Error(JSON.stringify(await status()))
    await delay(100)
  }
  await dialog.getByRole('button', { name: '备份整个工作区' }).click()
  const saved = dialog.getByText('工作区备份已保存。')
  await saved.or(dialog.getByRole('alert')).first().waitFor()
  assert.ok(await saved.isVisible(), await dialog.innerText())
  await dialog.getByRole('button', { name: '恢复工作区' }).click()
  await dialog.getByRole('alert').waitFor()
  assert.equal(await page.evaluate(() => window.notebook.request('GET', '/api/notebooks').then(items => items.length)), 1)

  await page.evaluate(() => window.notebook.request('POST', '/api/notebooks', {name:'恢复前的改动'}))
  const changedOffice = path.join(dataDir, 'assets', `${officeSource.id}.docx`)
  await writeFile(changedOffice, 'modified after backup')
  await app.evaluate(({dialog}, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, archive)
  const reloaded = page.waitForEvent('load', { timeout: 30_000 })
  await dialog.getByRole('button', { name: '恢复工作区' }).click()
  await reloaded
  page = await app.firstWindow()
  await page.getByRole('heading', { name: notebook.name }).waitFor()
  await page.getByRole('region', { name: '成果库', exact: true }).locator(`button[data-result-id="${episodeId}"]`).waitFor()
  assert.equal(await page.evaluate(() => window.notebook.request('GET', '/api/notebooks').then(items => items.length)), 1)
  assert.deepEqual(await readFile(changedOffice), office)
  assert.deepEqual(await readFile(path.join(dataDir, 'assets', `${pdfSource.id}.pdf`)), pdf)
  assert.deepEqual(await readFile(podcastFile), podcastAudio)
  const preserve = await app.evaluate(() => globalThis.restoreResult.split('\n').at(-1))
  assert.equal(await readFile(path.join(preserve, 'assets', `${officeSource.id}.docx`), 'utf8'), 'modified after backup')
  report.status = 'passed'
  console.log('PASS workspace backup and replacement restore preserve PDF, Office and playable podcast bytes')
} catch (error) {
  report.status = 'failed'
  report.error = error.message
  throw error
} finally {
  await writeFile(path.join(output, 'ui-workspace.json'), JSON.stringify(report, null, 2) + '\n').catch(() => {})
  allowEmbedding.resolve()
  await app?.close().catch(() => {})
  await provider.close()
  await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
