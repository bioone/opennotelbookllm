// 在项目根目录用 node /path/to/report-podcast-probes.mjs [--enforce] 运行。
// 只用 tests/fixtures.mjs 的临时工作区和合成回环模型。无生产文件写入。
// 默认模式记录诊断；--enforce 按提案验收，任一关键反例出现时返回 1。
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {readFile} from 'node:fs/promises'
import {randomUUID,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
const root = resolve(process.env.ON_PROJECT_ROOT || '.')
const project = rel => pathToFileURL(resolve(root,rel))
const {startCore,mockProvider,waitForJob,binary} = await import(project('tests/fixtures.mjs'))
const {wav} = await import(project('tests/audio-fixtures.mjs'))
const sample='本实验测得延迟 42 ms。只测了一台设备，不能外推。'
const lines=['本实验测量延迟。','这次延迟为四十二毫秒。','这是一台设备上的观察。'].map((text,i)=>({text, speaker_id:i===1?'speaker-researcher':'speaker-host', evidence_excerpt:i===2?'只测了一台设备':'延迟 42 ms'}))
const badReport='## 结论\n本实验测得延迟 98765 ms。[1] 所有设备均满足此标准。\n\n来源：\n测试台 A\n\n## 局限\n只测了一台设备，不能外推。[1]'
async function exercise(action){
  const app=await startCore()
  const request=app.core.request.bind(app.core)
  let submitted=false, unlinked=false, calls=0, later=0
  const book=await request('POST','/api/notebooks',{name:'验证笔记本'})
  const base='/api/notebooks/'+book.id
  const source=await request('POST','/api/sources',{notebook_id:book.id,kind:'text',title:'设备 A',content:sample})
  const unlink=async()=>{await request('DELETE',base+'/sources/'+source.id);unlinked=true}
  const provider=await mockProvider({
    reply:async body=>{
      const s=body.messages[0].content
      if(s.startsWith('你是播客台词编辑'))return JSON.stringify({lines})
      if(s.startsWith('你是播客提纲编辑'))return '## 提纲\n延迟评估与适用条件。'
      return badReport
    },
    speechAudio:async body=>{
      assert.ok(lines.some(l=>l.text===body.input))
      ++calls
      if(unlinked)++later
      if(action==='during' && !submitted){submitted=true;await unlink()}
      return wav(48000,24000,350+calls*100)
    }
  })
  try{
    await request('POST','/api/providers',{name:'R4 mock',kind:'openai',base_url:provider.base_url,chat_model:'fixture-chat',is_default:true,api_key:'test-only'})
    if(action==='report'){
      const route=base+'/artifacts'
      const payload={background:true,client_request_id:randomUUID(),source_ids:[source.id],kind:'report'}
      const ack=await request('POST',route,payload)
      const ji='/api/jobs/'+ack.job_id
      const job=await waitForJob(request,await request('GET',ji))
      const usage=await request('GET',ji+'/usage')
      const req=provider.calls.find(c=>c.path.endsWith('/chat/completions')).body
      assert.ok(req.messages.at(-1).content.includes(sample))
      const report=job.status==='completed'?await request('GET','/api/artifacts/'+job.result.artifact_id+'/revisions/'+job.result.revision_id):null
      let overBudget=null
      const long=await request('POST','/api/sources',{notebook_id:book.id,kind:'text',title:'长文','content':('长段落。'.repeat(13000))})
      const before=provider.calls.length
      try{
        const out=await request('POST',route,{...payload,source_ids:[long.id],client_request_id:randomUUID()})
        overBudget=(await waitForJob(request,await request('GET','/api/jobs/'+out.job_id))).status
      }catch(err){overBudget={status:err.status,message:err.message}}
      return {status:job.status,source:sample,response:badReport,defaultUsesSummary:req.messages.at(-1).content.includes('准确的中文摘要'),
        requestLimit:req.max_completion_tokens??req.max_tokens??null,ledgerLimit:usage.requests[0]?.output_limit,
        sections:report?.sections.map(s=>({heading:s.heading,body:s.body,status:s.status,links:s.evidence.length})),longInput:{chars:52000,outcome:overBudget,providerCalls:provider.calls.length-before}}
    }
    const episode=await request('POST',base+'/podcasts',{title:'延迟',briefing:'请核对延迟。',speaker_ids:['speaker-host','speaker-researcher'],source_ids:[source.id]})
    const p=base+'/podcasts/'+episode.id
    const script=await waitForJob(request,await request('POST',p+'/speak',{}))
    assert.equal(script.status,'completed')
    const ready=await request('GET',p)
    assert.equal(ready.lines.length,3)
    assert.equal(ready.scope_stale,false)
    if(action==='before')await unlink()
    let status,usageCount
    try{
      const voice=await waitForJob(request,await request('POST',p+'/voice',{}))
      status=voice.status
      usageCount=(await request('GET','/api/jobs/'+voice.id+'/usage')).request_count
    }catch(err){if(err.status!==409)throw err;status='409'}
    const db=new DatabaseSync(resolve(app.dataDir,'notebook.sqlite3'),{readOnly:true})
    let published
    try{published=db.prepare('SELECT status, length(audio_name)>0 AS audio, EXISTS(SELECT 1 FROM podcast_audio_timeline t WHERE t.episode_id=p.id) AS timeline FROM podcast_episodes p WHERE p.id=?').get(episode.id)}finally{db.close()}
    const after=await request('GET',p)
    return {status,unlinked,calls,callsAfterUnlink:later,usageCount,dbBeforeDetail:published,detail:{scopeStale:after.scope_stale,status:after.status,timeline:!!after.timeline_id}}
  }finally{await provider.close();await app.cleanup()}
}
const output={mode:'production_http_mock',platform:process.platform,arch:process.arch,node:process.version,coreSha256:createHash('sha256').update(await readFile(binary)).digest('hex')}
for(const c of ['report','control','before','during'])output[c]=await exercise(c)
const {control,before,during,report}=output
const checks={
  control:control.calls===3 && control.status==='completed' && control.dbBeforeDetail.timeline===1,
  preRevoked:before.calls===0 && before.status==='409' && before.dbBeforeDetail.timeline===0,
  duringDispatch:during.unlinked && during.calls===1 && during.callsAfterUnlink===0,
  duringPublish:during.unlinked && during.status!=='completed' && during.dbBeforeDetail.timeline===0,
  noContradictionSupport:!report.sections?.some(s=>s.body.includes('98765') && s.status==='supported'),
  noSilentTruncation:report.status!=='completed'||report.sections?.some(s=>s.heading==='局限' && s.body.includes('不能外推')),
  outputBound:report.requestLimit>0 && report.requestLimit===report.ledgerLimit
}
console.log(JSON.stringify({...output,proposedChecks:checks},null,2))
if(process.argv.includes('--enforce')&&!Object.values(checks).every(Boolean))process.exitCode=1
