// T02-C (UI). The egress policy was enforced on four channels from cf99bc4 on,
// but the renderer never read or wrote it: policy.cjs had allowed GET/PATCH
// /api/egress-policy since T02-A and no screen exposed it, so a remote provider
// was refused with no way out. This scenario covers the way out: the panel
// shows the stored value, writes a new one, explains both choices in plain
// words, and a refusal on the chat channel points at the setting that caused
// it instead of stopping at an error code.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'
import { createRequire } from 'node:module'
import { binary, electronEnv, root } from './fixtures.mjs'

const require = createRequire(import.meta.url)
export const egressPolicyBook = 'T02-C 外发策略'
export const egressPolicySource = 'T02-C 资料'
export const egressPolicyProvider = { name: 'T02-C 远程连接', model: 'fixture-t02c-chat' }
export const egressPolicyQuestion = 'T22A-QUESTION 亲和力怎么核对？'
export const egressPolicyAnswer = 'T22A-ANSWER 资料记录亲和力需要 BLI 或 SPR 实验测定，结构预测不能替代结合实验。[1]'
// TEST-NET-1 is never routed. A request that reaches it therefore cannot come
// from a guard that refused first, which is exactly what makes it a safe
// stand-in when this machine has no reachable non-loopback address.
const unreachableRemote = 'http://192.0.2.1:9/v1'
const chunk = (content, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason }] })}\r\n\r\n`

// A counting service stands in for a remote model service: it runs on this
// host, but it is reached through the machine's non-loopback address, so a
// policy that only trusts loopback has to call it remote. Every request that
// the guard lets through is counted here.
export async function remoteChatService() {
  const calls = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const request of req) raw += request
    if (!req.url.endsWith('/chat/completions')) { res.writeHead(404); res.end('{}'); return }
    calls.push({ path: req.url, body: raw })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(chunk(egressPolicyAnswer) + chunk(null, 'stop') + 'data: [DONE]\r\n\r\n')
  })
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  return {
    port: server.address().port,
    calls,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}

function nonLoopbackAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(item => item?.family === 'IPv4' && !item.internal)
    .map(item => item.address)
}

// Only a base URL this host can really reach is worth asserting a success on.
async function reachableBaseUrl(service) {
  for (const address of nonLoopbackAddresses()) {
    const base = `http://${address}:${service.port}/v1`
    try {
      const probe = await fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      if (!probe.ok) continue
      await probe.arrayBuffer()
      service.calls.length = 0
      return base
    } catch { /* try the next address */ }
  }
  return null
}

// The counting service and the base URL this host can really reach it on. A null
// base means no non-loopback address worked, so only the refusal half can be
// asserted here.
export async function egressPolicyFixture() {
  const service = await remoteChatService()
  return { service, base: await reachableBaseUrl(service) }
}

export async function exerciseEgressPolicy(page, service, reachable) {
  const remoteBase = reachable ?? unreachableRemote
  const call = (method, url, body) => page.evaluate(([m, u, b]) => window.notebook.request(m, u, b), [method, url, body])
  const stored = async () => (await call('GET', '/api/egress-policy')).audio_egress_policy
  const openSettings = async () => {
    await page.getByRole('button', { name: '模型与设置', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '模型与设置' })
    const group = dialog.getByRole('radiogroup', { name: '数据外发策略' })
    await group.waitFor({ timeout: 10_000 })
    return { dialog, group }
  }
  const option = (group, name) => group.getByRole('radio', { name }).locator('xpath=..')

  // 1. The panel reports the stored value, and both choices say what they mean.
  assert.equal(await stored(), 'local_only', 'a fresh workspace must start local-only')
  const first = await openSettings()
  assert.equal(await first.group.getByRole('radio', { name: /仅本机/ }).isChecked(), true, 'the default must be shown as local_only')
  assert.equal(await first.group.getByRole('radio', { name: /允许外发/ }).isChecked(), false)
  await first.dialog.getByText(/当前生效：仅本机/).waitFor()
  const localText = await option(first.group, /仅本机/).innerText()
  assert.match(localText, /回环地址/, 'the local-only choice must name the only destinations it keeps')
  assert.match(localText, /localhost/)
  assert.match(localText, /局域网/, 'the local-only choice must say that a LAN address is remote too')
  const remoteText = await option(first.group, /允许外发/).innerText()
  assert.match(remoteText, /资料正文/, 'the remote choice must say what would be sent and to which connection')

  // 2. Changing the choice reaches the core, survives reopening the panel, and the
  //    default comes back afterwards.
  await first.group.getByRole('radio', { name: /允许外发/ }).check()
  await first.dialog.getByRole('button', { name: '保存外发策略', exact: true }).click()
  await first.dialog.getByText('外发策略已保存。', { exact: true }).waitFor()
  assert.equal(await stored(), 'allow_remote', 'saving the choice must PATCH /api/egress-policy')
  await first.dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await first.dialog.waitFor({ state: 'detached' })
  const reopened = await openSettings()
  assert.equal(await reopened.group.getByRole('radio', { name: /允许外发/ }).isChecked(), true, 'reopening must show the stored value, not a hardcoded default')
  await reopened.dialog.getByText(/当前生效：允许外发/).waitFor()
  await reopened.group.getByRole('radio', { name: /仅本机/ }).check()
  await reopened.dialog.getByRole('button', { name: '保存外发策略', exact: true }).click()
  await reopened.dialog.getByText('外发策略已保存。', { exact: true }).waitFor()
  assert.equal(await stored(), 'local_only')
  await reopened.dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await reopened.dialog.waitFor({ state: 'detached' })

  // 3. A remote connection under the default policy is refused with a way out.
  const book = await call('POST', '/api/notebooks', { name: egressPolicyBook })
  await call('POST', '/api/sources', {
    notebook_id: book.id, title: egressPolicySource, kind: 'text',
    content: '资料记录：亲和力需要 BLI 或 SPR 实验测定，结构预测给出的是候选构象，不能替代结合实验。',
  })
  await call('POST', '/api/providers', {
    name: egressPolicyProvider.name, kind: 'openai', base_url: remoteBase,
    chat_model: egressPolicyProvider.model, is_default: false,
  })
  await page.reload()
  await page.getByRole('button', { name: new RegExp(egressPolicyBook) }).first().click()
  await page.getByRole('heading', { name: egressPolicyBook, exact: true }).waitFor()
  const region = page.getByRole('region', { name: '对话', exact: true })
  const box = region.getByRole('textbox', { name: '向资料提问' })
  await page.getByLabel('对话模型').selectOption({ label: `${egressPolicyProvider.name} · ${egressPolicyProvider.model}` })
  await box.fill(egressPolicyQuestion)
  await region.getByRole('button', { name: '发送问题', exact: true }).click()
  const notice = region.locator('.egress-blocked')
  await notice.waitFor({ timeout: 20_000 })
  const refused = await notice.innerText()
  assert.match(refused, /外发策略/, 'the refusal must name the policy that refused it')
  assert.match(refused, /仅本机/)
  assert.match(refused, /对话内容/, 'the refusal must name what was at stake on this channel')
  assert.match(refused, /局域网/, 'the explanation must not leave the reader thinking a LAN address is local')
  assert.equal(service.calls.length, 0, 'a local-only policy must send no request to a remote destination')

  // The way out has to land on the switch that caused the refusal, showing the
  // value that is actually in force.
  await notice.getByRole('button', { name: '去设置外发策略', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '模型与设置' })
  const group = settings.getByRole('radiogroup', { name: '数据外发策略' })
  await group.waitFor()
  assert.equal(await group.getByRole('radio', { name: /仅本机/ }).isChecked(), true, 'the way out must open the control in force')

  // 4. The same question, after the switch the user was just told about, really
  //    leaves the machine and comes back answered.
  if (reachable) {
    await group.getByRole('radio', { name: /允许外发/ }).check()
    await settings.getByRole('button', { name: '保存外发策略', exact: true }).click()
    await settings.getByText('外发策略已保存。', { exact: true }).waitFor()
    await settings.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
    await box.fill(egressPolicyQuestion)
    await region.getByRole('button', { name: '发送问题', exact: true }).click()
    await region.getByText(/T22A-ANSWER/).first().waitFor({ timeout: 20_000 })
    assert.equal(await stored(), 'allow_remote')
    assert.equal(service.calls.length, 1, 'an explicit allow must send exactly one request to the remote destination')

    // Leave the workspace on the default, as another launch would find it.
    const restored = await openSettings()
    await restored.group.getByRole('radio', { name: /仅本机/ }).check()
    await restored.dialog.getByRole('button', { name: '保存外发策略', exact: true }).click()
    await restored.dialog.getByText('外发策略已保存。', { exact: true }).waitFor()
    assert.equal(await stored(), 'local_only')
    await restored.dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await restored.dialog.waitFor({ state: 'detached' })
  } else {
    // A host without a reachable non-loopback address cannot demonstrate the
    // "explicitly allowed, so it really leaves" half. That is a not-run, not a
    // pass: the caller records it as such, and an environment that is supposed to
    // exercise this path (CI) can require the address instead of losing the check.
    if (process.env.ON_REQUIRE_REMOTE_EGRESS === '1') {
      throw new Error(
        'ON_REQUIRE_REMOTE_EGRESS=1 but this host exposed no reachable non-loopback address, so the ' +
          'switch-to-allowed half of the egress check would have been skipped.',
      )
    }
    console.log('NOT RUN the switch-back-to-success half: no reachable non-loopback address on this host')
    await settings.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
  }
  assert.ok(await region.locator('.chat-thread').isVisible(), 'the workspace shell must stay rendered')
  return {
    endToEnd: Boolean(reachable),
    notRun: reachable ? undefined : 'this host exposed no reachable non-loopback address, so the switch-to-allowed half did not run',
  }
}

async function main() {
  const area = await mkdtemp(path.join(tmpdir(), 'on-egress-policy-'))
  const dataDir = path.join(area, 'active')
  const service = await remoteChatService()
  const remoteBase = await reachableBaseUrl(service)
  console.log('REMOTE_BASE', remoteBase ?? unreachableRemote)
  let app, page
  try {
    const args = [path.join(root, 'tests/electron-harness.cjs')]
    if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
    if (process.getuid?.() === 0) args.unshift('--no-sandbox')
    app = await electron.launch({
      executablePath: require('electron'), args,
      env: electronEnv({ ON_DATA_DIR: dataDir, ON_TEST_PROFILE_DIR: path.join(area, 'profile'), ON_CORE_BIN: binary }),
      timeout: 30_000,
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    // T08-A: a renderer crash must fail the step instead of passing silently.
    const errors = []
    page.on('pageerror', error => { errors.push(error.message); console.log('PAGEERROR', error.message) })
    page.on('console', message => { if (message.type() === 'error') console.log('CONSOLE', message.text()) })
    await page.getByRole('button', { name: '创建第一本笔记本' }).waitFor({ timeout: 20_000 })
    const result = await exerciseEgressPolicy(page, service, remoteBase ?? unreachableRemote)
    assert.deepEqual(errors, [], 'the application must render without runtime errors')
    console.log('PASS T02-C egress policy control reads, writes and explains the policy, and a refusal offers the way out', JSON.stringify(result))
  } finally {
    await app?.close().catch(() => {})
    await service.close()
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
