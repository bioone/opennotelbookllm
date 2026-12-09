import assert from 'node:assert/strict'

const question = '河岸两本观察记录有什么共同发现？'
const sourceTitle = '河岸调查附页'
const signature = '本页署名：巡查员阿远。'

export function askEmbedding(text) {
  return text.includes('P10_UI_RIVER') ? [0, 0, -1] : [text.includes('抗体') || text.includes('binding') ? 1 : 0.1, text.includes('实验') ? 1 : 0.2, 0.4]
}

export async function askReply(body, wait) {
  const system = body.messages[0].content
  if (!system.startsWith('Ask ')) return undefined
  const data = JSON.parse(body.messages.at(-1).content)
  if (system.startsWith('Ask planning')) {
    assert.equal(data.question, question)
    return JSON.stringify({ reasoning: '查证两本观察记录。', searches: [{ term: 'P10_UI_RIVER', instructions: '寻找共同发现。' }] })
  }
  const asAnswer = (text, citations) => JSON.stringify({ blocks: [{ text, citations }] })
  if (system.startsWith('Ask individual')) {
    assert.deepEqual(data.evidence.map(item => item.title).sort(), ['河岸观测甲', '河岸观测乙', sourceTitle].sort())
    return asAnswer('两份记录均见到同一类水鸟。', data.evidence.map(item => item.ref))
  }
  assert.equal(data.answers.length, 1)
  assert.equal(body.model, 'fixture-transform')
  await wait
  return asAnswer('两本记录都观察到白鹭。', data.answers[0].blocks[0].citations)
}

export async function exerciseAsk(page, withCompactSidebar, pauseSynthesis) {
  const seeded = await page.evaluate(async ({ sourceTitle, signature }) => {
    const rpc = (method, path, payload) => window.notebook.request(method, path, payload)
    const books = []
    for (const suffix of ['甲', '乙', '外']) {
      const book = await rpc('POST', '/api/notebooks', { name: `河岸研究${suffix}` })
      books.push(book.id)
      await rpc('POST', '/api/notes', { notebook_id: book.id, title: `河岸观测${suffix}`, content: `P10_UI_RIVER ${suffix}号观察点看见白鹭。` })
    }
    await rpc('POST', '/api/sources', { notebook_id: books[0], title: sourceTitle, kind: 'pdf',
      pages: [{ page: 1, text: 'P10_UI_RIVER 河岸巡查表记录到白鹭。' + 'field '.repeat(150) + signature }] })
    let job = await rpc('POST', '/api/search/index', {})
    for (let count = 0; count < 250 && ['queued','running'].includes(job.status); count++) {
      await new Promise(resolve => setTimeout(resolve, 40))
      job = await rpc('GET', `/api/jobs/${job.id}`)
    }
    if (job.status !== 'completed') throw new Error(job.error || job.status)
    return books
  }, { sourceTitle, signature })
  await page.reload()
  await withCompactSidebar(async () => {
    const openAsk = async () => {
      await page.getByRole('button', { name: '全库搜索', exact: true }).click()
      await page.getByRole('button', { name: '全库 Ask', exact: true }).click({ timeout: 5000 })
    }
    await openAsk()
    const region = page.getByRole('region', { name: '全库 Ask', exact: true })
    const release = Promise.withResolvers()
    pauseSynthesis(release.promise)
    try {
      await region.getByRole('textbox', { name: '研究问题' }).fill(question)
      const scope = region.getByRole('group', { name: '研究范围' })
      for (const suffix of ['甲', '乙']) await scope.getByRole('checkbox', { name: `河岸研究${suffix}` }).check()
      await region.getByText('高级模型选择').click()
      await region.getByRole('combobox', { name: '汇总模型' }).selectOption({ label: '试运行测试连接' })
      await region.getByRole('button', { name: '开始研究', exact: true }).click()
      const synthesis = region.getByText('正在汇总', { exact: false })
      const unexpectedFailure = region.getByRole('alert')
      await synthesis.or(unexpectedFailure).first().waitFor()
      if (await unexpectedFailure.isVisible()) assert.fail(await unexpectedFailure.innerText())
      await region.getByText('P10_UI_RIVER', { exact: true }).waitFor()
      await region.getByText('两份记录均见到同一类水鸟。', { exact: true }).waitFor()
      await page.reload()
      await openAsk()
      await region.getByText('正在汇总', { exact: false }).waitFor()
      await region.getByText('两份记录均见到同一类水鸟。', { exact: true }).waitFor()
    } finally { release.resolve(); pauseSynthesis(undefined) }
    await region.getByText('两本记录都观察到白鹭。', { exact: true }).waitFor()
    await region.getByText(/河岸观测乙 · 笔记/).last().click()
    await region.getByRole('button', { name: /打开.*河岸观测乙/ }).last().click()
    const note = page.getByRole('dialog', { name: '编辑笔记' })
    assert.match(await note.getByRole('textbox', { name: '笔记正文' }).inputValue(), /乙号观察点/)
    await note.getByRole('button', { name: '关闭窗口' }).click()
    const save = region.getByRole('group', { name: '保存到笔记本' })
    for (const suffix of ['甲', '乙']) await save.getByRole('checkbox', { name: `河岸研究${suffix}` }).check()
    await save.getByRole('button', { name: '保存结果', exact: true }).click()
    await save.getByText('已保存到 2 本笔记本', { exact: true }).waitFor()
    const contents = await page.evaluate(async ids => Promise.all(ids.map(async id => (await window.notebook.request('GET', `/api/notebooks/${id}/workspace`)).notes)), seeded)
    for (const rows of contents.slice(0, 2)) assert.match(rows.find(item => item.title === question)?.content ?? '', /两本记录都观察到白鹭。/)
    assert(!contents[2].some(item => item.title === question))
    assert(await region.evaluate(element => element.scrollWidth <= element.clientWidth))
  })

  await page.reload()
  const savedBook = page.getByRole('navigation').getByRole('button', { name: /河岸研究甲/ })
  await savedBook.click()
  const openOrigin = page.getByRole('button', { name: `查看 ${question} 的原答与引用`, exact: true })
  const origin = page.getByRole('dialog', { name: question, exact: true })
  const original = origin.getByRole('region', { name: '原回答' })
  const resolved = page.getByRole('dialog', { name: /回答中的引用/ })
  const note = page.getByRole('dialog', { name: '编辑笔记' })
  await openOrigin.click()
  await origin.getByText('当前正文与保存时一致。', { exact: true }).waitFor()
  assert.equal(await original.getByRole('button', { name: /查看引用/ }).count(), 3)
  await original.getByRole('button', { name: /查看引用.*河岸观测甲/ }).click()
  await resolved.getByText(/当前原文与回答时的引用逐字一致/).waitFor()
  assert(!(await resolved.innerText()).includes('会话已删除'))
  await resolved.getByRole('button', { name: '去当前段落' }).click()
  assert.match(await note.getByRole('textbox', { name: '笔记正文' }).inputValue(), /甲号观察点/)
  await note.getByRole('button', { name: '关闭窗口' }).click()

  await openOrigin.click()
  await origin.locator('.citation-chip').filter({ hasText: '河岸观测乙' }).click()
  await resolved.getByText(/当前笔记本中没有关联原文/).waitFor()
  const excerpt = resolved.getByRole('region', { name: '保存的证据摘录' })
  assert.match(await excerpt.innerText(), /乙号观察点/)
  assert.equal(await resolved.getByRole('button', { name: /去当前段落|打开已核实原件/ }).count(), 0)
  await resolved.getByRole('button', { name: '完成' }).click()

  await openOrigin.click()
  await original.getByRole('button', { name: new RegExp(sourceTitle) }).click()
  const version = resolved.locator('details').filter({ hasText: '查看回答时的解析段落' })
  assert(!(await excerpt.innerText()).includes(signature))
  await version.locator('summary').click()
  assert.match(await version.innerText(), /第 1 页/)
  assert((await version.locator('blockquote').innerText()).endsWith(signature))
  await resolved.getByRole('button', { name: '完成' }).click()

  await page.locator('.note-card').filter({ hasText: question }).click()
  await note.getByRole('textbox', { name: '笔记正文' }).fill('编辑后的结论只保存在我的笔记中。')
  await note.getByRole('button', { name: '保存笔记' }).click()
  await note.waitFor({ state: 'hidden' })
  await openOrigin.click()
  await origin.getByText(/当前正文已被编辑/).waitFor()
  assert.match(await original.innerText(), /两本记录都观察到白鹭/)
  assert(!(await original.innerText()).includes('编辑后的结论'))
  assert.equal(await original.getByRole('button', { name: /查看引用/ }).count(), 3)
  await origin.getByRole('button', { name: '完成' }).click()

  await page.getByRole('navigation').getByRole('button', { name: /河岸研究乙/ }).click()
  await page.getByRole('heading', { name: '河岸研究乙', exact: true }).waitFor()
  await openOrigin.click()
  await origin.getByText('当前正文与保存时一致。', { exact: true }).waitFor()
  await original.getByRole('button', { name: new RegExp(sourceTitle) }).click()
  await resolved.getByText(/当前笔记本中没有关联原文/).waitFor()
  assert.equal(await resolved.getByText('查看回答时的解析段落', { exact: true }).count(), 0)
  assert(!(await resolved.innerText()).includes(signature))
  await resolved.getByRole('button', { name: '完成' }).click()
}
