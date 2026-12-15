// Desktop follow-up. Only setup uses the core fixture; plans are created through the visible editor.
import {startCore,mockProvider,binary,electronEnv,root} from '../../../tests/fixtures.mjs'
import {createRequire} from 'node:module'
import { _electron as electron } from 'playwright'
import path from 'node:path'
import assert from 'node:assert/strict'

if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core')
const seed=await startCore()
let application,provider
try {
  const req=seed.core.request.bind(seed.core)
  provider=await mockProvider({reply:()=> '{}'})
  await req('POST','/api/providers',{name:'Local fixture',kind:'openai',chat_model:'fixture',base_url:provider.base_url,is_default:true})
  const common=['现场记录','位置为甲站。','设备采用方案一。','记录员为甲。','湿度稳定。','周期为三天。','校准原因是温差，校准码 C711。','复测方法为三次取中值，复测码 M522。'].join('\n')
  const samples=[
    {name:'计划甲',purpose:'faq',goal:'解释校准原因及校准码 C711',text:common},
    {name:'计划乙',purpose:'report',goal:'分析复测方法及复测码 M522',text:common},
    {name:'计划丙',purpose:'slides',goal:'根据唯一一条数据生成内容',text:'唯一测量结果为 42 ms。'},
  ]
  for(const sample of samples) {
    const book=await req('POST','/api/notebooks',{name:sample.name})
    await req('POST','/api/sources',{notebook_id:book.id,title:'记录',kind:'text',content:sample.text})
  }
  await seed.core.stop()
  const env=electronEnv({ON_DATA_DIR:seed.dataDir,ON_CORE_BIN:binary,ON_TEST_PROFILE_DIR:path.join(seed.dataDir,'review-profile')})
  delete env.ON_DEV_URL
  application=await electron.launch({executablePath:createRequire(import.meta.url)('electron'),args:[path.join(root,'tests/electron-harness.cjs')],env,timeout:30000})
  const page=await application.firstWindow({timeout:30000})
  page.setDefaultTimeout(14000)
  await page.waitForURL('notebook://app/index.html')
  const seen=[]
  for(const sample of samples) {
    await page.getByTitle(sample.name,{exact:true}).click()
    await page.getByRole('heading',{name:sample.name,exact:true}).waitFor()
    const studio=page.getByRole('region',{name:'工作室'})
    await studio.getByRole('button',{name:'从表格生成',exact:true}).click()
    const dlg=page.getByRole('dialog',{name:'幻灯片',exact:true})
    await dlg.getByRole('radio',{name:/计划式/}).check()
    await dlg.getByLabel('计划标题',{exact:true}).fill('工作台-'+sample.name)
    await dlg.getByLabel('计划目标',{exact:true}).fill(sample.goal)
    await dlg.getByLabel('计划用途',{exact:true}).selectOption(sample.purpose)
    await dlg.getByRole('button',{name:'创建内容计划',exact:true}).click()
    const plan=dlg.getByTestId('slide-plan')
    await plan.waitFor()
    const content=await plan.locator('article').allInnerTexts()
    const row={purpose:sample.purpose,pages:content.length,
      first_evidence_included:content.some(s=>s.includes('位置为甲站')),
      includes_calibration:content.some(s=>s.includes('C711')),
      includes_retest:content.some(s=>s.includes('M522')),
      unfinished:content.filter(s=>s.includes('这页还没有来源证据')).length,
      headings:await plan.locator('article h4').allInnerTexts(),
      before_approval_blocked:await dlg.getByTestId('plan-generate').isDisabled()}
    if(sample.purpose==='slides') {
      const review=dlg.getByTestId('plan-review')
      if(await review.isEnabled()) {
        await review.click()
        await plan.locator('h3').filter({hasText:'已审核'}).waitFor()
        await dlg.getByTestId('plan-generate').click()
        await dlg.getByTestId('plan-generated').filter({hasText:'第 1 修订已生成页面'}).waitFor()
        row.export_enabled=await dlg.getByRole('button',{name:'导出 PPTX',exact:true}).isEnabled()
      }
    }
    seen.push({row,content})
    await dlg.getByRole('button',{name:'关闭窗口',exact:true}).click()
    await dlg.waitFor({state:'hidden'})
  }
  const identical=JSON.stringify(seen[0].content)===JSON.stringify(seen[1].content)
  const scenarios=seen.map(x=>x.row)
  assert.equal(scenarios.length,3)
  const checks={
    review_gate_control:scenarios.every(s=>s.before_approval_blocked && s.pages>0),
    source_control:scenarios[0].first_evidence_included && scenarios[1].first_evidence_included,
    distinct_purposes:!identical && scenarios[0].includes_calibration && scenarios[1].includes_retest,
    no_unfinished_template_export:!scenarios[2].unfinished || !scenarios[2].export_enabled,
  }
  console.log(JSON.stringify({scenarios,identical_page_content:identical,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean)) process.exitCode=1
} finally {
  try {await application?.close()} finally {try {await provider?.close()} finally {await seed.cleanup()}}
}
