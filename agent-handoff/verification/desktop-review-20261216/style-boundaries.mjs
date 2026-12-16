// Writing rules: positive control, budget exhausted, withdraw sample during the first call, delete book.
// Synthetic text + loopback provider. DB handle is opened read-only only in the disposable workspace.
import {startCore,mockProvider} from '../../../tests/fixtures.mjs'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import path from 'node:path'

if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core')
const app=await startCore()
let mock
try {
  const req=app.core.request.bind(app.core)
  const book=await req('POST','/api/notebooks',{name:'文风核实'})
  const base='/api/notebooks/'+book.id
  const tag='DRAFTMARKER'
  const sampleTag='AUTHORTESTONLY'
  const statement=tag+' 实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。'
  let withdraw,firstAck=false
  mock=await mockProvider({reply:async body=>{
    if(!JSON.stringify(body.messages).includes('只重写'))return '## 判断\n'+statement
    if(withdraw){
      const invoke=withdraw
      withdraw=null
      await invoke()
      firstAck=true
    }
    return (JSON.stringify(body.messages).includes('lead_with_conclusion')?'先给判断。':'')+statement
  }})
  await req('POST','/api/providers',{name:'loopback',kind:'openai',chat_model:'fixture',base_url:mock.base_url,is_default:true})
  const src=await req('POST','/api/sources',{notebook_id:book.id,title:'样本资料',kind:'text',content:'实验测得延迟 42 ms。只测了一台设备，不能外推。'})
  const generate=()=>req('POST',base+'/artifacts',{kind:'report',title:'记录',source_ids:[src.id]})
  const report=await generate()
  const draft={artifact_id:report.artifact.id,revision_id:report.revision.id,section_id:report.sections[0].id,genre:'brief'}
  const note=(title,content)=>req('POST','/api/notes',{notebook_id:book.id,title,content})
  const genre=work_id=>req('POST',base+'/style-genre',{work_id,genre:'brief'})
  for(const label of ['甲','乙','丙']){
    const n=await note(label,label+'站的演示笔记，仅用作本次临时试验。')
    await req('POST',base+'/edit-signals',{work_id:n.id,intent:'preference',slot:'opening',action:'lead_with_conclusion'})
    await genre(n.id)
  }
  const {rules}=await req('GET',base+'/style-rules?genre=brief')
  const rule=rules.find(r=>r.action==='lead_with_conclusion')
  assert.equal(rule.state,'needs_confirmation')
  await req('POST',base+'/style-rules/'+rule.id+'/decision',{decision:'accept'})
  const work=await note('风格样本',sampleTag+' 我写项目简报时习惯先讲结果，然后用具体例子表达判断。')
  await genre(work.id)
  const rev=(await req('GET','/api/notes/'+work.id+'/revisions')).revisions[0]
  const admission=await req('POST',base+'/writing-samples',{work_id:work.id,revision_id:rev.id,declared:true})
  assert.ok(admission.trusted)
  const sample=base+'/writing-samples/'+admission.sample.id
  const total=async()=>(await req('GET',base+'/usage')).request_count
  const attempt=async run=>{
    try{return await run()}catch(e){if(!e.status)throw e;return {error:e.code,http:e.status}}
  }
  async function compare(include_examples){
    const before=await total()
    const calls=mock.calls.length
    const out=await attempt(()=>req('POST',base+'/style-reviews',{...draft,include_examples}))
    const dispatches=mock.calls.slice(calls)
    return {saved:Boolean(out.review_id),http:out.http,error:out.error,actual:dispatches.length,ledgerDelta:(await total())-before,
      containsSample:dispatches.map(call=>JSON.stringify(call.body.messages).includes(sampleTag))}
  }
  const normal=await compare(true)
  const privateOnly=await compare(false)
  await req('PATCH',base+'/usage',{request_limit:0})
  const before=mock.calls.length
  const denied=await attempt(generate)
  const capControl={http:denied.http,error:denied.error,calls:mock.calls.length-before}
  const budget=await compare(false)
  await req('PATCH',base+'/usage',{request_limit:null})
  withdraw=()=>req('DELETE',sample)
  const during=await compare(true)
  const after=await compare(true)
  const readSettings=()=>{
    const db=new DatabaseSync(path.join(app.dataDir,'notebook.sqlite3'),{readOnly:true})
    try{
      const rows=db.prepare('SELECT key,value FROM app_settings WHERE instr(key,?)>0 ORDER BY key').all(book.id)
      return {prefixes:rows.map(r=>r.key.split(':')[0]),savedDraftStillPresent:rows.some(r=>r.value.includes(tag))}
    }finally{db.close()}
  }
  const existing=readSettings()
  await req('DELETE',base)
  const removed=readSettings()
  const checks={
    review_control:normal.saved && normal.actual===2 && !normal.containsSample[0] && normal.containsSample[1],
    private_control:privateOnly.saved && !privateOnly.containsSample.includes(true),
    cap_control:capControl.http===409 && capControl.calls===0,
    ledger_matches:normal.actual===2 && normal.ledgerDelta===2,
    enforce_cap:!budget.saved && budget.actual===0 && budget.http===409,
    withdrawal_control:firstAck && !after.containsSample.includes(true),
    no_use_after_withdrawal:firstAck && !during.containsSample.includes(true),
    no_orphaned_drafts:existing.savedDraftStillPresent && !removed.savedDraftStillPresent,
  }
  console.log(JSON.stringify({normal,privateOnly,capControl,budget,firstAck,during,after,existing,removed,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
}finally{
  try{await mock?.close()}finally{await app.cleanup()}
}
