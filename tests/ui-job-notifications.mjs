import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { checkTaskUsage } from './research/usage-ui.mjs'

const require = createRequire(import.meta.url)
const bookA = '潮位记录预约'
const bookB = '另一项目的收件箱'
const sourceTitle = '北岸潮位记录'
const fact = '北岸标尺在清晨记录了 42 cm。'
const sourceText = '巡测日志。' + fact + '现场人员已复核。'
const heading = '预约报告的测量结论'
const corrected = '后续手工修订'
const errors = []
const releaseMap = Promise.withResolvers()
const provider = await mockProvider({ async reply(body) {
  try {
    const prompt = body.messages.at(-1).content
    assert.ok(prompt.includes(sourceText), 'only the selected notebook can supply this report')
    assert.ok(!prompt.includes('OTHER_NOTEBOOK_PRIVATE'))
    if (body.model === 'invalid-report-fixture') return '## 无效结果\n\n引用了本次没有提供的测站。[999]'
    assert.equal(body.model, 'scheduled-report-fixture')
    if (body.messages[0].content.startsWith('Mind map generation.')) {
      const offered = JSON.parse(prompt).evidence.find(item => item.excerpt.includes(fact))
      assert.ok(offered)
      await releaseMap.promise
      return JSON.stringify({ title: '测站图', summary: '读数记录', citations: [], children: [
        { title: '北岸读数', summary: '清晨测量', citations: [{ ref: offered.ref, quote: fact }], children: [] },
      ] })
    }
    if (body.messages[0].content.startsWith('你是研究报告助手')) {
      return JSON.stringify({ blocks: [{ text: fact, citations: [1] }], gaps: [] })
    }
    const ref = Array.from(prompt.matchAll(/\[(\d+)\][^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/g))
      .find(match => match[2].includes(fact))
    assert.ok(ref)
    return '## ' + heading + '\n\n' + fact + ' [' + ref[1] + ']'
  } catch (error) { errors.push(error.stack || String(error)); throw error }
} })
const area = await mkdtemp(path.join(tmpdir(), 'on-job-notifications-ui-'))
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
async function stop() {
  await app.close()
  app = undefined
}

async function until(read, predicate, description) {
  const deadline = Date.now() + 30_000
  for (;;) {
    const result = await read()
    if (predicate(result)) return result
    assert.ok(Date.now() < deadline, description + ': ' + JSON.stringify(result))
    await delay(100)
  }
}

try {
  const seed = await startCore(dataDir)
  let a, good, bad
  try {
    const call = seed.core.request.bind(seed.core)
    const model = (name, isDefault) => call('POST', '/api/providers', { name, kind: 'openai', base_url: provider.base_url,
      chat_model: name, is_default: isDefault })
    good = await model('scheduled-report-fixture', true)
    bad = await model('invalid-report-fixture', false)
    a = await call('POST', '/api/notebooks', { name: bookA })
    const b = await call('POST', '/api/notebooks', { name: bookB })
    await call('POST', '/api/sources', { notebook_id: a.id, title: sourceTitle, content: sourceText, kind: 'text' })
    await call('POST', '/api/sources', { notebook_id: b.id, title: '无关巡查笔记', content: 'OTHER_NOTEBOOK_PRIVATE', kind: 'text' })
  } finally { await seed.cleanup() }
  let page = await launch()
  const rpc = (method, route, data) => page.evaluate(([verb, url, body]) => window.notebook.request(verb, url, body), [method, route, data])
  const openBook = async name => {
    await page.getByTitle(name, { exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const editor = () => page.getByRole('dialog', { name: '结构化作品', exact: true })
  const inbox = () => page.getByRole('dialog', { name: '任务通知', exact: true })
  const notificationList = () => inbox().getByRole('region', { name: '任务通知列表' })
  const tasks = () => page.getByRole('dialog', { name: '任务中心', exact: true })
  const calls = model => provider.calls.filter(c => c.path.endsWith('/chat/completions') && c.body.model === model.chat_model)
  const job = id => rpc('GET', '/api/jobs/' + id)
  const notifications = () => rpc('GET', '/api/jobs/notifications')
  async function notice(id) {
    const list = (await notifications()).notifications.filter(item => item.job_id === id)
    assert.equal(list.length, 1, 'one durable notification per terminal task')
    return list[0]
  }
  async function openInbox() {
    if (!await inbox().isVisible()) await button(page, '任务通知').click()
    await notificationList().waitFor()
  }
  const row = id => notificationList().locator('li[data-job-id="' + id + '"]')
  async function schedule(kind, connection, seconds) {
    await openBook(bookA)
    await page.getByRole('combobox', { name: '批量设置资料上下文' }).selectOption('full')
    await button(page.getByRole('region', { name: '工作室' }), '生成').click()
    await editor().getByLabel('作品类型').selectOption(kind)
    await editor().getByLabel('生成模型').selectOption(connection.id)
    await button(editor(), '预约生成').click()
    const form = editor().getByRole('group', { name: '预约生成设置' })
    const when = await page.evaluate(after => {
      const date = new Date(Math.floor(Date.now() / 1000 + after) * 1000)
      const pad = value => String(value).padStart(2, '0')
      const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
      return { local, ms: date.getTime() }
    }, seconds)
    await form.getByLabel('本地执行时间').fill(when.local)
    await button(form, '确认预约').click()
    const receipt = editor().getByRole('region', { name: '预约回执' })
    await receipt.waitFor()
    const id = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.exec(await receipt.innerText())?.[0]
    assert.ok(id, 'the schedule receipt must name its durable job')
    const queued = await job(id)
    assert.equal(queued.kind, 'artifact_generate')
    assert.equal(queued.notebook_id, a.id)
    assert.equal(queued.status, 'queued')
    assert.equal(queued.phase, 'scheduled')
    assert.equal(Date.parse(queued.not_before), when.ms, 'local schedule time must reach SQLite as the same instant')
    return { id, due: when.ms, receipt }
  }

  // Test the opt-in preference before creating jobs. No system toast is needed
  // or delivered to prove the integration, its default, and its persistence.
  await openBook(bookA)
  await openInbox()
  const nativeToggle = () => inbox().getByRole('checkbox', { name: '桌面通知', exact: true })
  const readNative = () => page.evaluate(() => window.notebook.getDesktopNotificationPreference())
  assert.equal(await readNative(), false)
  // The checkbox is controlled by the stored preference, which changes after the click.
  await nativeToggle().click()
  await until(readNative, value => value === true, 'desktop notification opt-in was not stored')
  await stop()
  page = await launch()
  await openBook(bookA)
  await openInbox()
  await inbox().getByRole('checkbox', { name: '桌面通知', exact: true, checked: true }).waitFor()
  await nativeToggle().click()
  await until(readNative, value => value === false, 'desktop notifications must be disabled before job completion')
  await button(inbox(), '关闭窗口').click()

  const first = await schedule('report', good, 12)
  assert.ok(!(await notifications()).notifications.some(item => item.job_id === first.id))
  await button(editor(), '关闭窗口').click()
  await openBook(bookB)
  await stop()
  assert.ok(Date.now() < first.due, 'the application must be closed before the deadline')
  await delay(Math.max(0, first.due - Date.now()) + 100)
  assert.equal(calls(good).length, 0, 'no model call while the desktop is closed')

  page = await launch()
  await openBook(bookB)
  const complete = await until(() => job(first.id), v => v.status === 'completed', 'overdue report did not complete')
  assert.equal(calls(good).length, 1)
  const notified = await notice(first.id)
  assert.equal(notified.status, 'completed')
  assert.equal(notified.read_at, null)
  assert.equal(notified.result.artifact_id, complete.result.artifact_id)
  assert.equal(notified.result.revision_id, complete.result.revision_id)
  const artifactPath = '/api/artifacts/' + complete.result.artifact_id
  const original = await rpc('GET', artifactPath)
  assert.equal(original.revision.id, complete.result.revision_id)
  const section = original.sections.find(item => item.heading === heading)
  assert.ok(section)
  assert.deepEqual(section.evidence.map(item => item.source_title), [sourceTitle])
  // Simulate a later writer through a regular editor endpoint. Resolving the
  // notification to the current artifact would now show the wrong revision.
  const changed = await rpc('PATCH', artifactPath + '/sections/' + section.id, {
    base_revision_id: original.revision.id, heading: corrected, body: '后续编辑已替换第一版测量结论。',
  })
  assert.equal(changed.revision.revision_number, 2)
  await stop()
  page = await launch()
  await openBook(bookB)
  assert.equal((await notice(first.id)).read_at, null)
  await openInbox()
  const success = row(first.id)
  await success.getByText('已完成', { exact: true }).waitFor()
  assert.equal(await success.getAttribute('data-unread'), 'true')
  assert.equal((await notice(first.id)).read_at, null, 'reading the list must not consume the notification')
  await button(success, '查看作品').click()
  await editor().getByRole('heading', { name: heading, exact: true }).waitFor()
  await page.getByRole('heading', { name: bookA, exact: true, includeHidden: true }).waitFor({ state: 'attached' })
  await editor().getByText(/第 1 版.*历史版本（只读）/).waitFor()
  assert.equal(await editor().getByRole('heading', { name: corrected, exact: true }).count(), 0)
  assert.equal(await editor().locator('.artifact-evidence blockquote').innerText(), sourceText)
  await until(() => notice(first.id), n => n.read_at != null, 'revision view did not acknowledge the notification')
  await button(editor(), '关闭').click()
  await notificationList().waitFor()
  await notificationList().locator('li[data-job-id="' + first.id + '"][data-unread="false"]').waitFor()
  await button(inbox(), '关闭窗口').click()
  assert.equal(calls(good).length, 1, 'a later restart must not repeat the completed generation')

  const cancelled = await schedule('faq', good, 120)
  await button(cancelled.receipt, '在任务中心查看').click()
  await tasks().locator('[aria-label="任务详情"][data-job-id="' + cancelled.id + '"]').waitFor()
  await button(tasks(), '取消任务').click()
  await until(() => job(cancelled.id), n => n.status === 'cancelled', 'scheduled cancellation did not settle')
  await button(tasks(), '关闭任务中心').click()
  const failed = await schedule('study_guide', bad, 4)
  await button(editor(), '关闭窗口').click()
  await openBook(bookB)
  const invalid = await until(() => job(failed.id), n => n.status === 'failed', 'invalid citation did not fail')
  assert.ok(invalid.error)
  await openInbox()
  const rejected = row(failed.id), stopped = row(cancelled.id)
  await rejected.getByText('失败', { exact: true }).waitFor()
  await stopped.getByText('已取消', { exact: true }).waitFor()
  assert.equal((await notice(cancelled.id)).status, 'cancelled')
  assert.equal((await notice(failed.id)).status, 'failed')
  assert.equal((await notice(cancelled.id)).result, null)
  assert.equal((await notice(failed.id)).result, null)
  await button(rejected, '查看任务').click()
  await tasks().locator('[aria-label="任务详情"][data-job-id="' + failed.id + '"]').waitFor()
  await tasks().getByText(invalid.error, { exact: true }).first().waitFor()
  await button(tasks(), '关闭任务中心').click()
  await notificationList().waitFor()
  assert.equal((await notice(failed.id)).read_at, null)
  await button(rejected, '标为已读').click()
  await until(() => notice(failed.id), n => n.read_at != null, 'explicit acknowledgement did not persist')
  assert.equal(calls(good).length, 1)
  assert.equal(calls(bad).length, 1)
  const finalWorkspace = await rpc('GET', '/api/notebooks/' + a.id + '/workspace')
  assert.deepEqual(finalWorkspace.artifacts.map(item => item.id), [complete.result.artifact_id])
  await button(inbox(), '关闭窗口').click()
  await checkTaskUsage({ page, rpc, book: a.id, providerId: good.id })

  // Keep a real request pending as the user closes the editor. The task and
  // usage receipts must survive navigation and a later application restart.
  await openBook(bookA)
  const before = await rpc('GET', `/api/notebooks/${a.id}/usage`)
  const studio = () => page.getByRole('region', { name: '工作室', exact: true })
  const map = () => page.getByRole('dialog', { name: '思维导图', exact: true })
  const readMapJob = async () => (await rpc('GET', '/api/jobs/center')).jobs
    .find(item => item.kind === 'mind_map' && item.notebook_id === a.id)
  await button(studio(), '新建思维导图').click()
  await map().getByLabel('导图标题').fill('测站回执核对')
  await map().getByRole('checkbox', { name: sourceTitle, exact: true }).check()
  await button(map(), '生成思维导图').click()
  await button(map(), '取消任务').waitFor()
  const pending = await until(readMapJob, item => item?.status === 'running', 'map did not run in the background')
  await button(map(), '关闭窗口').click()
  await openBook(bookB)
  releaseMap.resolve()
  const completedMap = await until(() => job(pending.id), item => item.status === 'completed', 'map failed after closing')
  const ref = completedMap.result.result_ref
  assert.equal(ref.kind, 'mind_map')
  assert.equal(ref.revision_id, '1')
  const mapPath = `/api/notebooks/${a.id}/mind-maps/${ref.id}`
  const originalMap = await rpc('GET', mapPath)
  const totals = await rpc('GET', `/api/notebooks/${a.id}/usage`)
  assert.equal(totals.request_count, before.request_count + 1)
  await stop()
  page = await launch()
  await openBook(bookB)
  async function inspectMapJob() {
    await page.locator('button.sidebar-action[aria-label="任务中心"]').click()
    await tasks().locator(`li[data-job-id="${pending.id}"] button`).click()
    const usage = tasks().getByRole('region', { name: '任务用量' })
    await usage.getByText('本次请求 1 · 模型 1', { exact: true }).waitFor()
    await usage.getByText('输入 100 · 输出 30 token', { exact: true }).first().waitFor()
    await usage.getByText(`本笔记本累计请求 ${totals.request_count} / 不限`, { exact: true }).waitFor()
    await button(tasks(), '打开思维导图').click()
  }
  await inspectMapJob()
  await button(map(), '选择节点 北岸读数').waitFor()
  await page.getByRole('heading', { name: bookA, exact: true, includeHidden: true }).waitFor({ state: 'attached' })
  await button(map(), '关闭窗口').click()
  await rpc('PATCH', `${mapPath}/nodes/${originalMap.root.children[0].id}`, { base_revision: 1, title: '修订后的读数' })
  await inspectMapJob()
  await tasks().getByText(/当前版本与任务保存的版本不同/).waitFor()
  assert.equal(await map().count(), 0, 'opening a changed result must require an explicit choice')
  await button(tasks(), '打开当前版本').click()
  await button(map(), '选择节点 修订后的读数').waitFor()
  assert.equal(provider.calls.filter(call => call.body.messages?.[0].content.startsWith('Mind map generation.')).length, 1)
  assert.deepEqual(errors, [])
  console.log('PASS scheduled a future report, closed before due and ran once after restart, kept its unread receipt across restart, opened the exact cited historical revision from another notebook, and inspected failed and cancelled notifications')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(-5500))
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  releaseMap.resolve()
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
