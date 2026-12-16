// A temporary Electron profile, synthetic data and no calls to a real model.
// CSS is changed only inside this isolated test after recording the current result.
import {createRequire} from 'node:module'
import {startCore,mockProvider,binary,root,electronEnv} from '../../../tests/fixtures.mjs'
import { _electron as electron } from 'playwright'
import path from 'node:path'
import {mkdir} from 'node:fs/promises'
import assert from 'node:assert/strict'
if(process.env.ON_CORE_BIN)throw Error('Use the freshness-checked core')
const seed=await startCore()
const folder=path.join(root,'test-output','style-panel-'+Date.now())
await mkdir(folder,{recursive:true})
let mock,app
try{
  const title='一次试读',name='阅读与学习'
  const req=seed.core.request.bind(seed.core)
  mock=await mockProvider({reply:()=> '## 问题从哪里来\n阅读记录中，甲组当天正确复述 8 个要点。[1]\n\n## 局限\n不能据此推出一周以后还会使用。[1]'})
  await req('POST','/api/providers',{name:'Local',kind:'openai',base_url:mock.base_url,chat_model:'fixture',is_default:true})
  const book=await req('POST','/api/notebooks',{name})
  const source=await req('POST','/api/sources',{notebook_id:book.id,title:'课堂记录',kind:'text',content:'阅读记录中，甲组当天正确复述 8 个要点。不能据此推出一周以后还会使用。'})
  await req('POST','/api/notebooks/'+book.id+'/artifacts',{kind:'report',title,source_ids:[source.id]})
  await seed.core.stop()
  const env=electronEnv({ON_DATA_DIR:seed.dataDir,ON_CORE_BIN:binary,ON_TEST_PROFILE_DIR:path.join(seed.dataDir,'audit-profile')})
  delete env.ON_DEV_URL
  app=await electron.launch({executablePath:createRequire(import.meta.url)('electron'),args:[path.join(root,'tests/electron-harness.cjs')],env,timeout:30000})
  const page=await app.firstWindow({timeout:30000})
  page.setDefaultTimeout(12000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(name,{exact:true}).click()
  await page.getByRole('button',{name:'打开研究报告 '+title,exact:true}).click()
  const editor=page.getByRole('dialog',{name:'结构化作品',exact:true})
  await editor.getByRole('button',{name:'风格规则与盲评'}).click()
  const panel=editor.getByTestId('rule-review')
  await panel.getByText(/这次生成会应用/).waitFor()
  const measure=async tag=>{
    await panel.scrollIntoViewIfNeeded()
    await panel.screenshot({path:path.join(folder,tag+'.png')})
    return panel.evaluate(el=>{
      const box=el.querySelector('input[type="checkbox"]')
      const label=box.closest('label')
      const text=[...label.childNodes].find(n=>n.nodeType===Node.TEXT_NODE && n.textContent.trim())
      const range=document.createRange()
      range.selectNodeContents(text)
      const r=el.getBoundingClientRect(), b=box.getBoundingClientRect(), t=range.getBoundingClientRect()
      const last=el.querySelector('.rule-review-start button')
      const hints=[...el.querySelectorAll('.form-hint')]
      const headline=el.querySelector('header').getBoundingClientRect()
      return {width:r.width,height:r.height,checkboxWidth:b.width,checkboxHeight:b.height,
        labelLineWidth:label.clientWidth,labelHeight:label.getBoundingClientRect().height,textStartsAtX:t.x-r.left,
        textStartsBeyondPanel:t.left>=r.right,consentCopy:text.textContent,
        hintHeaderOverlapPx:Math.max(0,headline.bottom-hints[0].getBoundingClientRect().top),
        hintSize:getComputedStyle(hints[0]).fontSize,buttonDisabled:last.disabled}
    })
  }
  const current=await measure('actual')
  const cb=panel.getByRole('checkbox')
  assert.equal(await cb.isChecked(),false)
  const rect=await cb.boundingBox()
  await page.mouse.click(rect.x+6,rect.y+rect.height/2)
  const toggledOffCenter=await cb.isChecked()
  if(toggledOffCenter)await cb.uncheck()
  const sheet=await page.addStyleTag({content:'.rule-review .check-label input[type=checkbox]{width:16px;height:16px;padding:0}.rule-review .form-hint{margin:6px 0;font-size:13px}'})
  const isolatedCssControl=await measure('css-only')
  await sheet.evaluate(el=>el.remove())
  const checks={
    css_control:!isolatedCssControl.textStartsBeyondPanel && isolatedCssControl.checkboxWidth===16,
    visible_permission_label:!current.textStartsBeyondPanel && current.checkboxWidth<=32,
    informative_copy_without_overlap:current.hintHeaderOverlapPx===0,
  }
  console.log(JSON.stringify({folder:path.relative(root,folder),current,toggledOffCenter,isolatedCssControl,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
}finally{try{await app?.close()}finally{try{await mock?.close()}finally{await seed.cleanup()}}}
