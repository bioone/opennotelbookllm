// Observe the complete two-arm workflow including a revision change and the second arm.
// Only synthetic documents enter these short-lived, local workspaces.
import assert from 'node:assert/strict'
import {startCore,mockProvider} from '../../../tests/fixtures.mjs'
if(process.env.ON_CORE_BIN)throw Error('Use the freshness-checked core')
const source='甲设备延迟 42 ms。只测了一台设备，不能外推。'
const sampleTag='LOCALSAMPLEONLY'
async function exercise(mode){
  const tmp=await startCore()
  let mock
  try{
    const req=tmp.core.request.bind(tmp.core)
    const book=await req('POST','/api/notebooks',{name:'风格对照'})
    const base='/api/notebooks/'+book.id
    const primary=await req('POST','/api/sources',{notebook_id:book.id,title:'实测记录',content:source,kind:'text'})
    let reviewing=false,turn=0,ack=false,mutate
    mock=await mockProvider({reply:async body=>{
      if(!reviewing)return '## 实验结果\n甲设备延迟 42 ms。[1] 只测了一台设备，不能外推。'
      turn++
      if(mutate && (mode==='withdrawLate'?turn===2:turn===1)){
        await mutate()
        ack=true
      }
      const value=mode==='bothWrong'||(mode==='adjustedWrong'&&turn===2)?'98765':'42'
      return (turn===1?'':'实测表明，')+'甲设备延迟 '+value+' ms。[1] 只测了一台设备，不能外推。'
    }})
    await req('POST','/api/providers',{name:'loopback',kind:'openai',base_url:mock.base_url,chat_model:'fixture',is_default:true})
    const report=await req('POST',base+'/artifacts',{kind:'report',title:'研究报告',purpose:'brief',source_ids:[primary.id]})
    const target=report.sections[0]
    const work=async (name,content)=>{
      const n=await req('POST','/api/notes',{notebook_id:book.id,title:name,content})
      await req('POST',base+'/style-genre',{work_id:n.id,genre:'brief'})
      return n.id
    }
    for(const id of ['甲','乙','丙']){
      const work_id=await work(id,'关于'+id+'的一份简报。')
      await req('POST',base+'/edit-signals',{work_id,intent:'preference',slot:'opening',action:'lead_with_conclusion'})
    }
    const work_id=await work('样稿',sampleTag+' 我写简报时通常先说结果，然后给出事实边界。')
    const rev=(await req('GET','/api/notes/'+work_id+'/revisions')).revisions[0]
    const sample=await req('POST',base+'/writing-samples',{work_id,revision_id:rev.id,declared:true})
    assert.ok(sample.trusted)
    const {rules}=await req('GET',base+'/style-rules?genre=brief')
    const rule=rules.find(x=>x.action==='lead_with_conclusion')
    await req('POST',base+'/style-rules/'+rule.id+'/decision',{decision:'accept'})
    if(mode.startsWith('withdraw'))mutate=()=>req('DELETE',base+'/writing-samples/'+sample.sample.id)
    if(mode==='unlink')mutate=()=>req('DELETE',base+'/sources/'+primary.id)
    if(mode==='edit')mutate=()=>req('PATCH','/api/artifacts/'+report.artifact.id+'/sections/'+target.id,
      {base_revision_id:report.revision.id,heading:target.heading,body:'新版修订。'+target.body,intent:'user_edit'})
    const usage=async()=>(await req('GET',base+'/usage')).request_count
    const before=await usage(),i=mock.calls.length
    reviewing=true
    let value
    try{
      value=await req('POST',base+'/style-reviews',{artifact_id:report.artifact.id,revision_id:report.revision.id,
        section_id:target.id,genre:'brief',include_examples:true})
    }catch(e){
      if(!e.status)throw e
      value={error:e.code,http:e.status}
    }
    const reviewCount=(await req('GET',base+'/style-reviews')).reviews.length
    const calls=mock.calls.slice(i)
    return {mutated:ack,calls:calls.length,samplePerArm:calls.map(c=>JSON.stringify(c.body.messages).includes(sampleTag)),
      counted:(await usage())-before,saved:reviewCount,returned:!!value.review_id,http:value.http,
      equivalent:value.rigor?.equivalent,verifiedClaims:value.rigor?.claims,
      displaysWrongNumber:value.drafts?.some(d=>d.body.includes('98765'))}
  }finally{try{await mock?.close()}finally{await tmp.cleanup()}}
}
const rows={}
for(const mode of ['normal','adjustedWrong','bothWrong','withdrawEarly','withdrawLate','unlink','edit'])rows[mode]=await exercise(mode)
const blocked=r=>r.saved===0 && !r.returned && [400,409,422].includes(r.http)
const checks={
  normal_control:rows.normal.saved===1 && rows.normal.equivalent && rows.normal.calls===2,
  changed_number_control:blocked(rows.adjustedWrong),
  early_withdrawal_control:rows.withdrawEarly.mutated && blocked(rows.withdrawEarly) && rows.withdrawEarly.calls===1,
  meter_control:Object.values(rows).every(r=>r.counted===r.calls),
  both_drafts_must_match_original:blocked(rows.bothWrong),
  late_withdrawal_not_published:rows.withdrawLate.mutated && blocked(rows.withdrawLate),
  unlink_prevents_next_call:rows.unlink.mutated && rows.unlink.calls===1 && blocked(rows.unlink),
}
console.log(JSON.stringify({rows,checks},null,2))
if(process.argv.includes('--check') && !Object.values(checks).every(Boolean))process.exitCode=1
