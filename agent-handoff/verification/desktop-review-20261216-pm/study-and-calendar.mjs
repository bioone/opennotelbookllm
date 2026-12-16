// Only submitted-at is fixed directly, within this disposable fixture; all actions go through the core.
import {startCore,mockProvider} from '../../../tests/fixtures.mjs'
import {publishedStudioJob} from '../../../tests/studio-learning-jobs.mjs'
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
import path from 'node:path'
if(process.env.ON_CORE_BIN)throw Error('Use freshness-checked core')
const temp=await startCore()
let mock,db,second
try{
  const req=temp.core.request.bind(temp.core)
  const book=await req('POST','/api/notebooks',{name:'学习判断'})
  const base='/api/notebooks/'+book.id
  const goals=base+'/learning-objectives'
  const quote='甲站在干燥条件下的延迟是 80 ms。'
  const alt='请给出甲站干燥时的延迟读数。'
  const question='干燥条件下甲站延迟多少毫秒？'
  let requestedQuote,prompt
  mock=await mockProvider({reply:body=>{
    const excerpt=JSON.parse(body.messages.at(-1).content).evidence.find(s=>s.excerpt.includes(requestedQuote))
    assert.ok(excerpt)
    const citations=[{ref:excerpt.ref,quote:requestedQuote}]
    return JSON.stringify({questions:[
      {kind:'single_choice',prompt,options:['80 ms','60 ms','40 ms'],correct_option_indexes:[0],explanation:'甲站为 80 ms。',hint:'看甲站。',citations},
      {kind:'multiple_choice',prompt:'资料描述哪些条件？',options:['甲站','干燥','丙站'],correct_option_indexes:[0,1],explanation:'甲站和干燥。',hint:'读资料。',citations},
      {kind:'fill_blank',prompt:'填写甲站延时的毫秒数。',options:[],accepted_answers:['80'],explanation:'原文 80。',hint:'看延时。',citations},
    ]})
  }})
  const model=await req('POST','/api/providers',{name:'loopback',kind:'openai',base_url:mock.base_url,chat_model:'fixture',is_default:true})
  const source=await req('POST','/api/sources',{notebook_id:book.id,title:'唯一测量',content:quote+'此条为同一份记录。',kind:'text'})
  db=new DatabaseSync(path.join(temp.dataDir,'notebook.sqlite3'),{timeout:5000})
  async function solve(title,wording,excerpt,hours){
    prompt=wording;requestedQuote=excerpt
    const quiz=await publishedStudioJob(req,base+'/quizzes',{title,source_ids:[source.id],kinds:['single_choice','multiple_choice','fill_blank'],question_count:3,provider_id:model.id},'quiz',1)
    const qbase=base+'/quizzes/'+quiz.id+'/attempts'
    const attempt=await req('POST',qbase,{})
    const q=attempt.questions.find(q=>q.kind==='single_choice')
    const result=await req('POST',qbase+'/'+attempt.id+'/submit',{base_version:attempt.version,answers:[{question_id:q.id,selected_ids:[q.options[0].id]}]})
    assert.equal(result.result.correct,1)
    const when=new Date(Date.parse('2026-12-01T00:00:00Z')+hours*3600000).toISOString()
    db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(when,attempt.id)
    return {attempt_id:attempt.id,question_ids:[q.id]}
  }
  const first=await solve('原题',question,quote,0)
  const variants={}
  for(const [k,e] of Object.entries({same:quote,without_period:quote.slice(0,-1),within_same_sentence:quote.slice(0,-1)+'。此条为同一份记录。'})){
    const b=await solve(k,alt,e,25)
    const goal=await req('POST',goals,{title:'检查同一读数 '+k})
    for(const x of [first,b])await req('POST',goals+'/'+goal.id+'/evidence',x)
    const details=await req('GET',goals+'/'+goal.id)
    assert.equal(details.evidence.length,2)
    const v=details.state_v2
    variants[k]={excerpt:e,promotion:v.promotion.state,transfer:v.dimensions.find(x=>x.dimension==='transfer').trusted_count,
      contextChanged:v.promotion.pair?.context_changed,reason:v.promotion.reason}
  }
  const calendarBook=await req('POST','/api/notebooks',{name:'独立日程样本'})
  const cbase='/api/notebooks/'+calendarBook.id
  const root=cbase+'/learning-objectives'
  const goal=await req('POST',root,{title:'演示复习'})
  const queue=cbase+'/review-queue'
  const day=new Date(Date.now()+8*3600000).toISOString().slice(0,10)
  async function inspect(request) {
    const plan=await request('GET',cbase+'/learning-plan/'+day+'/480')
    const q=(await request('GET',queue)).items[0]
    const cal=await request('GET',queue+'/export')
    return {due:q.due,skipped:q.skipped,override:q.override,planDue:plan.due_count,ics:cal.item_count,exported:cal.content.includes(goal.id)}
  }
  const fresh=await inspect(req)
  await req('POST',queue+'/'+goal.id+'/skip',{})
  const skipped=await inspect(req)
  db.close();db=null
  await temp.core.stop()
  second=await startCore(temp.dataDir)
  const read=second.core.request.bind(second.core)
  const restarted=await inspect(read)
  await read('POST',queue+'/'+goal.id+'/defer',{until_ms:Date.now()+48*3600000})
  const deferred=await inspect(read)
  await read('PATCH',root+'/'+goal.id,{base_revision:1,title:'完全不同的新版学习目标'})
  const changedGoal=await inspect(read)
  const noPromotion=x=>x.promotion!=='demonstrated' && x.transfer===0
  const checks={
    same_control:noPromotion(variants.same),
    punctuation_not_transfer:noPromotion(variants.without_period),
    extended_quote_not_transfer:noPromotion(variants.within_same_sentence),
    before_skip_control:fresh.ics===1 && fresh.planDue===1,
    plan_skip_control:skipped.skipped && skipped.planDue===0 && restarted.skipped && restarted.planDue===0,
    calendar_uses_same_skip:!skipped.exported && !restarted.exported,
    defer_control:!deferred.exported && deferred.planDue===0,
  }
  console.log(JSON.stringify({variants,fresh,skipped,restarted,deferred,changedGoal,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
}finally{
  db?.close()
  try{await second?.cleanup()}finally{try{await mock?.close()}finally{await temp.cleanup()}}
}
