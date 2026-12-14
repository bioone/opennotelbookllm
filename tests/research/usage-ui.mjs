import assert from 'node:assert/strict'

// Run inside the existing isolated Electron profile after its scheduling checks.
export async function checkTaskUsage({ page, rpc, book, providerId }) {
  const path = `/api/notebooks/${book}/usage`
  const prior = await rpc('GET', path)
  assert.equal(prior.request_count, 2, 'the completed and rejected artifact requests both count, the cancelled schedule does not')
  assert.equal(prior.chat_requests, 2)
  const report = await rpc('POST', `/api/notebooks/${book}/research-reports`, {
    provider_id: providerId, question: '北岸清晨读数是多少？', budget: 1,
  })
  const dialog = page.getByRole('dialog', { name: '任务中心', exact: true })
  const panel = dialog.getByRole('region', { name: '任务用量' })
  const cumulative = prior.request_count + 1
  async function open() {
    await page.locator('button.sidebar-action[aria-label="任务中心"]').click()
    await dialog.locator(`li[data-job-id="${report.id}"] button`).click()
    await panel.getByText('本次请求 1 / 3 · 模型 1', { exact: true }).waitFor()
    await panel.getByText('输入 100 · 输出 30 token', { exact: true }).first().waitFor()
  }
  const close = () => dialog.getByRole('button', { name: '关闭任务中心' }).click()
  await open()
  await panel.getByText('请求明细', { exact: true }).click()
  await panel.getByText(/服务返回.*窗口/).waitFor()
  await panel.getByText(`本笔记本累计请求 ${cumulative} / 不限`, { exact: true }).click()
  const input = panel.getByLabel('累计请求上限')
  const save = panel.getByRole('button', { name: '保存上限' })
  await input.fill('-1')
  await save.click()
  await panel.getByRole('alert').filter({ hasText: '请输入 0 到 1000000' }).waitFor()
  assert.equal((await rpc('GET', path)).request_limit, null)
  await input.fill(String(cumulative))
  await save.click()
  await panel.getByText('已保存请求上限', { exact: true }).waitFor()
  assert.equal((await rpc('GET', path)).request_limit, cumulative)
  await close()
  await open()
  await panel.getByText(`本笔记本累计请求 ${cumulative} / ${cumulative} · 已达上限`, { exact: true }).click()
  assert.equal(await input.inputValue(), String(cumulative))
  await input.fill('')
  await save.click()
  await panel.getByText('已解除请求上限', { exact: true }).waitFor()
  assert.equal((await rpc('GET', path)).request_limit, null)
  await close()
  console.log('PASS research task usage shows actual counters, rejects invalid limits, persists and clears a notebook cap')
}
