import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

const preview = 'P11 暂存潮汐🌊'
const title = 'P11 潮位仪原文'
const bookName = 'P11 流式验收'
const question = 'P11_ASK_CANCEL'
const text = async (page, method, url, body) => page.evaluate(([m, u, b]) => window.notebook.request(m, u, b), [method, url, body])
const chunk = (content, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] })}\r\n\r\n`

export function uiLiveFixture() {
  const gates = new Map()
  return {
    plan(key) {
      const entry = { release: Promise.withResolvers(), closed: Promise.withResolvers(), calls: 0 }
      gates.set(key, entry)
      return entry
    },
    async respond(body, res) {
      const input = body.messages?.at(-1)?.content ?? ''
      const entry = [...gates.entries()].find(([key]) => input.includes(key))?.[1]
      if (!entry) return false
      entry.calls++
      if (!body.stream) { res.statusCode = 422; res.end('{}'); return true }
      res.once('close', entry.closed.resolve)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const first = Buffer.from(chunk(input.includes(question) ? '{"reasoning":"尚未验证的草稿' : preview))
      const split = first.indexOf(Buffer.from('🌊')) + 2
      res.write(first.subarray(0, split))
      await delay(25)
      if (!res.destroyed) res.write(first.subarray(split))
      await Promise.race([entry.release.promise, entry.closed.promise])
      if (!res.destroyed) res.end(chunk('，只在中午记录。[1]') + chunk(null, 'stop') + 'data: [DONE]\r\n\r\n')
      return true
    },
  }
}

async function loseCommitAcknowledgment(app, electronEntry) {
  // Drop only the acknowledgment after the real Rust transaction. Keep the
  // original fixture connection, authenticated fetch, and the actual IPC.
  await app.evaluate((_electron, entry) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
    const original = CoreProcess.prototype.fetchResponse
    CoreProcess.prototype.fetchResponse = async function (method, path, body, signal) {
      const response = await original.call(this, method, path, body, signal)
      if (method !== 'POST' || path !== '/api/chat/stream' || JSON.parse(body).message !== 'P11_ACK_LOST') return response
      let buffer = ''
      const withoutAck = new TransformStream({
        transform(chunk, controller) {
          buffer += chunk
          let end
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            if (!frame.includes('"type":"complete"')) controller.enqueue(`${frame}\n\n`)
          }
        },
      })
      return new Response(response.body.pipeThrough(new TextDecoderStream()).pipeThrough(withoutAck).pipeThrough(new TextEncoderStream()), {
        status: response.status, headers: response.headers,
      })
    }
    globalThis.restoreLiveFixtureForTest = () => { CoreProcess.prototype.fetchResponse = original }
  }, electronEntry)
  return () => app.evaluate(() => { globalThis.restoreLiveFixtureForTest(); delete globalThis.restoreLiveFixtureForTest })
}

export async function exerciseLiveChat(page, withCompactSidebar, fixture, app, electronEntry) {
  const book = await text(page, 'POST', '/api/notebooks', { name: bookName })
  const source = await text(page, 'POST', '/api/sources', { notebook_id: book.id, title, kind: 'text', content: '潮位仪只在中午记录。' })
  const notebookSession = await text(page, 'POST', '/api/sessions', { notebook_id: book.id, title: '流式验收会话' })
  const sourceBase = `/api/notebooks/${book.id}/sources/${source.id}/chat/sessions`
  const sourceSession = await text(page, 'POST', sourceBase, {})
  const sessionPath = `/api/sessions/${notebookSession.id}`
  const sourcePath = `${sourceBase}/${sourceSession.id}`
  const openBook = async () => {
    await page.getByRole('button', { name: new RegExp(bookName) }).first().click()
    await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  }
  await page.reload()
  await openBook()
  const region = page.getByRole('region', { name: '对话', exact: true })
  const box = region.getByRole('textbox', { name: '向资料提问' })
  const submit = async key => {
    await box.fill(key)
    await region.getByRole('button', { name: '发送问题', exact: true }).click()
    await region.getByText(preview, { exact: true }).waitFor({ timeout: 4000 })
  }
  const first = fixture.plan('P11_NOTEBOOK_STOP')
  try {
    await submit('P11_NOTEBOOK_STOP')
    assert.deepEqual((await text(page, 'GET', sessionPath)).messages, [])
    assert.equal(await region.getByRole('button', { name: '保存为笔记', exact: true }).count(), 0)
    assert.equal(await region.getByRole('button', { name: '发送问题', exact: true }).isDisabled(), true)
    await region.getByRole('button', { name: '停止回答', exact: true }).click()
    await region.getByText(/已停止接收/).waitFor()
    await region.getByText(preview, { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await box.inputValue(), 'P11_NOTEBOOK_STOP')
    assert.deepEqual((await text(page, 'GET', sessionPath)).messages, [])
    await Promise.race([first.closed.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('chat provider remained connected'))])
    assert.equal(first.calls, 1)
  } finally { first.release.resolve() }
  const complete = fixture.plan('P11_NOTEBOOK_COMPLETE')
  try {
    await submit('P11_NOTEBOOK_COMPLETE')
    complete.release.resolve()
    await region.getByRole('button', { name: '保存为笔记', exact: true }).waitFor()
    const { messages } = await text(page, 'GET', sessionPath)
    assert.equal(messages.length, 2)
    assert.equal(messages[1].content, `${preview}，只在中午记录。[1]`)
  } finally { complete.release.resolve() }
  const missingAck = fixture.plan('P11_ACK_LOST')
  const restore = await loseCommitAcknowledgment(app, electronEntry)
  try {
    await submit('P11_ACK_LOST')
    missingAck.release.resolve()
    await region.getByText('已从会话记录恢复已保存的回答。', { exact: true }).waitFor()
    assert.equal(await box.inputValue(), '')
    const { messages } = await text(page, 'GET', sessionPath)
    assert.equal(messages.length, 4)
    assert.equal(messages[2].content, 'P11_ACK_LOST')
    assert.equal(missingAck.calls, 1)
  } finally { missingAck.release.resolve(); await restore() }
  const sourceGate = fixture.plan('P11_SOURCE_RELOAD')
  try {
    await page.getByRole('button', { name: new RegExp(`^${title}`) }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '资料对话', exact: true }).click()
    await dialog.getByRole('textbox', { name: '向这份资料提问' }).fill('P11_SOURCE_RELOAD')
    await dialog.getByRole('button', { name: '发送资料问题', exact: true }).click()
    await dialog.getByText(preview, { exact: true }).waitFor()
    assert.deepEqual((await text(page, 'GET', sourcePath)).turns, [])
    await page.reload()
    await Promise.race([sourceGate.closed.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('reload did not close the source stream'))])
    assert.deepEqual((await text(page, 'GET', sourcePath)).turns, [])
    assert.equal(sourceGate.calls, 1)
  } finally { sourceGate.release.resolve() }
  const ask = fixture.plan(question)
  try {
    await withCompactSidebar(async () => {
      await page.getByRole('button', { name: '全库搜索', exact: true }).click()
      await page.getByRole('button', { name: '全库 Ask', exact: true }).click()
      const askRegion = page.getByRole('region', { name: '全库 Ask', exact: true })
      await askRegion.getByRole('textbox', { name: '研究问题' }).fill(question)
      await askRegion.getByRole('button', { name: '开始研究', exact: true }).click()
      await askRegion.getByText('正在规划研究', { exact: true }).waitFor()
      await askRegion.getByRole('button', { name: '停止研究', exact: true }).click()
      await askRegion.getByText('研究已取消，未保存结果。', { exact: true }).waitFor()
      assert.equal(await askRegion.getByText('尚未验证的草稿', { exact: false }).count(), 0)
      assert.equal(await askRegion.getByRole('button', { name: '保存结果' }).count(), 0)
      assert.equal((await text(page, 'GET', '/api/search/ask')).status, 'cancelled')
    })
  } finally { ask.release.resolve() }
}
