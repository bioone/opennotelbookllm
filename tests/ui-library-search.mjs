import assert from 'node:assert/strict'

export async function exerciseLibrarySearch(page, withCompactSidebar, setInsightBody) {
  const marker = 'P08_CATALOG_SENTINEL'
  const seeded = await page.evaluate(async marker => {
    const request = (method, path, body) => window.notebook.request(method, path, body)
    const a = await request('POST', '/api/notebooks', { name: '检索范围甲' })
    const b = await request('POST', '/api/notebooks', { name: '检索范围乙' })
    const shared = await request('POST', '/api/sources', { notebook_id: a.id, kind: 'pdf', title: '检索共享原文', pages: [
      { page: 1, text: 'First page has no marker.' }, { page: 2, text: `${marker} second page` },
    ] })
    await request('POST', `/api/notebooks/${b.id}/sources/${shared.id}`, {})
    const orphan = await request('POST', '/api/sources', { notebook_id: b.id, kind: 'text', title: '检索未关联原文', content: `${marker} orphaned field log` })
    const target = await request('POST', '/api/notes', { notebook_id: b.id, title: '检索跨本原笔记', content: `${marker} notes belong to notebook B.` })
    for (let i = 0; i < 10; i++) await request('POST', '/api/notes', { notebook_id: a.id, title: `分页笔记 ${i}`, content: marker })
    const template = await request('POST', '/api/transformations', { name: '检索洞见模板', prompt: 'Summarize the field log.' })
    return { b, orphan, template, target }
  }, marker)
  setInsightBody(`## 未关联资料的完整洞见\n${marker}\n\n${'background '.repeat(180)}\n\n完整洞见尾段。`)
  try {
    await page.evaluate(async ({ b, orphan, template }) => {
      const request = (method, path, body) => window.notebook.request(method, path, body)
      let job = await request('POST', `/api/notebooks/${b.id}/sources/${orphan.id}/insights`, { transformation_id: template.id })
      for (let tries = 0; tries < 100 && ['queued', 'running'].includes(job.status); tries++) {
        await new Promise(resolve => setTimeout(resolve, 40))
        job = await request('GET', `/api/jobs/${job.id}`)
      }
      if (job.status !== 'completed') throw new Error(job.error || job.status)
      await request('DELETE', `/api/notebooks/${b.id}/sources/${orphan.id}`)
    }, seeded)
  } finally { setInsightBody(undefined) }
  await page.reload()
  await page.locator('.notebook-nav button[title="检索范围甲"]').click()
  await page.getByRole('heading', { name: '检索范围甲', exact: true }).waitFor()
  await withCompactSidebar(async () => {
    await page.getByRole('button', { name: '全库搜索', exact: true }).click({ timeout: 5000 })
    const section = page.getByRole('region', { name: '全库搜索', exact: true })
    const query = section.getByRole('textbox', { name: '搜索关键词', exact: true })
    const summary = total => section.getByText(`找到 ${total} 条结果`, { exact: true }).waitFor()
    const next = section.getByRole('button', { name: '下一页', exact: true })
    const previous = section.getByRole('button', { name: '上一页', exact: true })
    const dialog = page.getByRole('dialog')
    const close = () => dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    const only = async (...kinds) => {
      for (const name of ['资料', '洞见', '笔记']) await section.getByRole('checkbox', { name, exact: true }).setChecked(kinds.includes(name))
      await section.getByRole('button', { name: '搜索', exact: true }).click()
    }
    await query.fill(marker)
    await query.press('Enter')
    await summary(14)
    assert.equal(await section.locator('.search-result').count(), 10)
    await next.click()
    await section.getByText('第 2 / 2 页', { exact: true }).waitFor()
    assert.equal(await section.locator('.search-result').count(), 4)
    assert.equal(await next.isDisabled(), true)
    await previous.click()
    await section.getByText('第 1 / 2 页', { exact: true }).waitFor()
    assert.equal(await previous.isDisabled(), true)
    await section.getByText('按笔记本筛选', { exact: true }).click()
    await section.getByRole('checkbox', { name: '检索范围甲', exact: true }).check()
    await section.getByRole('checkbox', { name: '检索范围乙', exact: true }).check()
    await only('资料')
    await summary(1)
    await section.getByRole('button', { name: '检索共享原文', exact: true }).click()
    await dialog.getByRole('heading', { name: '检索共享原文', exact: true }).waitFor()
    assert.match(await dialog.locator('.highlighted').innerText(), /第 2 页/)
    await close()
    await section.getByRole('checkbox', { name: '检索范围甲', exact: true }).uncheck()
    await only('笔记')
    await summary(1)
    await section.getByRole('button', { name: '检索跨本原笔记', exact: true }).click()
    await dialog.getByRole('heading', { name: '编辑笔记', exact: true }).waitFor()
    const body = dialog.getByRole('textbox', { name: '笔记正文', exact: true })
    assert.match(await body.inputValue(), /notes belong to notebook B/)
    await body.fill(`${marker} 已复核`)
    await dialog.getByRole('button', { name: '保存笔记', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const note = await page.evaluate(id => window.notebook.request('GET', `/api/notes/${id}`), seeded.target.id)
    assert.deepEqual([note.notebook_id, note.content], [seeded.b.id, `${marker} 已复核`])
    await only('洞见')
    await summary(0)
    await section.getByRole('checkbox', { name: '检索范围乙', exact: true }).uncheck()
    await only('洞见')
    await summary(1)
    await section.locator('.search-result').click()
    await dialog.getByRole('heading', { name: '未关联资料的完整洞见', exact: true }).waitFor()
    await dialog.getByText('完整洞见尾段。', { exact: true }).waitFor()
    await close()
    await only()
    await summary(0)
    await section.getByRole('checkbox', { name: '检索范围甲', exact: true }).check()
    await section.getByRole('combobox', { name: '检索方式', exact: true }).selectOption('vector')
    await only('资料')
    await section.getByText(/尚未建立语义索引，本次使用文本检索/).waitFor()
    await summary(1)
    assert(await section.evaluate(element => element.scrollWidth <= element.clientWidth))
  })
}

export async function exerciseCancelledNoteRead(app, page, entry) {
  const id = await page.evaluate(async () => {
    const book = await window.notebook.request('POST', '/api/notebooks', { name: '延迟笔记读取测试' })
    const note = await window.notebook.request('POST', '/api/notes', { notebook_id: book.id, title: '慢速原笔记', content: 'P08_DELAYED_NOTE_READ' })
    return note.id
  })
  await app.evaluate((_electron, { entry, id }) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
    const request = CoreProcess.prototype.request
    const arrived = Promise.withResolvers(), released = Promise.withResolvers(), finished = Promise.withResolvers()
    CoreProcess.prototype.request = async function (method, url, ...args) {
      if (method !== 'GET' || url !== `/api/notes/${id}`) return request.call(this, method, url, ...args)
      arrived.resolve()
      await released.promise
      try { return await request.call(this, method, url, ...args) } finally { finished.resolve() }
    }
    globalThis.p08NoteRead = { arrived, released, finished, restore: () => { CoreProcess.prototype.request = request } }
  }, { entry, id })
  try {
    await page.reload()
    await page.getByRole('button', { name: '全库搜索', exact: true }).click()
    await page.getByRole('textbox', { name: '搜索关键词', exact: true }).fill('P08_DELAYED_NOTE_READ')
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await page.getByRole('button', { name: '慢速原笔记', exact: true }).click()
    await app.evaluate(() => globalThis.p08NoteRead.arrived.promise)
    const loading = page.getByRole('dialog', { name: '正在打开笔记', exact: true })
    if (await loading.isVisible()) await loading.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await page.getByRole('button', { name: '新建笔记本', exact: true }).click()
    const draft = page.getByRole('dialog', { name: '新的研究，从这里开始', exact: true })
    await draft.getByPlaceholder('例如：抗体设计文献研究').fill('不会被迟到的笔记覆盖')
    await app.evaluate(async () => { globalThis.p08NoteRead.released.resolve(); await globalThis.p08NoteRead.finished.promise })
    await assert.rejects(page.getByRole('dialog', { name: '编辑笔记', exact: true }).waitFor({ timeout: 1000 }), { name: 'TimeoutError' })
    assert.equal(await draft.getByPlaceholder('例如：抗体设计文献研究').inputValue(), '不会被迟到的笔记覆盖')
    await draft.getByRole('button', { name: '关闭窗口', exact: true }).click()
  } finally {
    await app.evaluate(() => { globalThis.p08NoteRead.released.resolve(); globalThis.p08NoteRead.restore(); delete globalThis.p08NoteRead })
  }
}

export async function exerciseRankingChange(page, setEmbeddingFailure) {
  const marker = 'P08_PAGING_RANK_CHANGE'
  await page.evaluate(async marker => {
    const request = (method, path, body) => window.notebook.request(method, path, body)
    const book = await request('POST', '/api/notebooks', { name: '排序变化测试' })
    for (let i = 0; i < 12; i++) {
      const source = await request('POST', '/api/sources', { notebook_id: book.id, title: `排序样本 ${i}`, kind: 'text', content: `${marker} record ${i}` })
      let job = await request('POST', `/api/sources/${source.id}/embed`, { notebook_id: book.id })
      for (let tries = 0; tries < 100 && ['queued', 'running'].includes(job.status); tries++) {
        await new Promise(resolve => setTimeout(resolve, 25))
        job = await request('GET', `/api/jobs/${job.id}`)
      }
      if (job.status !== 'completed') throw new Error(job.error || job.status)
    }
    await request('POST', '/api/sources', {
      notebook_id: book.id, title: '仅关键词命中的资料', kind: 'text', content: `${marker} exact-match-only`,
    })
  }, marker)
  await page.reload()
  await page.getByRole('button', { name: '全库搜索', exact: true }).click()
  const section = page.getByRole('region', { name: '全库搜索', exact: true })
  await section.getByText('按笔记本筛选', { exact: true }).click()
  await section.getByRole('checkbox', { name: '排序变化测试', exact: true }).check()
  await section.getByRole('textbox', { name: '搜索关键词', exact: true }).fill(marker)
  const modePicker = section.getByRole('combobox', { name: '检索方式', exact: true })
  const lexicalOnly = section.getByRole('button', { name: '仅关键词命中的资料', exact: true })
  const next = section.getByRole('button', { name: '下一页', exact: true })
  const restart = section.getByText('检索排序已改变，请从第一页重新开始。', { exact: true })
  const first = section.getByRole('button', { name: '返回第一页', exact: true })
  for (const [mode, label, count] of [['vector', '向量检索', 12], ['hybrid', '混合检索', 13]]) {
    await modePicker.selectOption(mode, { timeout: 5000 })
    setEmbeddingFailure(true)
    try {
      await section.getByRole('button', { name: '搜索', exact: true }).click()
      await section.getByText(/向量模型暂时无法连接/).waitFor()
      await section.getByText('第 1 / 2 页', { exact: true }).waitFor()
    } finally { setEmbeddingFailure(false) }
    await next.click()
    await restart.waitFor({ timeout: 5000 })
    assert.equal(await section.locator('.search-result').count(), 0)
    await first.click()
    await section.getByText(`${label} · 按相关性`, { exact: true }).waitFor()
    await section.getByText(`找到 ${count} 条结果`, { exact: true }).waitFor()
    await section.getByText('第 1 / 2 页', { exact: true }).waitFor()
    const onFirst = await lexicalOnly.count()
    await next.click()
    await section.getByText('第 2 / 2 页', { exact: true }).waitFor()
    assert.equal(await section.locator('.search-result').count(), count - 10)
    assert.equal(onFirst + await lexicalOnly.count(), mode === 'hybrid' ? 1 : 0)
  }
  // A content change can alter the ranking even while the same provider and
  // successful hybrid mode are still in use. Take the first page before the
  // change, then continue to the second page with its ranking ID.
  await section.getByRole('button', { name: '上一页', exact: true }).click()
  await section.getByText('第 1 / 2 页', { exact: true }).waitFor()
  await page.evaluate(async marker => {
    const notebooks = await window.notebook.request('GET', '/api/notebooks')
    const book = notebooks.find(item => item.name === '排序变化测试')
    await window.notebook.request('POST', '/api/sources', {
      notebook_id: book.id, title: '新增关键词匹配', kind: 'text', content: `${marker} new keyword match`,
    })
  }, marker)
  await next.click()
  await restart.waitFor({ timeout: 5000 })
  await first.click()
  await section.getByText('找到 14 条结果', { exact: true }).waitFor()
}
