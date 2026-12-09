import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const title = query => `候选 ${query}`

async function mediaWikiFixture() {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const query = url.searchParams.get('gsrsearch')
    if (url.pathname !== '/w/api.php' || !query) {
      response.writeHead(400).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ query: { pages: [{
      pageid: 1, index: 1, title: title(query),
      extract: `本机检索夹具返回的正文 ${query}`,
      fullurl: `https://example.org/research-scope/${encodeURIComponent(query)}`,
    }] } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => {
      server.closeAllConnections()
      server.close(resolve)
    }),
  }
}

// Let the real Rust request complete, then hold its response before the
// renderer receives it. This makes the notebook switch deterministic.
async function withHeldResponse(app, prefix, suffix, exercise) {
  await app.evaluate((_, { modulePath, prefix, suffix }) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(modulePath)('./core-process.cjs')
    const request = CoreProcess.prototype.request
    const arrived = Promise.withResolvers()
    const release = Promise.withResolvers()
    let held = false
    CoreProcess.prototype.request = async function (method, url, ...args) {
      const result = await request.call(this, method, url, ...args)
      if (!held && method === 'POST' && url.startsWith(prefix) && url.endsWith(suffix)) {
        held = true
        arrived.resolve(result)
        await release.promise
      }
      return result
    }
    globalThis.researchScopeGate = {
      arrived: arrived.promise,
      release: release.resolve,
      restore: () => { CoreProcess.prototype.request = request },
    }
  }, { modulePath: path.join(root, 'apps/desktop/electron/core-process.cjs'), prefix, suffix })
  try {
    await exercise({
      arrived: () => Promise.race([
        app.evaluate(() => globalThis.researchScopeGate.arrived),
        delay(10_000, undefined, { ref: false }).then(() => assert.fail('研究请求未到达响应闸门')),
      ]),
      release: () => app.evaluate(() => { globalThis.researchScopeGate.release() }),
    })
  } finally {
    await app.evaluate(() => {
      globalThis.researchScopeGate.release()
      globalThis.researchScopeGate.restore()
      delete globalThis.researchScopeGate
    })
  }
}

export async function exerciseResearchScope(page, app) {
  const { endpoint, close } = await mediaWikiFixture()
  const call = (method, url, value) => page.evaluate(
    ([method, url, value]) => window.notebook.request(method, url, value), [method, url, value],
  )
  try {
    const a = await call('POST', '/api/notebooks', { name: '研究目标 A' })
    const b = await call('POST', '/api/notebooks', { name: '研究目标 B' })
    await page.reload()
    await page.getByRole('button', { name: '全库搜索', exact: true }).click()
    await page.getByRole('button', { name: '外部检索', exact: true }).click()
    const inbox = page.locator('.research-inbox')
    const picker = inbox.getByLabel('放入笔记本')
    const question = inbox.getByRole('textbox', { name: '研究问题' })
    const searchSource = inbox.getByRole('textbox', { name: '检索源' })
    const search = inbox.getByRole('button', { name: '联网检索' })
    const decide = inbox.getByRole('button', { name: '导入勾选的一条，拒绝其余' })
    const candidate = query => inbox.getByText(title(query), { exact: true })
    const read = inbox.getByRole('button', { name: '标为已读' })
    const readState = inbox.getByText(/^已读 ·/)
    const submit = async query => {
      await question.fill(query)
      await search.click({ timeout: 5000 })
    }
    const show = async (notebook, query) => {
      await picker.selectOption(notebook.id)
      await submit(query)
      await candidate(query).waitFor()
    }
    const keepsNewerResult = async (oldQuery, newQuery, release, notebook = b) => {
      await release()
      await call('GET', '/api/notebooks')
      await assert.rejects(candidate(oldQuery).waitFor({ timeout: 700 }), { name: 'TimeoutError' })
      assert.equal(await candidate(newQuery).isVisible(), true, '新笔记本的结果应留在界面')
      assert.equal(await picker.inputValue(), notebook.id)
    }

    await searchSource.fill(endpoint)
    await show(a, '已读的 A 候选')
    await read.click()
    await readState.waitFor()
    await picker.selectOption(b.id)
    assert.equal(await candidate('已读的 A 候选').isVisible(), false, '切到 B 后仍显示 A 的候选')
    assert.equal(await decide.count(), 0, '切到 B 后不能用 A 的审阅结果导入')
    assert.equal(await question.inputValue(), '已读的 A 候选')
    assert.equal(await searchSource.inputValue(), endpoint)

    await withHeldResponse(app, `/api/notebooks/${a.id}/`, '/research-runs', async ({ arrived, release }) => {
      await picker.selectOption(a.id)
      await submit('迟到的 A 检索')
      assert.equal((await arrived()).notebook_id, a.id)
      await show(b, 'B 检索结果')
      // Returning to the same notebook still needs to invalidate the old request.
      await show(a, 'A 最新检索结果')
      await keepsNewerResult('迟到的 A 检索', 'A 最新检索结果', release, a)
    })

    for (const operation of [
      { route: '/read', query: '迟到的 A 已读回执', newer: 'B 审阅候选' },
      { route: '/decide', query: '迟到的 A 导入回执', newer: 'B 导入候选' },
    ]) {
      const confirmsImport = operation.route === '/decide'
      await show(a, operation.query)
      if (confirmsImport) {
        await read.click()
        await readState.waitFor()
      }
      await withHeldResponse(app, '/api/research-runs/', operation.route, async ({ arrived, release }) => {
        await (confirmsImport ? decide : read).click()
        const receipt = await arrived()
        assert.equal(receipt.notebook_id, a.id)
        assert.equal(receipt.counts.imported, confirmsImport ? 1 : 0)
        await show(b, operation.newer)
        await keepsNewerResult(operation.query, operation.newer, release)
      })
    }
    await read.click()
    await readState.waitFor()
    await decide.click()
    await inbox.getByText(/已导入 1 条 · 已审阅/).waitFor()
    const workspaceTitles = async book => (await call('GET', `/api/notebooks/${book.id}/workspace`))
      .sources.map(source => source.title)
    assert.deepEqual(await workspaceTitles(a), [title('迟到的 A 导入回执')])
    assert.deepEqual(await workspaceTitles(b), [title('B 导入候选')])
  } finally {
    await close()
  }
}

async function main() {
  const area = await mkdtemp(path.join(tmpdir(), 'on-research-scope-'))
  let app
  try {
    const args = [path.join(root, 'tests/electron-harness.cjs')]
    if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
    if (process.getuid?.() === 0) args.unshift('--no-sandbox')
    const env = electronEnv({
      ON_DATA_DIR: path.join(area, 'data'),
      ON_TEST_PROFILE_DIR: path.join(area, 'profile'),
      ON_CORE_BIN: binary,
    })
    delete env.ON_DEV_URL
    app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
    const page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    await page.getByRole('button', { name: '创建第一本笔记本' }).waitFor()
    await exerciseResearchScope(page, app)
    console.log('PASS external research stays scoped when switching notebooks and receiving late responses')
  } finally {
    await app?.close()
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
