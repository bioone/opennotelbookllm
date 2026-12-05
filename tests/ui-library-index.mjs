import assert from 'node:assert/strict'

export async function exerciseLibraryIndex(page, withCompactSidebar, setPause) {
  const note = await page.evaluate(async () => {
    const book = await window.notebook.request('POST', '/api/notebooks', { name: '向量重建笔记本' })
    return window.notebook.request('POST', '/api/notes', {
      notebook_id: book.id, title: '向量重建原笔记', content: '抗体观察。P09_UI_PAUSE_DOCUMENT',
    })
  })
  await page.reload()
  const catalog = page.getByRole('region', { name: '全库搜索', exact: true })
  const open = () => page.getByRole('button', { name: '全库搜索', exact: true }).click({ timeout: 5000 })
  await withCompactSidebar(async () => {
    await open()
    const gate = Promise.withResolvers()
    setPause(gate.promise)
    try {
      await catalog.getByRole('button', { name: '重建向量索引', exact: true }).click({ timeout: 4000 })
      await catalog.getByText(/将向默认向量模型发送全库/).waitFor()
      assert.equal(await page.evaluate(() => window.notebook.request('GET', '/api/search/index')), null)
      await catalog.getByRole('button', { name: '确认全量重建', exact: true }).click()
      const progress = catalog.getByRole('progressbar', { name: '向量索引重建进度' })
      await progress.waitFor()
      await page.reload()
      await open()
      await progress.waitFor()
      const [done, total] = await progress.evaluate(element => [element.value, element.max])
      assert(total > done)
    } finally { gate.resolve(); setPause(undefined) }
    await catalog.getByText('向量索引重建完成。', { exact: true }).waitFor({ timeout: 15000 })
    await catalog.getByText('按笔记本筛选', { exact: true }).click()
    await catalog.getByRole('checkbox', { name: '向量重建笔记本', exact: true }).check()
    await catalog.getByRole('combobox', { name: '检索方式', exact: true }).selectOption('vector')
    await catalog.getByRole('checkbox', { name: '资料', exact: true }).uncheck()
    await catalog.getByRole('checkbox', { name: '洞见', exact: true }).uncheck()
    await catalog.getByRole('textbox', { name: '搜索关键词', exact: true }).fill('binding')
    const search = catalog.getByRole('button', { name: '搜索', exact: true })
    await search.click()
    await catalog.getByText('向量检索 · 按相关性', { exact: true }).waitFor()
    await catalog.getByRole('button', { name: note.title, exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '编辑笔记', exact: true })
    await dialog.getByRole('textbox', { name: '笔记正文' }).waitFor()
    assert.match(await dialog.getByRole('textbox', { name: '笔记正文' }).inputValue(), /抗体观察/)
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await page.evaluate(id => window.notebook.request('DELETE', `/api/notes/${id}`), note.id)
    await search.click()
    await catalog.getByText(/尚未建立语义索引，本次使用文本检索/).waitFor()
    await catalog.getByText('找到 0 条结果', { exact: true }).waitFor()
    assert(await catalog.evaluate(element => element.scrollWidth <= element.clientWidth))
  })
}
