import assert from 'node:assert/strict'

const question = '河岸两本观察记录有什么共同发现？'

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
    assert.deepEqual(data.evidence.map(item => item.title).sort(), ['河岸观测甲', '河岸观测乙'].sort())
    return asAnswer('两份记录均见到同一类水鸟。', data.evidence.map(item => item.ref))
  }
  assert.equal(data.answers.length, 1)
  assert.equal(body.model, 'fixture-transform')
  await wait
  return asAnswer('两本记录都观察到白鹭。', data.answers[0].blocks[0].citations)
}

export async function exerciseAsk(page, withCompactSidebar, pauseSynthesis) {
  const seeded = await page.evaluate(async () => {
    const rpc = (method, path, payload) => window.notebook.request(method, path, payload)
    const books = []
    for (const suffix of ['甲', '乙', '外']) {
      const book = await rpc('POST', '/api/notebooks', { name: `河岸研究${suffix}` })
      books.push(book.id)
      await rpc('POST', '/api/notes', { notebook_id: book.id, title: `河岸观测${suffix}`, content: `P10_UI_RIVER ${suffix}号观察点看见白鹭。` })
    }
    let job = await rpc('POST', '/api/search/index', {})
    for (let count = 0; count < 250 && ['queued','running'].includes(job.status); count++) {
      await new Promise(resolve => setTimeout(resolve, 40))
      job = await rpc('GET', `/api/jobs/${job.id}`)
    }
    if (job.status !== 'completed') throw new Error(job.error || job.status)
    return books
  })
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
}
