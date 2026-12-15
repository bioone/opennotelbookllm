// Run from the product root after building core and the desktop bundle.
import { createRequire } from 'node:module'
import { _electron as electron } from 'playwright'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { startCore, mockProvider, root, binary, electronEnv } from '../../../tests/fixtures.mjs'

if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core.')
const seed = await startCore()
let application, mock
const name = '复审临时本'
try {
  mock = await mockProvider({reply:()=> '{}'})
  const call = seed.core.request.bind(seed.core)
  await call('POST','/api/providers',{name:'Fixture',kind:'openai',base_url:mock.base_url,chat_model:'local',is_default:true})
  const book = await call('POST','/api/notebooks',{name})
  for (const [title,content] of [['样本甲','常温延时 180 ± 42 ms'],['样本乙','常温延时 42 ms']]) {
    await call('POST','/api/sources',{notebook_id:book.id,kind:'text',title,content})
  }
  await seed.core.stop()
  const env = electronEnv({ON_DATA_DIR:seed.dataDir,ON_CORE_BIN:binary,ON_TEST_PROFILE_DIR:path.join(seed.dataDir,'ui-profile')})
  delete env.ON_DEV_URL
  application = await electron.launch({executablePath:createRequire(import.meta.url)('electron'),
    args:[path.join(root,'tests/electron-harness.cjs')],env,timeout:30000})
  const page = await application.firstWindow({timeout:30000})
  page.setDefaultTimeout(12000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(name,{exact:true}).click()
  const studio=page.getByRole('region',{name:'工作室'})
  const click=(scope,text)=>scope.getByRole('button',{name:text,exact:true}).click()
  await click(studio,'新建比较')
  const dialog = page.getByRole('dialog',{name:'跨资料比较',exact:true})
  for (const [label,value] of [['指标','延时'],['条件','常温'],['单位','ms'],['值 · 样本甲','42'],['值 · 样本乙','42']]) {
    await dialog.getByLabel(label,{exact:true}).fill(value)
  }
  await click(dialog,'进行比较')
  const result = dialog.locator('[data-verdict], .error-box').first()
  await result.waitFor()
  const verdict = await result.getAttribute('data-verdict')
  const rejection = await result.innerText()
  await click(dialog,'关闭窗口')
  await dialog.waitFor({state:'hidden'})
  await click(studio,'新建学习概览')
  const panel=page.getByRole('region',{name:'学习日志与今日安排'})
  const text=panel.getByRole('textbox',{name:'今日日志内容'})
  await panel.getByRole('status',{name:'今日安排计数'}).waitFor()
  const original=await text.inputValue()
  assert.ok(original.length)
  const draft='未保存的新想法-528103'
  await text.fill(draft)
  assert.equal(await text.inputValue(),draft)
  const refresh=panel.getByRole('button',{name:'刷新今日安排',exact:true})
  // Wait for the refresh request to finish. Include a control with an explicitly saved edit.
  const runRefresh = async () => {
    await refresh.click()
    await wait(300)
    for(let n=0; n<100 && await text.isDisabled(); n++) await wait(50)
    assert.equal(await text.isDisabled(),false)
    return await text.inputValue()
  }
  const refreshed=await runRefresh()
  const saved='主动保存的笔记-10242'
  await text.fill(saved)
  await click(panel,'保存日志')
  await panel.getByText(/日志已保存/).first().waitFor()
  const refreshedSave=await runRefresh()
  const checks={
    saved_control:refreshedSave===saved,
    refresh_preserves_draft:refreshed===draft,
    uncertainty_not_compared:verdict==='not_comparable'||verdict==='unknown'||(!verdict && /误差|测量|核对|原文|范围|不一致/.test(rejection)),
  }
  console.log(JSON.stringify({comparison:{verdict,text:rejection},refresh_returned_initial_text:refreshed===original,checks},null,2))
  if (process.argv.includes('--check') && Object.values(checks).some(v=>!v)) process.exitCode=1
} finally {
  try { await application?.close() } finally { try { await mock?.close() } finally { await seed.cleanup() } }
}
