// T22-B desktop evidence: register a connected app from the desktop, use its
// one-time token from an external MCP client, see the audited calls, and watch
// revocation take effect on the next call.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '连接验收'
const otherName = '越界本'
const noteText = '亲和力需要实验测定。'

async function mcpTool({ dataDir, connector, token, name, args }) {
  const child = spawn(binary, ['--mcp', '--data-dir', dataDir, '--connector', connector], {
    env: { ...process.env, ON_CONNECTOR_TOKEN: token },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  let buffer = ''
  const replies = []
  child.stdout.on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim()) replies.push(JSON.parse(line))
    }
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n')
  for (let i = 0; i < 100 && replies.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50))
  child.stdin.end()
  const exited = await Promise.race([once(child, 'exit').then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 3000))])
  if (!exited) child.kill()
  assert.equal(replies.length, 1, 'exactly one MCP reply')
  const reply = replies[0]
  return { refused: Boolean(reply.error), message: reply.error?.message ?? '', text: reply.result?.content?.[0]?.text ?? '' }
}

const area = await mkdtemp(path.join(tmpdir(), 'on-connectors-ui-'))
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
    const other = await call('POST', '/api/notebooks', { name: otherName })
    await call('POST', '/api/notes', { notebook_id: book.id, title: '授权笔记', content: noteText })
    await call('POST', '/api/notes', { notebook_id: other.id, title: '越界笔记', content: '这条不该被读到。' })
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByRole('button', { name: '连接应用', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '连接应用与权限', exact: true })
  await dialog.getByLabel('连接名称').fill('桌面连接')
  await dialog.getByRole('checkbox', { name: bookName }).check()
  await dialog.getByRole('button', { name: '创建连接', exact: true }).click()

  const created = dialog.getByTestId('connector-created')
  await created.waitFor()
  const connectorId = await created.getAttribute('data-connector-id')
  const token = (await dialog.getByTestId('connector-token').innerText()).trim()
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.match(await created.innerText(), /ON_CONNECTOR_TOKEN/)

  // The token works for the granted notebook only.
  const granted = await seedWorkspaceId(page)
  const search = await mcpTool({ dataDir, connector: connectorId, token, name: 'search_notes', args: { notebook_id: granted, query: '亲和力' } })
  assert.equal(search.refused, false, search.message)
  assert.match(search.text, /授权笔记/)
  const outOfScope = await mcpTool({ dataDir, connector: connectorId, token, name: 'search_notes', args: { notebook_id: (await otherWorkspaceId(page)), query: '越界' } })
  assert.equal(outOfScope.refused, true)
  assert.match(outOfScope.message, /授权范围/)

  // The audit shows both calls, what they asked and why one was refused.
  await dialog.getByRole('button', { name: '刷新审计', exact: true }).click()
  const audit = dialog.locator('.connector-audit').first()
  await audit.locator('li').first().waitFor()
  const auditText = await audit.innerText()
  assert.match(auditText, /search_notes/)
  assert.match(auditText, /已放行/)
  assert.match(auditText, /已拒绝/)
  assert.match(auditText, /授权范围/)
  assert.match(auditText, /查询「亲和力」/)
  assert.ok(!auditText.includes(noteText), 'the audit never copies note text')
  assert.ok(!auditText.includes('这条不该被读到'), 'nor the other notebook\'s text')

  // Revocation is immediate for the next call.
  await dialog.getByRole('button', { name: '撤销连接', exact: true }).click()
  await dialog.getByTestId('connector-revoked').waitFor()
  const revoked = await mcpTool({ dataDir, connector: connectorId, token, name: 'list_notebooks', args: {} })
  assert.equal(revoked.refused, true)
  assert.match(revoked.message, /撤销/)

  // The secret is gone once dismissed; the connector keeps its name.
  await dialog.getByRole('button', { name: '我已保存令牌', exact: true }).click()
  assert.equal(await dialog.getByTestId('connector-token').count(), 0)
  assert.match(await dialog.locator('.connector-list').innerText(), /桌面连接/)
} finally {
  if (app) await app.close()
  await rm(area, { recursive: true, force: true })
}

async function seedWorkspaceId(page) {
  return page.evaluate(async () => {
    const books = await window.notebook.request('GET', '/api/notebooks')
    return books.find(book => book.name === '连接验收').id
  })
}
async function otherWorkspaceId(page) {
  return page.evaluate(async () => {
    const books = await window.notebook.request('GET', '/api/notebooks')
    return books.find(book => book.name === '越界本').id
  })
}
console.log('PASS connectors: desktop registration, scoped MCP calls, audit and revocation')
