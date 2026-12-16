// 根目录运行，加载项目自己的 fixtures。只接触临时库和本机 mock；合成 parsed cells 跳过真实解析器。
// --enforce 使用建议的 R4 产品约束，新约束未通过即返回 1。
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID,createHash} from 'node:crypto'
import {mkdir,writeFile,readFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
process.env.ON_JOB_CONCURRENCY='1'
const root=resolve(process.env.ON_PROJECT_ROOT||'.')
const {startCore,mockProvider,waitForJob,binary}=await import(pathToFileURL(resolve(root,'tests/fixtures.mjs')))
const app=await startCore()
let peak=0,active=0
const provider=await mockProvider({reply:async body=>{
  assert.ok(body.messages[0].content.startsWith('你是研究报告助手'))
  peak=Math.max(peak,++active)
  await new Promise(r=>setTimeout(r,500))
  active--
  return JSON.stringify({blocks:[{text:'干燥条件下中位响应时间 80 ms。',citations:[1]}],gaps:[]})
}})
const request=app.core.request.bind(app.core)
const results={mode:'production_http_mock',node:process.version,coreSha256:createHash('sha256').update(await readFile(binary)).digest('hex')}
async function maybe(path,body){
  try{return {returned:await request('POST',path,body)}}catch(error){return {status:error.status,error:error.message}}
}
try{
  const book=await request('POST','/api/notebooks',{name:'工程探针'})
  const nb='/api/notebooks/'+book.id
  const A=await request('POST','/api/sources',{notebook_id:book.id,title:'Paper A',kind:'text',content:'20 °C 干燥条件下中位响应时间 80 ms。'})
  await request('POST','/api/providers',{name:'local mock',kind:'openai',base_url:provider.base_url,chat_model:'fixture',is_default:true})
  const jobs=await Promise.all(Array.from({length:3},(_,i)=>request('POST',nb+'/research-reports',{
    question:'第'+(i+1)+'问：传感器干燥条件下中位响应时间是多少？',budget:1,background:true,client_request_id:randomUUID(),
    recording:{id:'record-a',queries:[{q:'测试',hits:[]}]}
  })))
  const final=await Promise.all(jobs.map(async j=>waitForJob(request,await request('GET','/api/jobs/'+j.job_id))))
  results.parallel={concurrencyEnv:process.env.ON_JOB_CONCURRENCY,jobResults:final.map(j=>j.status),chatCalls:provider.calls.length,simultaneousMockRequests:peak}
  assert.ok(final.every(j=>j.status==='completed'))
  const B=await request('POST','/api/sources',{notebook_id:book.id,title:'Paper B',kind:'text',content:'对照条件下中位响应时间 90 ms。'})
  const key=randomUUID()
  const digest=ids=>maybe(nb+'/digest-job',{idempotency_key:key,source_ids:ids})
  const jobA=await digest([A.id])
  const first=await waitForJob(request,jobA.returned)
  assert.equal(first.status,'completed')
  const again=await digest([A.id])
  const changed=await digest([B.id])
  const {digest:latest}=await request('GET',nb+'/digest')
  results.idempotency={sameReturnsFirst:again.returned?.id===first.id,changedReturnsFirst:changed.returned?.id===first.id,conflict:changed.status===409,published:latest.summary.sources.map(s=>s.title)}
  const stage=resolve(app.dataDir,'import-staging'),asset=randomUUID()+'.xlsx'
  await mkdir(stage,{recursive:true});await writeFile(resolve(stage,asset),'synthetic fixture')
  const cells=[['group','score'],['A','10'],['A','30'],['B','60']].flatMap((row,i)=>row.map((raw,k)=>({sheet:'S',coordinate:'AB'[k]+(i+1),raw,unit:null,missing:false})))
  const [job]=await request('POST','/api/source-imports',{notebook_ids:[book.id],items:[{kind:'file',name:'grid.xlsx',asset}],embed:false})
  const ready=await waitForJob(request,await request('POST','/api/source-imports/'+job.id+'/file',{pages:[{page:null,text:'group score'}],cells}))
  assert.equal(ready.status,'completed')
  const table=await request('POST',nb+'/data-tables',{title:'TABLE-CONTROL',ranges:[{source_id:ready.source_id,sheet:'S',range:'A1:B4'}]})
  const group={op:'group_by',column:'group'},mean={op:'aggregate',column:'score',function:'mean'},chart={op:'chart',kind:'bar'},sum={...mean,function:'sum'}
  const run=steps=>maybe(nb+'/data-table-analyses',{table_id:table.table.id,steps})
  const valid=await run([group,mean,chart])
  const invalid=await run([mean,group,chart])
  const inconsistent=await run([group,mean,chart,sum])
  const filterOp=await run([{op:'filter',column:'score',operator:'invalid',value:'10'}])
  results.analysis=Object.fromEntries(Object.entries({valid,invalid,inconsistent,filterOp}).map(([k,v])=>[k,v.returned?.result??v]))
  const page=await request('POST',nb+'/interactive-artifacts',{title:'PAGE-CONTROL',analysis_id:valid.returned.id})
  const {manifest,bundle}=await request('POST',nb+'/portable-copy',{mode:'migration'})
  const {notebook:copy}=await request('POST','/api/portable-copy/import',{manifest,bundle})
  const newBase='/api/notebooks/'+copy.id
  const copyTables=(await request('GET',newBase+'/workspace')).data_tables
  const newAnalyses=await request('GET',newBase+'/data-table-analyses')
  const newPages=await request('GET',newBase+'/interactive-artifacts')
  const itemKinds=[...new Set(manifest.items.map(x=>x.kind))]
  const omitted=manifest.omitted.map(o=>o.kind)
  results.portable={tableCount:bundle.data_tables.length,sourceAnalyses:(await request('GET',nb+'/data-table-analyses')).length,sourceInteractive:(await request('GET',nb+'/interactive-artifacts')).length,template:page.template,itemKinds,omitted,importTables:copyTables.length,importAnalyses:newAnalyses.length,importInteractive:newPages.length}
  const matches=v=>v.status===400||v.status===422
  const covers=keys=>keys.some(k=>itemKinds.includes(k)||omitted.includes(k))
  const checks={
    sameKey:results.idempotency.sameReturnsFirst,changedKeyConflict:results.idempotency.conflict,concurrency:peak===1,
    tableControl:JSON.stringify(results.analysis.valid.chart.values)==='[20,60]',
    opOrder:matches(results.analysis.invalid),chartTerminal:matches(results.analysis.inconsistent),invalidFilter:matches(results.analysis.filterOp),
    tableListed:covers(['data_tables','data_table']),analysisListed:covers(['data_table_analysis','data_table_analyses']),pageListed:covers(['interactive_artifact','interactive_artifacts'])
  }
  console.log(JSON.stringify({...results,proposedChecks:checks},null,2))
  if(process.argv.includes('--enforce')&&!Object.values(checks).every(Boolean))process.exitCode=1
} finally{await app.cleanup();await provider.close()}
