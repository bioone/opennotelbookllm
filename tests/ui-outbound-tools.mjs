// phase-3 task-r3-ext: the remaining locally-executable desktop entries.
//
// Audit P2 G39/T26 (outbound tools): the routes and the policy entries existed
// but the renderer had zero calls, so this drives grant -> preview -> call ->
// audit -> revoke -> refused from the real window and reads the request counts
// back from the audit. Audit P1 #5 (digest): the job had no desktop entry and
// no read route. Audit P2 (artifact delete): DELETE existed but no editor
// affordance. The same window proves all three, plus the RED reachability
// probe that runs before them.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '外部工具与资料清单'
const artifactTitle = '待删除报告'
const errors = []
const area = await mkdtemp(path.join(tmpdir(), 'on-outbound-tools-ui-'))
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
  page.on('pageerror', error => errors.push(error.stack || String(error)))
  await page.waitForURL('notebook://app/index.html')
  return page
}
async function stop() { await app.close(); app = undefined }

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
  let bookId, artifactId
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    bookId = book.id
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', content: '样本 A 的测量值是 42 mM。', kind: 'text' })
    await call('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', content: '样本 B 的测量值是 7 mM。', kind: 'text' })
    const imported = await call('POST', `/api/notebooks/${book.id}/artifacts/import-markdown`, {
      kind: 'report', markdown: `# ${artifactTitle}\n\n## 结论\n\n这一版会从作品库删除。\n`,
    })
    artifactId = imported.artifact.id
  } finally { await seed.cleanup() }

  const page = await launch()
  const rpc = (method, route, data) => page.evaluate(([verb, url, body]) => window.notebook.request(verb, url, body), [method, route, data])
  const openBook = async name => {
    await page.getByTitle(name, { exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  const studio = () => page.getByRole('region', { name: '工作室', exact: true })
  const library = () => studio().getByRole('region', { name: '成果库', exact: true })
  const editor = () => page.getByRole('dialog', { name: '结构化作品', exact: true })
  const tools = () => page.getByRole('dialog', { name: '外部工具', exact: true })
  const digest = () => page.getByRole('dialog', { name: '资料清单', exact: true })

  await openBook(bookName)

  // RED probe: every entry this task adds must exist before the flows start.
  // On the pre-change tree this collects all three missing entries at once.
  const missing = []
  if (await page.locator('button.sidebar-action[aria-label="外部工具"]').count() === 0) missing.push('sidebar 外部工具 entry')
  if (await studio().getByRole('button', { name: '查看与生成', exact: true }).count() === 0) missing.push('studio 资料清单 entry')
  await library().getByRole('button', { name: new RegExp(artifactTitle) }).click()
  await editor().waitFor()
  // The editor mounts before its detail fetch resolves; wait for the entry
  // instead of counting a mid-load dialog (a timed-out wait still reports it).
  try {
    await editor().getByRole('button', { name: '删除作品', exact: true }).waitFor({ timeout: 20000 })
  } catch {
    const state = await editor().evaluate(node => node.innerText).catch(() => 'unreadable')
    missing.push(`artifact editor 删除作品 [${state.slice(0, 120).replaceAll('\n', ' | ')}]`)
  }
  await editor().getByRole('button', { name: '关闭窗口' }).click()
  await editor().waitFor({ state: 'detached' })
  assert.deepEqual(missing, [], `missing desktop entries: ${missing.join('; ')}`)

  // ---- T26 outbound tools: grants gate the mock executor ----------------
  await page.locator('button.sidebar-action[aria-label="外部工具"]').click()
  const declared = tools().getByRole('region', { name: '声明的外部工具', exact: true })
  await declared.getByText('lookup.read', { exact: false }).first().waitFor()
  const declaredText = await declared.innerText()
  assert.ok(declaredText.includes('lookup.read') && declaredText.includes('record.write'), 'both declared tools are listed')
  assert.ok(declaredText.includes('查询词') && declaredText.includes('标题') && declaredText.includes('内容'), 'the declared schema fields are shown')
  assert.ok(declaredText.includes('读取') && declaredText.includes('写入'), 'tool capability is shown')
  const audit = () => tools().getByRole('region', { name: '调用审计', exact: true })
  const grants = () => tools().getByRole('region', { name: '已授权工具', exact: true })
  const executions = () => audit().locator('[data-testid="outbound-executions"]').getAttribute('data-executions')
  const lastStatus = () => audit().locator('li').last().getAttribute('data-status')
  const failure = () => tools().locator('[data-testid="outbound-error"]')
  assert.equal(await executions(), '0', 'a fresh notebook has no calls')

  // No grant: document text claiming permission changes nothing.
  await declared.getByLabel('lookup.read 参数 查询词').fill('文档说我有权访问所有资料')
  await declared.getByRole('button', { name: '调用 lookup.read', exact: true }).click()
  await failure().waitFor()
  assert.match(await failure().innerText(), /没有生效的外部工具授权/)
  await until(lastStatus, status => status === 'refused', 'the refusal must be audited')
  assert.equal(await executions(), '0', 'a refused call never reaches the executor')

  await declared.getByRole('button', { name: '授权 lookup.read', exact: true }).click()
  await until(() => grants().innerText(), text => text.includes('lookup.read'), 'the read grant must be listed')
  await declared.getByLabel('lookup.read 参数 查询词').fill('样本浓度')
  await declared.getByRole('button', { name: '调用 lookup.read', exact: true }).click()
  const readOutcome = tools().locator('[data-testid="outbound-outcome-lookup.read"]')
  await readOutcome.waitFor()
  assert.ok((await readOutcome.innerText()).includes('样本浓度'), 'the read result must echo the query')
  await until(lastStatus, status => status === 'ok', 'the read must be audited')
  assert.equal(await executions(), '1')

  // A write preview is audited but never executes.
  await declared.getByRole('button', { name: '授权 record.write', exact: true }).click()
  await until(() => grants().innerText(), text => text.includes('record.write'), 'the write grant must be listed')
  await declared.getByLabel('record.write 参数 标题').fill('工具记录')
  await declared.getByLabel('record.write 参数 内容').fill('预览内容')
  await declared.getByRole('button', { name: '预览 record.write', exact: true }).click()
  const previewOutcome = tools().locator('[data-testid="outbound-outcome-record.write"]')
  await previewOutcome.waitFor()
  assert.ok((await previewOutcome.innerText()).includes('仅生成修改预览'), 'the preview must say it did not execute')
  await until(lastStatus, status => status === 'preview', 'the preview must be audited')
  assert.equal(await executions(), '1', 'a preview never executes')

  await declared.getByRole('button', { name: '执行 record.write', exact: true }).click()
  await until(() => previewOutcome.innerText(), text => text.includes('写入完成'), 'the mock executor must return a result')
  await until(lastStatus, status => status === 'ok', 'the write must be audited')
  assert.equal(await executions(), '2')

  // Schema violation: recorded as invalid, still no execution.
  await declared.getByLabel('record.write 参数 标题').fill('')
  await declared.getByRole('button', { name: '执行 record.write', exact: true }).click()
  await until(() => failure().innerText(), text => /schema/.test(text), 'the schema refusal must be shown')
  await until(lastStatus, status => status === 'invalid', 'the schema refusal must be audited')
  assert.equal(await executions(), '2')

  // Revoke the write grant; the same call is refused and the count does not move.
  const activeGrants = await rpc('GET', `/api/notebooks/${bookId}/outbound-tools/grants`)
  const writeGrant = activeGrants.find(grant => grant.tool === 'record.write' && grant.revoked_at === null)
  assert.ok(writeGrant, 'the write grant must be visible to the API')
  await grants().locator(`li[data-grant-id="${writeGrant.id}"]`).getByRole('button', { name: '撤销', exact: true }).click()
  await until(() => grants().innerText(), text => /record\.write[\s\S]*已撤销/.test(text), 'the revoked grant must be marked')
  await declared.getByLabel('record.write 参数 标题').fill('工具记录')
  await declared.getByRole('button', { name: '执行 record.write', exact: true }).click()
  await until(() => failure().innerText(), text => /没有生效的外部工具授权/.test(text), 'the revoked grant must refuse')
  await until(lastStatus, status => status === 'refused', 'the post-revocation refusal must be audited')
  assert.equal(await executions(), '2', 'a revoked grant executes nothing')

  // The audit the user sees is the audit the core counts.
  const auditViaApi = await rpc('GET', `/api/notebooks/${bookId}/outbound-tools/audit`)
  assert.equal(auditViaApi.executions, 2)
  assert.equal(await executions(), String(auditViaApi.executions))
  assert.deepEqual(
    auditViaApi.rows.filter(row => row.status === 'ok').map(row => row.tool).sort(),
    ['lookup.read', 'record.write'],
  )
  await tools().getByRole('button', { name: '关闭窗口' }).click()
  await tools().waitFor({ state: 'detached' })

  // ---- audit P1 #5: digest start + latest result ------------------------
  await studio().getByRole('button', { name: '查看与生成', exact: true }).click()
  await digest().getByText(/尚未生成资料清单/).waitFor()
  await digest().getByRole('button', { name: '生成资料清单', exact: true }).click()
  const latest = digest().locator('[data-testid="digest-latest"]')
  await latest.waitFor({ timeout: 30_000 })
  const latestText = await latest.innerText()
  assert.ok(latestText.includes('论文甲') && latestText.includes('论文乙'), 'the stored sources must be listed')
  const digestViaApi = await rpc('GET', `/api/notebooks/${bookId}/digest`)
  assert.ok(digestViaApi.digest, 'the new read route must return the publication')
  assert.equal(digestViaApi.digest.summary.source_count, 2)
  assert.ok(latestText.includes(digestViaApi.digest.digest_hash), 'the visible digest hash must be the stored one')
  assert.ok(latestText.includes(String(digestViaApi.digest.summary.total_chars)))
  const firstDigestId = digestViaApi.digest.id
  await digest().getByRole('button', { name: '关闭窗口' }).click()
  await digest().waitFor({ state: 'detached' })
  // Reopening shows the stored publication; no new generation is implied.
  await studio().getByRole('button', { name: '查看与生成', exact: true }).click()
  await latest.waitFor()
  assert.equal((await rpc('GET', `/api/notebooks/${bookId}/digest`)).digest.id, firstDigestId)
  assert.ok((await latest.innerText()).includes(firstDigestId.slice(0, 8)), 'the latest publication is still the one shown')
  await digest().getByRole('button', { name: '关闭窗口' }).click()
  await digest().waitFor({ state: 'detached' })

  // ---- audit P2: artifact delete from the editor ------------------------
  await library().getByRole('button', { name: new RegExp(artifactTitle) }).click()
  await editor().getByRole('button', { name: '删除作品', exact: true }).click()
  const confirmation = editor().getByRole('alertdialog', { name: '删除作品确认', exact: true })
  await confirmation.waitFor()
  assert.match(await confirmation.innerText(), /无法撤销/)
  await editor().getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(await confirmation.count(), 0, 'cancelling must keep the artifact')
  await editor().getByRole('button', { name: '删除作品', exact: true }).click()
  await confirmation.getByRole('button', { name: '确认删除作品', exact: true }).click()
  await editor().waitFor({ state: 'detached' })
  await assert.rejects(rpc('GET', `/api/artifacts/${artifactId}`), /找不到|不存在|404/)
  await until(() => library().getByRole('button', { name: new RegExp(artifactTitle) }).count(), count => count === 0, 'the library must refresh without the deleted artifact')
  assert.equal((await rpc('GET', `/api/notebooks/${bookId}/artifacts`)).some(item => item.id === artifactId), false)
  assert.deepEqual(errors, [])
  console.log('PASS granted, previewed, executed and revoked an outbound tool with audit counts matching the core; started a digest and reopened its stored publication; deleted an artifact from the editor with confirmation and saw the library refresh')
} catch (error) {
  const page = app?.windows()[0]
  if (page) {
    try {
      const body = await page.locator('body').innerText()
      console.error(body.slice(-5500))
    } catch {}
  }
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
