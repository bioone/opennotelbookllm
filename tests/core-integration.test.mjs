import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { createServer } from 'node:http'
import { startCore, mockProvider } from './fixtures.mjs'
import './migrations/workspace-v51.mjs'
import './migrations/studio-ledger.mjs'
import './studio-jobs.mjs'

test('saved model credentials are scoped to a provider type and base URL', { timeout: 20_000 }, async () => {
  const app = await startCore()
  const seen = []
  const server = createServer((req, res) => {
    seen.push({ path: req.url, token: req.headers.authorization })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: [{ id: 'fixture-chat' }] }))
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const host = `http://127.0.0.1:${server.address().port}`
    const request = app.core.request.bind(app.core)
    const config = { name:'Fixture', kind:'openai', base_url:`${host}/original`, chat_model:'fixture-chat' }
    const {id} = await request('POST', '/api/providers', {...config, api_key:'fixture-only-key'})
    await request('POST', '/api/providers/models', {...config, id, base_url:config.base_url + '/'})
    for (const track of ['models', 'test']) {
      await assert.rejects(request('POST', `/api/providers/${track}`, {...config, id, base_url:`${host}/moved`}), /地址或类型已变更/)
    }
    await assert.rejects(request('POST', '/api/providers/models', {...config, id, kind:'anthropic'}), /地址或类型已变更/)
    assert.deepEqual(seen, [{path:'/original/models',token:'Bearer fixture-only-key'}])

    const moved = {...config, id, base_url:`${host}/moved`}
    assert.equal((await request('POST', '/api/providers', moved)).has_key, false)
    await request('POST', '/api/providers/models', moved)
    assert.deepEqual(seen.at(-1), {path:'/moved/models',token:undefined})
    await request('POST', '/api/providers', {...moved, api_key:'new-fixture-key'})
    await request('POST', '/api/providers/models', moved)
    assert.deepEqual(seen.at(-1), {path:'/moved/models',token:'Bearer new-fixture-key'})
  } finally {
    await app.cleanup()
    await new Promise(resolve => server.close(resolve))
  }
})

test('native research workflow, persistence and scope isolation', {timeout:120000}, async t=>{
  const app=await startCore()
  const provider=await mockProvider()
  let core=app.core
  const request=(method,url,body)=>core.request(method,url,body)
  let a,b,source,session,configured,restored
  try {
    await t.test('requires the private loopback bearer token',async()=>{
      const response=await fetch(`http://127.0.0.1:${core.port}/api/notebooks`)
      assert.equal(response.status,401)
    })
    await t.test('creates notebooks and imports unicode/page-addressable shared sources',async()=>{
      a=await request('POST','/api/notebooks',{name:'抗体研究',description:'验收数据'})
      b=await request('POST','/api/notebooks',{name:'其他课题'})
      source=await request('POST','/api/sources',{notebook_id:a.id,title:'抗体实验记录',kind:'pdf',pages:[{page:1,text:'抗体设计 🧬 需要实验验证。BLI 可以测定结合。'},{page:2,text:'SPR 用来确认抗原抗体亲和力。纯结构预测不能保证结合。'}]})
      await request('POST','/api/sources',{notebook_id:b.id,title:'绝密对照',kind:'text',content:'SECRET_NEVER_LEAK 绝密仅供其他课题。'})
      const detail=await request('GET',`/api/sources/${source.id}`)
      assert.equal(detail.chunks.length,2)
      assert.equal(detail.chunks[0].page,1)
      assert.equal(detail.chunks[1].page,2)
      assert(detail.chunks.every(c=>c.content_hash&&c.start_char<c.end_char))
    })
    await t.test('enforces selected-source and notebook boundaries including empty selection',async()=>{
      const found=await request('POST','/api/search',{notebook_id:a.id,query:'抗体实验',mode:'text'})
      assert(found.results.length>0)
      assert(found.results.every(c=>c.source_id===source.id))
      const empty=await request('POST','/api/search',{notebook_id:a.id,query:'抗体',source_ids:[]})
      assert.equal(empty.results.length,0)
      const secret=await request('POST','/api/search',{notebook_id:a.id,query:'SECRET_NEVER_LEAK'})
      assert.equal(secret.results.length,0)
      const foreign=(await request('GET',`/api/notebooks/${b.id}/workspace`)).sources[0]
      await assert.rejects(request('POST','/api/search',{notebook_id:a.id,query:'SECRET_NEVER_LEAK',source_ids:[foreign.id]}))
    })
    await t.test('configured provider produces evidence-grounded answer and hides its key',async()=>{
      configured=await request('POST','/api/providers',{name:'Local test provider',kind:'openai',base_url:provider.base_url,chat_model:'fixture-chat',embedding_model:'fixture-embed',is_default:true,api_key:'fixture-api-key-never-persist'})
      assert.equal(configured.has_key,true)
      assert.equal(Object.hasOwn(configured,'api_key'),false)
      session=await request('POST','/api/sessions',{notebook_id:a.id,title:'实验验证'})
      const result=await request('POST','/api/chat',{session_id:session.id,message:'抗体实验如何验证？',source_ids:[source.id],mode:'retrieval'})
      assert.match(result.message.content,/BLI/)
      assert.equal(result.message.citations[0].source_id,source.id)
      assert.equal((await request('GET',`/api/sessions/${session.id}`)).messages.length,2)
      assert(!JSON.stringify(await request('GET','/api/providers')).includes('fixture-api-key-never-persist'))
    })
    await t.test('provider errors and fabricated citation IDs do not commit a partial turn, while zero-citation replies save cleanly',async()=>{
      await assert.rejects(request('POST','/api/chat',{session_id:session.id,message:'FAIL_PROVIDER 抗体实验',source_ids:[source.id]}))
      assert.equal((await request('GET',`/api/sessions/${session.id}`)).messages.length,2)
      await assert.rejects(request('POST','/api/chat',{session_id:session.id,message:'BAD_CITATION 抗体实验',source_ids:[source.id]}))
      assert.equal((await request('GET',`/api/sessions/${session.id}`)).messages.length,2)
      const zeroCit=await request('POST','/api/chat',{session_id:session.id,message:'NO_CITATION 抗体实验的临床剂量是多少？',source_ids:[source.id]})
      assert.deepEqual(zeroCit.message.citations,[])
      assert.match(zeroCit.message.content,/尚未提及/)
      const renamed=await request('PATCH',`/api/sessions/${session.id}`,{title:'实验验证与讨论'})
      assert.equal(renamed.title,'实验验证与讨论')
    })
    await t.test('embeddings complete as a real job and hybrid search stays in scope',async()=>{
      let job=await request('POST',`/api/sources/${source.id}/embed`,{notebook_id:a.id,provider_id:configured.id})
      for(let count=0;count<100&&['queued','running'].includes(job.status);count++){
        await new Promise(resolve=>setTimeout(resolve,30))
        job=await request('GET',`/api/jobs/${job.id}`)
      }
      assert.equal(job.status,'completed',job.error)
      const result=await request('POST','/api/search',{notebook_id:a.id,query:'抗体实验',mode:'hybrid'})
      assert.equal(result.mode,'hybrid')
      assert(result.results.length>0&&result.results.every(c=>c.source_id===source.id))
    })
    await t.test('notes and native backup restore messages with remapped citations',async()=>{
      await request('POST','/api/notes',{notebook_id:a.id,title:'工作笔记',content:'需要验证结合。',kind:'manual'})
      const bundle=await request('GET',`/api/notebooks/${a.id}/export`)
      assert.equal(bundle.format,'open-notebook-rs')
      assert(!JSON.stringify(bundle).includes('fixture-api-key-never-persist'))
      restored=await request('POST','/api/import',{bundle})
      assert.notEqual(restored.id,a.id)
      const workspace=await request('GET',`/api/notebooks/${restored.id}/workspace`)
      assert.equal(workspace.notes.length,1)
      assert.equal(workspace.sessions.length,1)
      const history=await request('GET',`/api/sessions/${workspace.sessions[0].id}`)
      assert.equal(history.messages.length,4)
      assert(workspace.sources.some(s=>s.id===history.messages[1].citations[0].source_id))
      assert.deepEqual(history.messages[3].citations,[])
    })
    await t.test('deleting a notebook unlinks rather than destroys a shared source',async()=>{
      const previewBBefore=await request('GET',`/api/notebooks/${b.id}/delete-preview`)
      assert.deepEqual(previewBBefore,{note_count:0,session_count:0,exclusive_source_count:1,shared_source_count:0})
      const previewA=await request('GET',`/api/notebooks/${a.id}/delete-preview`)
      // T03-A: restoring the bundle gave that PDF its own snapshot instead of
      // relinking to this row, because a JSON bundle carries no original bytes.
      // So this notebook's PDF is now exclusive until it is linked elsewhere.
      assert.deepEqual(previewA,{note_count:1,session_count:1,exclusive_source_count:1,shared_source_count:0})
      const restoredPreview=await request('GET',`/api/notebooks/${restored.id}/delete-preview`)
      assert.deepEqual(restoredPreview,{note_count:1,session_count:1,exclusive_source_count:1,shared_source_count:0})
      assert.notEqual((await request('GET',`/api/notebooks/${restored.id}/workspace`)).sources[0].id,source.id,
        'a restored PDF snapshot must not bind to an existing source')
      await request('POST',`/api/notebooks/${b.id}/sources/${source.id}`,{})
      const previewBAfter=await request('GET',`/api/notebooks/${b.id}/delete-preview`)
      assert.deepEqual(previewBAfter,{note_count:0,session_count:0,exclusive_source_count:1,shared_source_count:1})
      await request('DELETE',`/api/notebooks/${a.id}`)
      const workspace=await request('GET',`/api/notebooks/${b.id}/workspace`)
      assert(workspace.sources.some(s=>s.id===source.id))
      assert.equal((await request('GET',`/api/sources/${source.id}`)).source.id,source.id)
    })
    await t.test('restart retains notebooks and sources without persisting provider secrets',async()=>{
      await core.stop()
      const restarted=await startCore(app.dataDir)
      core=restarted.core
      assert((await request('GET','/api/notebooks')).some(n=>n.id===b.id))
      assert.equal((await request('GET',`/api/sources/${source.id}`)).source.id,source.id)
      assert.equal((await request('GET','/api/providers'))[0].has_key,false)
      for(const filename of await readdir(app.dataDir)){
        if(filename.includes('sqlite'))assert(!(await readFile(path.join(app.dataDir,filename))).includes(Buffer.from('fixture-api-key-never-persist')))
      }
    })
  } finally {await core.stop();await provider.close();await app.cleanup()}
})

// T07-A. Selecting one source must read fewer chunks while producing exactly the
// same IDs in the same order the previous read-then-filter path produced.
test('T07-A: a source selection returns the same hits in the same order, from fewer chunks', { timeout: 20000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '检索范围' })
  const a = await request('POST', '/api/sources', { notebook_id: book.id, title: 'A', content: '潮位计在正午报告读数。' })
  const b = await request('POST', '/api/sources', { notebook_id: book.id, title: 'B', content: '潮位计在午夜报告读数。' })
  const query = { notebook_id: book.id, query: '潮位计', mode: 'text', limit: 50 }

  const everything = await request('POST', '/api/search', query)
  const onlyA = await request('POST', '/api/search', { ...query, source_ids: [a.id] })

  const ids = result => result.results.map(item => item.id)
  // The baseline is what reading the whole notebook and then filtering produced.
  const baseline = everything.results.filter(item => item.source_id === a.id).map(item => item.id)
  assert.deepEqual(ids(onlyA), baseline, 'the selection must not change IDs or their order')
  // The selection really is narrower than the whole notebook.
  assert.ok(onlyA.results.length < everything.results.length)
  assert.ok(onlyA.results.every(item => item.source_id === a.id))
  // B is still reachable when nothing is selected.
  assert.ok(everything.results.some(item => item.source_id === b.id))

  // An empty selection reads nothing rather than everything.
  const none = await request('POST', '/api/search', { ...query, source_ids: [] })
  assert.deepEqual(ids(none), [])
  // A source from another notebook is still refused.
  const other = await request('POST', '/api/notebooks', { name: '别的本' })
  const foreign = await request('POST', '/api/sources', { notebook_id: other.id, title: 'C', content: '别的正文。' })
  await assert.rejects(request('POST', '/api/search', { ...query, source_ids: [foreign.id] }), /不属于当前笔记本/)
})
