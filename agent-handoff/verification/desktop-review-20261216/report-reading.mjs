// Counterexamples on synthetic data. Use a real disposable core, not a user workspace.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mockProvider, startCore} from '../../../tests/fixtures.mjs'
if(process.env.ON_CORE_BIN) throw Error('Unset ON_CORE_BIN to keep the freshness check.')
const data = '甲设备延迟 42 ms。乙设备延迟 73 ms。实验未发现缓存能提高准确率。只测了两台设备，不能外推。'
const rows={
  correct:'甲设备延迟 42 ms。[1]',
  wrongNumber:'甲设备延迟 98765 ms。[1]',
  wrongDevice:'乙设备延迟 42 ms。[1]',
  reversedFinding:'实验发现缓存能提高准确率。[1]',
  careful:'实验未发现缓存能提高准确率。[1]',
}
const extra='## 局限\n只测了两台设备，不能外推。[1]'
const sha=x=>createHash('sha256').update(x).digest('hex')
const app=await startCore()
let mock
try {
  let answer
  mock=await mockProvider({reply:()=>answer})
  const req=app.core.request.bind(app.core)
  await req('POST','/api/providers',{name:'loopback',kind:'openai',base_url:mock.base_url,chat_model:'fixture',is_default:true})
  const book=await req('POST','/api/notebooks',{name:'证据一致性'})
  const path='/api/notebooks/'+book.id
  const source=await req('POST','/api/sources',{notebook_id:book.id,title:'延时实测',content:data,kind:'text'})
  const results={}
  const words=/待核对|需要核对|需复核|不符|未经核实|待复核|不支持|无法核对|不能确认/
  for(const [name,claim] of Object.entries(rows)) {
    answer='## 结论\n'+claim+'\n\n'+extra
    const res=await req('POST',path+'/artifacts',{kind:'report',title:name,source_ids:[source.id]})
    const call=mock.calls.at(-1)
    assert.ok(JSON.stringify(call.body.messages).includes(data),'model must see the source in full')
    const reportPath='/api/artifacts/'+res.artifact.id+'/revisions/'+res.revision.id
    const detail=await req('GET',reportPath)
    const section=detail.sections.find(s=>s.heading==='结论')
    assert.ok(section?.body.includes(claim.slice(0,5)))
    const before=mock.calls.length
    const view=await req('GET',reportPath+'/article')
    const item=view.article.claims.find(c=>c.statement.includes(claim.slice(0,5)))
    assert.ok(item,'the tested statement must be present in the reading view')
    const html=[]
    for(const level of ['brief','core','deep']) {
      const out=await req('GET',reportPath+'/article-export?level='+level)
      const article=out.html.match(/<article class="claim"[^>]*>[\s\S]*?<\/article>/g)?.find(x=>x.includes(claim.slice(0,5)))
      const prose=out.html.replace(/<style[\s\S]*?<\/style>/g,'').replace(/<[^>]+>/g,' ').replace(/\b(brief|core|deep)\b/g,'LEVEL').replace(/\s+/g,' ').trim()
      html.push({level, warning:words.test(article||''),visible:!!article,digest:sha(prose)})
    }
    results[name]={claim,status:section.status,checks:section.claim_checks.map(c=>({state:c.state,reason:c.reason,
      resolved:c.citation_resolved,fact_supported:c.fact_supported})),type:item.type,qualification:item.qualification,
      anchorCount:item.evidenceIds.length,articleValidation:view.validation.ok,
      warningInEveryExport:html.every(x=>x.visible && x.warning), visibleEverywhere:html.every(x=>x.visible),
      sameSections:JSON.stringify(view.levels.brief)===JSON.stringify(view.levels.deep),
      distinctExportTextsIgnoringLevelLabel:new Set(html.map(x=>x.digest)).size,extraCalls:mock.calls.length-before}
  }
  const original=results.correct, wrong=results.wrongNumber
  const checks={
    correct_control:original.status==='supported' && original.anchorCount>0,
    wrong_number_control:wrong.status==='needs_review' && wrong.checks.some(c=>!c.fact_supported),
    rendering_control:Object.values(results).every(r=>r.extraCalls===0 && r.visibleEverywhere),
    keep_downgrade_in_reading_view:wrong.type!=='reported' || words.test(wrong.qualification),
    keep_downgrade_in_static_export:wrong.warningInEveryExport,
    no_cross_device_support:results.wrongDevice.status!=='supported',
    no_reversed_finding_support:results.reversedFinding.status!=='supported',
  }
  console.log(JSON.stringify({source:data,results,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
}finally{try {await mock?.close()} finally {await app.cleanup()}}
