// Uses the project's Electron test harness and an isolated profile. No production data or real providers.
import {createRequire} from 'node:module'
import {startCore, mockProvider, root, binary, electronEnv} from '../../../tests/fixtures.mjs'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'

if (process.env.ON_CORE_BIN) throw Error('Unset ON_CORE_BIN to keep the binary freshness check')
const here=path.join(root,'test-output','reader-inspection-'+Date.now())
await mkdir(here,{recursive:true})
const seed=await startCore()
let mock,app
try{
  const call=seed.core.request.bind(seed.core)
  const name='临时阅读核验',title='设备延时与研究边界'
  const answer='## 设备记录\n甲乙两站分别给出了测量结果。[1][2]\n\n## 延迟\n本实验测得延迟 98765 ms。[1]\n\n## 局限\n只测了一台设备，不能外推。[1]'
  mock=await mockProvider({reply:()=>answer})
  await call('POST','/api/providers',{name:'loopback',kind:'openai',base_url:mock.base_url,chat_model:'fixture',is_default:true})
  const book=await call('POST','/api/notebooks',{name})
  const source=(title,content)=>call('POST','/api/sources',{notebook_id:book.id,title,kind:'text',content})
  const a=await source('甲站记录','甲站独有标记 ALPHA。延迟 42 ms。只测了一台设备，不能外推。')
  const b=await source('乙站记录','乙站独有标记 BRAVO。延迟 73 ms。只测了一台设备，不能外推。')
  const report=await call('POST','/api/notebooks/'+book.id+'/artifacts',{kind:'report',title,source_ids:[a.id,b.id]})
  const intro=report.sections.find(s=>s.heading==='设备记录')
  const expected=intro.evidence.find(e=>e.label===2)
  const expected1=intro.evidence.find(e=>e.label===1)
  assert.ok(expected && expected1 && expected.source_title!==expected1.source_title)
  await seed.core.stop()
  const env=electronEnv({ON_DATA_DIR:seed.dataDir,ON_CORE_BIN:binary,ON_TEST_PROFILE_DIR:path.join(seed.dataDir,'review-profile')})
  delete env.ON_DEV_URL
  app=await electron.launch({executablePath:createRequire(import.meta.url)('electron'),args:[path.join(root,'tests/electron-harness.cjs')],env,timeout:30000})
  const page=await app.firstWindow({timeout:30000})
  page.setDefaultTimeout(12500)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(name,{exact:true}).click()
  await page.getByRole('button',{name:'打开研究报告 '+title,exact:true}).click()
  const editor=page.getByRole('dialog',{name:'结构化作品',exact:true})
  const warning=editor.locator('article.artifact-section').filter({hasText:'98765'}).first()
  await warning.waitFor()
  const before=(await warning.innerText()).includes('待核实')
  await warning.screenshot({path:path.join(here,'editor.png')})
  await editor.getByRole('button',{name:'学习阅读',exact:true}).click()
  const reader=editor.getByTestId('article-reader')
  const flagged=reader.locator('article[data-claim-id]').filter({hasText:'98765'}).first()
  await flagged.waitFor()
  const shown=await flagged.innerText()
  await flagged.screenshot({path:path.join(here,'reader.png')})
  const pair=reader.locator('article[data-claim-id]').filter({hasText:'甲乙两站'}).first()
  const buttons=pair.getByRole('button',{name:/查看引用原文/})
  assert.equal(await buttons.count(),2)
  const second=buttons.filter({hasText:'[2]'})
  await second.click()
  const context=pair.locator('details.citation-context')
  await context.locator('summary').click()
  const titleShown=await context.locator('p').first().innerText()
  const quote=await context.locator('blockquote').innerText()
  await pair.screenshot({path:path.join(here,'second-citation.png')})
  const account=editor.getByRole('button',{name:'风格规则与盲评',exact:true})
  await account.click()
  const empty=editor.getByText(/还没有可审阅的规则/).first()
  await empty.waitFor()
  const instructions=await empty.innerText()
  const styleActions=(await editor.getByRole('button').allTextContents()).filter(s=>/样本|范文|登记偏好|录入偏好|记录.*偏好/.test(s))
  const checks={
    editor_control:before,
    reader_downgrade:/待核实|待复核|不符|无法核对|待核对/.test(shown),
    second_citation_matches:titleShown.includes(expected.source_title)&&quote.includes(expected.content),
    no_extra_dispatch:mock.calls.length===1,
  }
  console.log(JSON.stringify({outputDir:path.relative(root,here),shown,expectedFirst:expected1.source_title,expectedSecond:expected.source_title,
    clicked:'[2]',titleShown,quote,instructions,styleActions,checks},null,2))
  if(process.argv.includes('--check') && !Object.values(checks).every(Boolean))process.exitCode=1
} finally {
  try{await app?.close()}finally{try{await mock?.close()}finally{await seed.cleanup()}}
}
