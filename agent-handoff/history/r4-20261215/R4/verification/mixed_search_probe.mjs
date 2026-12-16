// Run in the source directory, after building the Rust Core. 4k chunks, 1 unrelated note, 64-dim local mock.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
const {startCore,mockProvider}=await import(pathToFileURL(resolve('tests/fixtures.mjs')))
const app=await startCore(), req=app.core.request.bind(app.core)
const model=await mockProvider({embedding:t=>Array.from({length:64},(_,i)=>i===0?(t.includes('drift')?1:0):i===1?(t.includes('drift')?0:1):0)})
const out={node:process.version,platform:process.platform,queries:[]}
try{
  const book=await req('POST','/api/notebooks',{name:'R4'})
  await req('POST','/api/providers',{name:'Mock',kind:'openai',base_url:model.base_url,chat_model:'fixture',embedding_model:'mock-64',is_default:true})
  for(let j=0;j<20;j++){
    await req('POST','/api/sources',{notebook_id:book.id,title:'Volume '+j,kind:'pdf',pages:Array.from({length:200},(_,i)=>({page:i+1,text:'tag'+j+'_'+i+' drift calibration. '+('A short measurement phrase. '.repeat(10))}))})
  }
  const search=(args={})=>req('POST','/api/search',{query:'drift',explain:true,mode:'text',limit:10,...args})
  let p
  for(let i=0;i<100;i++){
    p=await search()
    if(p.receipt.lexical.scored_from_index)break
    await delay(100)
  }
  assert.equal(p.receipt.lexical.scored_from_index,true)
  async function sample(name,args={}){
    const start=model.calls.length
    const r={name,times_ms:[],tok_us:[],read_us:[]}
    for(let i=0;i<5;i++){
      const now=performance.now(), q=await search(args)
      r.times_ms.push(+((performance.now()-now).toFixed(3)))
      r.mode=q.mode
      r.rows_read=q.receipt.rows_read
      r.sql=q.receipt.sql
      r.lexical=q.receipt.lexical
      r.tok_us.push(q.receipt.elapsed_us.bm25?.doc_tokenize_us??null)
      r.read_us.push(q.receipt.elapsed_us.read)
      r.total=q.total_count
    }
    r.provider_calls=model.calls.length-start
    r.median_ms=r.times_ms.slice().sort((a,b)=>a-b)[2]
    out.queries.push(r)
  }
  await sample('default before note')
  await sample('selected same sources',{notebook_ids:[book.id]})
  await req('POST','/api/notes',{notebook_id:book.id,title:'Private note',content:'Unrelated evidence.'})
  await search()
  await sample('default after note')
  await sample('explicit source only',{kinds:['source']})
  const t=performance.now(),calls=model.calls.length
  let j=await req('POST','/api/search/index',{})
  for(let k=0;k<3000 && ['queued','running'].includes(j.status);k++){
    await delay(50)
    j=await req('GET','/api/jobs/'+j.id)
  }
  out.embedding={status:j.status,result:j.result,calls:model.calls.length-calls,ms:+((performance.now()-t).toFixed(3))}
  assert.equal(j.status,'completed',j.error)
  await sample('vector',{mode:'vector'})
  await sample('hybrid',{mode:'hybrid'})
  console.log(JSON.stringify(out,null,2))
}finally{await app.cleanup();await model.close()}
