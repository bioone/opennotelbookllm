// Synthetic excerpts, loopback chat responses, real create/read/HTML paths. No provider key.
import {startCore,mockProvider} from '../../../tests/fixtures.mjs'
import assert from 'node:assert/strict'
if(process.env.ON_CORE_BIN)throw Error('Use the default freshness-checked core')
const app=await startCore()
let mock
try {
  let answer
  const req=app.core.request.bind(app.core)
  mock=await mockProvider({reply:()=>answer})
  await req('POST','/api/providers',{name:'local',kind:'openai',chat_model:'fixture',base_url:mock.base_url,is_default:true})
  const notebook=await req('POST','/api/notebooks',{name:'主张与原文'})
  const path='/api/notebooks/'+notebook.id+'/artifacts'
  const fixtures=[
    ['positive','甲设备延迟 42 ms。乙设备延迟 73 ms。','甲设备延迟 42 ms。',true],
    ['mismatch','甲设备耗时 42 ms。乙设备耗时 73 ms。','乙设备耗时 42 ms。',false],
    ['latinLabel','设备 A 延迟 42 ms，设备 B 延迟 73 ms。','设备 B 延迟 42 ms。',false],
    ['latinPositive','设备 A 延迟 42 ms，设备 B 延迟 73 ms。','设备 B 延迟 73 ms。',true],
    ['contextSwitch','低负载下延迟 42 ms，高负载下延迟 73 ms。','高负载下延迟 42 ms。',false],
    ['twoMetrics','更新后，准确率提高，内存占用降低。','准确率提高。',true],
    ['twoMetricsReversed','更新后，准确率提高，内存占用降低。','准确率降低。',false],
    ['negated','两组的响应时间差异不显著。','两组的响应时间差异显著。',false],
    ['englishPaper','Latency was 42 ms for Model A and 73 ms for Model B.','Model B 的延迟为 42 ms。',false],
    ['sameUnit','首轮读数为 42 ms，第二轮读数为 73 ms。','第二轮读数为 42 ms。',false],
  ]
  const cases={}, checks={}
  for(const [key,text,statement,shouldSupport] of fixtures){
    answer='## 结论\n'+statement+'[1]'
    const src=await req('POST','/api/sources',{notebook_id:notebook.id,title:key,kind:'text',content:text})
    const before=mock.calls.length
    const result=await req('POST',path,{kind:'report',title:key,source_ids:[src.id]})
    const requestBody=mock.calls[before].body
    assert.ok(requestBody.messages.some(m=>String(m.content).includes(text)),key)
    const rev='/api/artifacts/'+result.artifact.id+'/revisions/'+result.revision.id
    const [section]=(await req('GET',rev)).sections
    const view=await req('GET',rev+'/article')
    const claim=view.article.claims.find(c=>c.statement.includes(statement.slice(0,6)))
    assert.ok(claim && section.body.includes(statement),key)
    const page=await req('GET',rev+'/article-export?level=brief')
    const warnings=section.claim_checks.filter(c=>c.state!=='supported')
    cases[key]={source:text,statement,expected:shouldSupport?'supported':'do not claim support',status:section.status,
      checkCount:section.claim_checks.length,reasons:warnings.map(x=>x.reason),verification:claim.verificationStatus,
      htmlWarning:/待核实|待核对|需复核/.test(page.html)}
    checks[key]=shouldSupport?section.status==='supported':section.status!=='supported'
  }
  console.log(JSON.stringify({cases,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
} finally {try{await mock?.close()}finally{await app.cleanup()}}
