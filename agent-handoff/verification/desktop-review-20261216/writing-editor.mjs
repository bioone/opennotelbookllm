// Three reports, edit in the Electron UI, restart in the same temporary data directory, inspect saved signals.
// The final explicit API assignment is a control, not a substitute for desktop actions.
import {createRequire} from 'node:module'
import {startCore, mockProvider, root, binary, electronEnv} from '../../../tests/fixtures.mjs'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
if(process.env.ON_CORE_BIN)throw Error('Use the freshness-checked core')
const seed=await startCore()
let mock,app,reopened
try {
  const req=seed.core.request.bind(seed.core)
  const name='写作意图临时库'
  let label
  mock=await mockProvider({reply:()=> '## 结论\n'+label+'站记录了延迟 42 ms。[1] 只测了一台设备，不能外推。'})
  const book=await req('POST','/api/notebooks',{name})
  const base='/api/notebooks/'+book.id
  await req('POST','/api/providers',{name:'fixture',kind:'openai',chat_model:'fixture',base_url:mock.base_url,is_default:true})
  const records=[]
  for(label of ['甲','乙','丙']){
    const title=label+'站简报'
    const src=await req('POST','/api/sources',{notebook_id:book.id,title,kind:'text',content:label+'站记录了延迟 42 ms。只测了一台设备，不能外推。'})
    const r=await req('POST',base+'/artifacts',{kind:'report',purpose:'brief',title,source_ids:[src.id]})
    records.push({id:r.artifact.id,title})
  }
  await seed.core.stop()
  const env=electronEnv({ON_DATA_DIR:seed.dataDir,ON_CORE_BIN:binary,ON_TEST_PROFILE_DIR:path.join(seed.dataDir,'profile')})
  delete env.ON_DEV_URL
  app=await electron.launch({executablePath:createRequire(import.meta.url)('electron'),args:[path.join(root,'tests/electron-harness.cjs')],env,timeout:30000})
  const page=await app.firstWindow({timeout:30000})
  page.setDefaultTimeout(10000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(name,{exact:true}).click()
  const editor=page.getByRole('dialog',{name:'结构化作品',exact:true})
  const btn=(scope,name)=>scope.getByRole('button',{name,exact:true})
  const notices=[]
  for(const rec of records){
    await btn(page,'打开研究报告 '+rec.title).click()
    await btn(editor,'编辑此节').first().click()
    const input=editor.getByLabel('章节正文',{exact:true})
    await input.fill('适用范围有限。'+await input.inputValue())
    await editor.getByLabel('修改意图',{exact:true}).selectOption('preference')
    await btn(editor,'保存此节').click()
    await editor.getByText(/已保存为第 2 版/).waitFor()
    await btn(editor,'风格规则与盲评').click()
    const state=editor.locator('.rule-list [data-rule-id]').or(editor.getByText(/还没有可审阅的规则/)).first()
    await state.waitFor()
    notices.push(await state.innerText())
    await btn(editor,'关闭窗口').click()
    await editor.waitFor({state:'hidden'})
  }
  await app.close()
  app=null
  reopened=await startCore(seed.dataDir)
  const read=reopened.core.request.bind(reopened.core)
  const view=async()=>read('GET',base+'/style-rules?genre=brief')
  const summary=async()=>{
    const v=await view()
    return {rules:v.rules.map(r=>({slot:r.slot,action:r.action,state:r.state,works:r.support_works})),
      genreWorks:v.genres.map(g=>[g.genre,g.works])}
  }
  const signals=(await read('GET',base+'/writing-samples')).counts.signals
  const fromEditor=await summary()
  for(const rec of records)await read('POST',base+'/style-genre',{work_id:rec.id,genre:'brief'})
  const apiAssigned=await summary()
  const checks={
    edits_saved:signals>=3,
    explicit_genre_control:apiAssigned.rules.some(r=>r.works===3 && r.state==='needs_confirmation'),
    desktop_rule_reachable:fromEditor.rules.some(r=>r.works===3 && r.state==='needs_confirmation'),
  }
  console.log(JSON.stringify({notices,signals,fromEditor,apiAssigned,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
}finally{
  try{await app?.close()}finally{try{await reopened?.cleanup()}finally{try{await mock?.close()}finally{await seed.cleanup()}}}
}
