// Local desktop measurement harness for the Impeccable audit. No live book or public provider.
import {createRequire} from 'node:module'
import {startCore,mockProvider,binary,electronEnv,root} from '../../../tests/fixtures.mjs'
import {mkdir,writeFile} from 'node:fs/promises'
import { _electron as electron } from 'playwright'
import {spawnSync} from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import assert from 'node:assert/strict'
if (process.env.ON_CORE_BIN) throw Error('Use the current default core')
const folder=path.join(root,'test-output','ui-audit-'+Date.now())
await mkdir(folder,{recursive:true})
const audit={dir:path.relative(root,folder),surfaces:{},keyboard:{},detector:{}}
const snap=async(name,p)=>p.screenshot({path:path.join(folder,name+'.png')})
const engine=process.env.IMPECCABLE_BIN
async function reserve(){
  const socket=net.createServer()
  await new Promise((r,e)=>{socket.once('error',e);socket.listen(0,'127.0.0.1',r)})
  const n=socket.address().port
  await new Promise(r=>socket.close(r))
  return n
}
const number=engine?await reserve():null
function detect(name) {
  if(!engine)return
  const res=spawnSync(engine,['detect','--cdp',String(number),'--target','notebook://app','--json'],
    {encoding:'utf8',timeout:70000,windowsHide:true,maxBuffer:16*1024*1024,env:{...process.env,NO_COLOR:'1'}})
  let parsed
  try{parsed=JSON.parse(res.stdout)}catch{}
  audit.detector[name]={status:res.status,json:Boolean(parsed),error:res.error?.message??res.stderr?.slice(-240)}
  if(parsed)return writeFile(path.join(folder,'detect-'+name+'.json'),JSON.stringify(parsed,null,2))
}
const appSeed=await startCore()
let app,mock,page
try{
  const call=appSeed.core.request.bind(appSeed.core)
  const bookName='文献阅读与学习效果'
  const book=await call('POST','/api/notebooks',{name:bookName})
  const newBook=await call('POST','/api/notebooks',{name:'空白资料本'})
  const names=['学习迁移与延迟回忆 · 试读记录','个性化阅读的适用边界','理解与速度能否同时提高','研究限制与样本选择说明']
  const quote='试读后，甲组在当天正确复述了 8 个要点。只有本次记录，不能外推。'
  const title='读完了，为什么换个场景还是不会用？'
  const lines=['问题从哪里来','当天的结果能说明什么','复述和理解的区别','换一个场景试试','怎样检查自己的判断','仍然不知道什么']
  const paragraphs=['你读完了一篇论文，合上页面还能解释作者的判断吗？','甲组在当天正确复述了 8 个要点。','把论文再读一遍很熟悉，换一个例子，能解释为什么结果可能不同吗？','假如另一组人读的是完全不同的材料，你会如何重新比较？','先写下一条判断和一个不能推广的条件，再查看证据。','只有本次记录，不能外推。']
  mock=await mockProvider({reply:()=>lines.map((s,i)=>'## '+s+'\n'+paragraphs[i]+'[1]').join('\n\n')})
  await call('POST','/api/providers',{name:'本机模拟服务',kind:'openai',base_url:mock.base_url,chat_model:'fixture',is_default:true})
  const src=[]
  for(const [i,label] of names.entries())src.push(await call('POST','/api/sources',{notebook_id:book.id,title:label,kind:'text',
    content:i===0?quote:label+'。受控演示材料第'+i+'份。'}))
  await call('POST','/api/notebooks/'+book.id+'/artifacts',{kind:'report',title,source_ids:[src[0].id]})
  await appSeed.core.stop()
  const env=electronEnv({ON_DATA_DIR:appSeed.dataDir,ON_CORE_BIN:binary,ON_TEST_PROFILE_DIR:path.join(appSeed.dataDir,'ui')})
  delete env.ON_DEV_URL
  const args=[path.join(root,'tests/electron-harness.cjs')]
  if(engine)args.unshift('--remote-debugging-address=127.0.0.1','--remote-debugging-port='+number)
  app=await electron.launch({executablePath:createRequire(import.meta.url)('electron'),env,args,timeout:30000})
  page=await app.firstWindow({timeout:30000})
  page.setDefaultTimeout(15000)
  await page.waitForURL('notebook://app/index.html')
  async function settle(){
    await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})
  }
  async function resize(width,height){
    await page.setViewportSize({width,height});await settle()
  }
  async function capture(name,sel='body'){
    await settle()
    const target=page.locator(sel).first()
    await target.waitFor()
    audit.surfaces[name]=await target.evaluate(parent=>{
      const all=[parent,...parent.querySelectorAll('*')]
      const plain=el=>Array.from(el.childNodes).filter(x=>x.nodeType===3).map(x=>x.nodeValue).join('').trim()
      const id=el=>(el.tagName.toLowerCase()+'.'+(el.getAttribute('class')||'').replaceAll(' ','.')).slice(0,70)
      const sample=el=>(el.getAttribute('aria-label')||plain(el)||el.getAttribute('title')||el.innerText||'').trim().slice(0,26)
      function rect(el){const b=el.getBoundingClientRect();return [b.x,b.y,b.width,b.height].map(x=>Math.round(x))}
      function visible(el) {
        const b=el.getBoundingClientRect()
        if(b.width<1||b.height<1||b.top>=innerHeight||b.bottom<=0||b.right<=0||b.left>=innerWidth)return false
        const x=Math.min(innerWidth-1,Math.max(0,b.x+b.width/2)),y=Math.min(innerHeight-1,Math.max(0,b.y+b.height/2))
        return el.contains(document.elementFromPoint(x,y))
      }
      const rgb=c=>c.match(/[\d.]+/g)?.map(Number)
      function background(el) {
        for(let n=el;n;n=n.parentElement) {
          const s=getComputedStyle(n)
          if(s.backgroundImage!=='none'||Number(s.opacity)!==1)return null
          const c=rgb(s.backgroundColor)
          if(c?.length===3||c?.[3]===1)return s.backgroundColor
          if(c?.[3]>0)return null
        }
        return null
      }
      function lum([r,g,b]){return [r,g,b].map(x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4}).reduce((v,c,i)=>v+c*[.2126,.7152,.0722][i],0)}
      const rows=[]
      for(const el of all) {
        if(!plain(el)||!visible(el)||el.closest(':disabled,[aria-disabled="true"]'))continue
        const s=getComputedStyle(el),bg=background(el),fg=s.color,f=rgb(fg)
        if(!bg||!f||f.length!==3)continue
        const x=lum(f),y=lum(rgb(bg)),size=parseFloat(s.fontSize)
        const ratio=(Math.max(x,y)+.05)/(Math.min(x,y)+.05)
        const threshold=size>=24||size>=18.67&&Number(s.fontWeight)>=700?3:4.5
        rows.push({node:id(el),text:sample(el),size,fg,bg,ratio:+ratio.toFixed(2),flag:ratio<threshold})
      }
      const buttons=all.filter(e=>e.matches('button,input,select,textarea,a[href]')&&visible(e))
      const small=buttons.filter(e=>!e.disabled&&Math.min(...rect(e).slice(2))<24).map(e=>({node:id(e),label:sample(e),box:rect(e)}))
      const overflowing=all.filter(e=>e instanceof HTMLElement && e.clientWidth>0 && e.scrollWidth>e.clientWidth+3 &&
        ['auto','scroll','visible'].includes(getComputedStyle(e).overflowX)&&visible(e)).map(e=>[id(e),e.clientWidth,e.scrollWidth]).slice(0,12)
      return {viewport:[innerWidth,innerHeight],documentHidden:document.hidden,bodyWidth:document.documentElement.scrollWidth,
        surfaceBox:rect(parent),bodyHeight:document.documentElement.scrollHeight,tabTargets:buttons.length,
        small,overflowing,lowContrastCandidates:rows.filter(t=>t.flag).length,measured:rows.length,rows}
    })
    await snap(name,page)
  }
  const openBook=async name=>{
    await page.getByTitle(name,{exact:true}).click()
    await page.getByRole('heading',{name,exact:true}).waitFor()
  }
  await resize(1480,960)
  await openBook(newBook.name)
  await page.getByRole('region',{name:'工作室'}).waitFor()
  await capture('empty')
  await openBook(bookName)
  const open=page.getByRole('button',{name:'打开研究报告 '+title,exact:true})
  await open.waitFor()
  await capture('workspace')
  await detect('workspace')
  await page.keyboard.press('Control+K')
  const search=page.getByRole('dialog',{name:'搜索当前笔记本'})
  await search.waitFor()
  await page.keyboard.press('Escape')
  await search.waitFor({state:'hidden'})
  audit.keyboard.ctrlKAndEscape=true
  await resize(1000,680)
  await capture('workspace-1000')
  await resize(1480,960)
  await open.click()
  const modal=page.getByRole('dialog',{name:'结构化作品',exact:true})
  const enter=modal.getByRole('button',{name:'学习阅读',exact:true})
  await enter.waitFor()
  await capture('editor-full','[role="dialog"]')
  await enter.focus()
  await page.keyboard.press('Enter')
  const reader=modal.getByRole('region',{name:'分层阅读',exact:true})
  const claim=reader.locator('[data-claim-id]').first()
  await claim.waitFor()
  const switcher=reader.getByTestId('depth-switch')
  const depthFailure=reader.getByText(/阅读深度不可用/)
  await switcher.or(depthFailure).first().waitFor()
  await settle()
  audit.keyboard.readerAfterEnter=await reader.evaluate(el=>({
    focusInReader:el.contains(document.activeElement),focused:document.activeElement.innerText?.slice(0,27),
    top:Math.round(el.getBoundingClientRect().top),viewportHeight:innerHeight,
    claimTop:Math.round(el.querySelector('[data-claim-id]').getBoundingClientRect().top)}))
  await snap('reader-immediate',page)
  await reader.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
  await capture('reader-full','[aria-label="分层阅读"]')
  await detect('reader')
  await page.emulateMedia({colorScheme:'dark'})
  await page.locator('html[data-theme="dark"]').waitFor()
  await reader.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
  await capture('reader-dark','[aria-label="分层阅读"]')
  await page.emulateMedia({colorScheme:'light'})
  await page.locator('html[data-theme="light"]').waitFor()
  await resize(1000,680)
  await reader.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
  await capture('reader-1000','[aria-label="分层阅读"]')
  await app.evaluate(({BrowserWindow},directory)=>{
    BrowserWindow.getAllWindows()[0].webContents.session.on('will-download',(_,item)=>{
      item.setSavePath(directory+'/controlled-export.html')
    })
  },folder)
  await clickReaderExport()
  async function clickReaderExport(){
    await reader.getByRole('button',{name:'导出离线 HTML',exact:true}).click()
    await reader.locator('.error-box[role="alert"]').or(reader.getByText(/已导出 .*html/)).first().waitFor()
  }
  const warning=await reader.locator('.error-box[role="alert"]').allInnerTexts()
  audit.integration={depthVisible:await switcher.isVisible(),depthError:await depthFailure.allInnerTexts(),exportErrors:warning}
  await snap('reader-export-result',page)
  const styleBtn=modal.getByRole('button',{name:'风格规则与盲评'})
  await styleBtn.click()
  await modal.getByText(/这个体裁还没有可审阅的规则/).first().waitFor()
  const style=modal.locator('.rule-list').locator('..')
  await style.getByRole('alert').or(style.getByText(/这次生成会应用/)).first().waitFor()
  audit.integration.styleErrors=await style.getByRole('alert').allInnerTexts()
  await style.screenshot({path:path.join(folder,'style-rules.png')})
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
  await settle()
  audit.keyboard.returnToReport=await open.evaluate(el=>el===document.activeElement)
  await resize(1480,960)
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2))
  await capture('zoom200')
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
  const file=path.join(folder,'metrics.json')
  audit.checks={
    keyboard_control:audit.keyboard.ctrlKAndEscape && audit.keyboard.returnToReport,
    opens_reader_in_view:audit.keyboard.readerAfterEnter.focusInReader && audit.keyboard.readerAfterEnter.claimTop<audit.keyboard.readerAfterEnter.viewportHeight,
    depth_ready:audit.integration.depthVisible && !audit.integration.depthError.length,
    export_allowed:!audit.integration.exportErrors.length,
    style_rules_load:!audit.integration.styleErrors.length,
    readable_dark_claims:!audit.surfaces['reader-dark'].rows.some(r=>r.text.includes('合上页面')&&r.flag),
  }
  await writeFile(file,JSON.stringify(audit,null,2))
  console.log(JSON.stringify({dir:audit.dir,keyboard:audit.keyboard,checks:audit.checks,integration:audit.integration,detector:audit.detector,summary:Object.fromEntries(
    Object.entries(audit.surfaces).map(([k,v])=>[k,[v.viewport,v.measured,v.lowContrastCandidates,v.small.length,v.overflowing.length]]))},null,2))
  if(process.argv.includes('--check')&&!Object.values(audit.checks).every(Boolean)) process.exitCode=1
}finally{try{await app?.close()}finally{try{await mock?.close()}finally{await appSeed.cleanup()}}}
