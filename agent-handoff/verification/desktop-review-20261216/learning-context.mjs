// Controlled timeline, same concept/answer. We change only submitted-at on our disposable fixture.
import {startCore,mockProvider} from '../../../tests/fixtures.mjs'
import {publishedStudioJob} from '../../../tests/studio-learning-jobs.mjs'
import {DatabaseSync} from 'node:sqlite'
import path from 'node:path'
import assert from 'node:assert/strict'

if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core')
const quote='甲站在干燥条件下的延迟为 80 ms。'
const original='甲站在干燥条件下的延迟是多少？'
const reworded='干燥时，甲站记录到了多长的延迟？'
const app=await startCore()
let mock,db
try{
  let prompt
  const req=app.core.request.bind(app.core)
  mock=await mockProvider({reply:body=>{
    const item=JSON.parse(body.messages.at(-1).content).evidence.find(e=>e.excerpt.includes(quote))
    assert.ok(item)
    const citations=[{ref:item.ref,quote}]
    return JSON.stringify({questions:[
      {kind:'single_choice',prompt,options:['80 ms','120 ms','160 ms'],correct_option_indexes:[0],hint:'看记录。',explanation:'甲站记录为 80 ms。',citations},
      {kind:'multiple_choice',prompt:'材料描述了哪些属性？',options:['甲站','干燥','乙站'],correct_option_indexes:[0,1],hint:'看测量环境。',explanation:'甲站和干燥条件。',citations},
      {kind:'fill_blank',prompt:'用数字写出甲站读数，单位为毫秒。',options:[],accepted_answers:['80'],hint:'核对甲站。',explanation:'干燥读数为 80。',citations},
    ]})
  }})
  const model=await req('POST','/api/providers',{name:'loopback',kind:'openai',chat_model:'fixture',base_url:mock.base_url,is_default:true})
  const book=await req('POST','/api/notebooks',{name:'同题换一种表述'})
  const base='/api/notebooks/'+book.id
  const add=(title,content)=>req('POST','/api/sources',{notebook_id:book.id,title,content,kind:'text'})
  const first=await add('现场记录',quote+'档案整理人甲。')
  const second=await add('同一测量的转录件',quote+'这份文本转录了同一条甲站记录。')
  assert.notEqual(first.id,second.id)
  db=new DatabaseSync(path.join(app.dataDir,'notebook.sqlite3'),{timeout:5000})
  async function single(title,source,p,hours) {
    prompt=p
    const quiz=await publishedStudioJob(req,base+'/quizzes',{title,source_ids:[source.id],
      kinds:['single_choice','multiple_choice','fill_blank'],question_count:3,provider_id:model.id},'quiz',1)
    const route=base+'/quizzes/'+quiz.id+'/attempts'
    const started=await req('POST',route,{})
    const q=started.questions.find(i=>i.kind==='single_choice')
    assert.equal(q.prompt,p)
    const result=await req('POST',route+'/'+started.id+'/submit',{base_version:started.version,
      answers:[{question_id:q.id,selected_ids:[q.options[0].id]}]})
    assert.equal(result.result.correct,1)
    const time=new Date(Date.parse('2026-12-01T00:00:00Z')+hours*3600000).toISOString()
    db.prepare('UPDATE quiz_attempts SET updated_at=? WHERE id=?').run(time,started.id)
    return {attempt_id:started.id,question_ids:[q.id]}
  }
  const a=await single('原题',first,original,0)
  const same=await single('原题重发',first,original,25)
  const alt=await single('改写',first,reworded,25)
  const duplicate=await single('转录件',second,original,25)
  const both=await single('同题与转录件',second,reworded,25)
  const results={}
  for(const [k,b] of Object.entries({same,alt,duplicate,both})){
    const goal=await req('POST',base+'/learning-objectives',{title:'判断干燥延时 '+k})
    const go=base+'/learning-objectives/'+goal.id
    for(const attempt of [a,b])await req('POST',go+'/evidence',attempt)
    const detail=await req('GET',go)
    assert.equal(detail.evidence.length,2)
    assert.ok(detail.evidence.every(e=>e.kind==='independent'))
    const state=detail.state_v2
    results[k]={promotion:state.promotion.state,dimensions:Object.fromEntries(state.dimensions.map(x=>[x.dimension,x.trusted_count])),
      held:state.promotion.held, reason:state.promotion.reason}
  }
  const checks={
    exact_control:results.same.promotion==='developing' && results.same.dimensions.transfer===0,
    paraphrase_not_mastery:results.alt.promotion!=='demonstrated',
    duplicated_source_not_transfer:results.duplicate.dimensions.transfer===0,
    no_transfer_for_reworded_copy:results.both.promotion!=='demonstrated' && results.both.dimensions.transfer===0,
  }
  console.log(JSON.stringify({quote,original,reworded,gapHours:25,results,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean))process.exitCode=1
}finally{db?.close();try{await mock?.close()}finally{await app.cleanup()}}
