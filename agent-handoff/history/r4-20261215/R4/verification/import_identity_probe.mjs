// Run from source root. Actual local Core, staged project PDF, simulated extractor output drift & local mock provider.
// node <path>/import_identity_probe.mjs [--strict]. No external requests.
import {randomUUID,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdir,writeFile,readFile} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
const {binary,root,startCore,mockProvider,waitForJob}=await import(pathToFileURL(resolve('tests/fixtures.mjs')))
const a='Figure 1. Same extracted caption.'
const b='Figure 1. Same extracted caption. OCR_B_ONLY'
const model=await mockProvider({reply:x=>x.messages.at(-1).content.includes("OCR_B_ONLY")?"DerivedFromB":"DerivedFromA"})
const app=await startCore()
try {
  const req=app.core.request.bind(app.core)
  const dir=join(app.dataDir,"import-staging")
  await mkdir(dir,{recursive:true})
  const bytes=await readFile(join(root,"agent-handoff/fixtures/same-text-bars-a.pdf"))
  const book=await req('POST','/api/notebooks',{name:'R4 import probe'})
  await req('POST','/api/providers',{name:'Local fixture',kind:'openai',base_url:model.base_url,chat_model:'fixture',embedding_model:'mock',is_default:true})
  const tr=await req('POST','/api/transformations',{name:'R4 provenance',prompt:'Echo the page label.'})
  async function publish(text,embed,trOn=true) {
    let asset=randomUUID()+'.pdf'
    await writeFile(join(dir,asset),bytes)
    const [job]=await req('POST','/api/source-imports',{items:[{kind:'file',asset,name:'copy.pdf'}],notebook_ids:[book.id],transformation_ids:trOn?[tr.id]:[],embed})
    assert.equal(job.phase,'extract')
    return await waitForJob(req,await req('POST','/api/source-imports/'+job.id+'/file',{pages:[{page:1,text}]}))
  }
  let first=await publish(a,false,false)
  assert.equal(first.status,'completed',first.error)
  const rows=[]
  for(const [name,text,embed] of [['identical',a,false],['drift, embed=true',b,true],['drift, embed=false',b,false]]){
    const before=model.calls.length
    const r=await publish(text,embed)
    const d=await req('GET','/api/sources/'+first.source_id)
    const insights=await req('GET','/api/notebooks/'+book.id+'/sources/'+first.source_id+'/insights')
    const query=await req('POST','/api/search',{query:'DerivedFromB',mode:'text',notebook_ids:[book.id],explain:true})
    const seen=insights.map(x=>x.content)
    rows.push({name,status:r.status,error:r.error,created:r.result?.created,same_id:r.source_id===first.source_id,
       provider_calls:model.calls.slice(before).map(x=>x.path),stored_text:d.content,visible_insights:seen,
       derived_B_search_result_types:query.results.map(x=>x.kind),
       mismatch:!d.content.includes("OCR_B_ONLY") && seen.includes("DerivedFromB")})
  }
  const sha=x=>createHash('sha256').update(x).digest('hex')
  console.log(JSON.stringify({node:process.version,platform:process.platform,binary_sha256:sha(await readFile(binary)),fixture_sha256:sha(bytes),a,b,rows},null,2))
  if(process.argv.includes('--strict')) assert.equal(rows.some(r=>r.mismatch),false,'Wrong-version insight published')
} finally {await app.cleanup();await model.close()}
