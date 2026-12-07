import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CoreProcess } from '../apps/desktop/electron/core-process.cjs'
import { pdfFixture } from './pdf-fixture.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../',import.meta.url))
const corePath = path.resolve(process.env.ON_CORE_BIN || path.join(root,'target/debug',`open-notebook-core${process.platform==='win32'?'.exe':''}`))
const script = path.join(root, 'scripts/import-upstream.mjs')

async function scenario(t, {count=2, emptyText=false, badCount=false, extras=false, chatCount=extras?1:null, missingChat=false}={}) {
  const dir = await mkdtemp(path.join(tmpdir(),'on-migration-test-'))
  const book={id:'notebook:demo', name:'原版研究库', description:'Evidence lab', archived:true, created:'2026-01-01T00:00:00Z', updated:'2026-01-02T00:00:00Z', source_count:count+(badCount?1:0),note_count:1}
  const docs=Array.from({length:count},(_,i)=>({id:`source:s${i}`, title:i===0?'论文 A':`资料 ${i}`, full_text:emptyText&&i===0?'':`研究文本 ${i}，β-sheet`,asset:extras&&i===0?{file_path:'paper.pdf',url:null}:i===0?{file_path:'/upstream/private/document.pdf',url:null}:i===1?{url:'https://example.org/original',file_path:null}:{file_path:`source-${i}.md`,url:null},topics:['研究'],created:book.created,updated:book.updated,notebooks:[book.id],embedded:false,embedded_chunks:0}))
  const chatSessions = chatCount === null ? undefined : Array.from({length:chatCount}, (_,index) => ({
    id:`chat_session:${index + 1}`, title:index === 0 ? '讨论' : `讨论 ${index + 1}`,
  }))
  const requestLog=[];const secret='ephemeral-migration-test-credential'
  const server=createServer((req,res)=>{
    const u=new URL(req.url,'http://localhost');requestLog.push({method:req.method,path:u.pathname,query:Object.fromEntries(u.searchParams),authorized:req.headers.authorization===`Bearer ${secret}`})
    res.setHeader('content-type','application/json');let data
    if(req.headers.authorization!==`Bearer ${secret}`){res.writeHead(401);res.end('{}');return}
    if(req.method!=='GET'){res.writeHead(405);res.end('{}');return}
    if(u.pathname==='/api/notebooks')data=[book]
    else if(u.pathname==='/api/sources'&&u.searchParams.get('notebook_id')===book.id&&u.searchParams.get('sort_by')==='created'&&u.searchParams.get('sort_order')==='asc'){
      const off=Number(u.searchParams.get('offset')), limit=Number(u.searchParams.get('limit'));assert.equal(limit,100);data=docs.slice(off,off+limit).map(({full_text,notebooks,...row})=>row)
    }else if(u.pathname.endsWith('/insights'))data=extras?[{id:'insight:1',insight_type:'摘要',content:'洞见正文'}]:undefined
    else if(u.pathname==='/api/chat/sessions'&&u.searchParams.get('notebook_id')===book.id)data=chatSessions
    else if(u.pathname.startsWith('/api/chat/sessions/')&&!missingChat) {
      const id=decodeURIComponent(u.pathname.slice('/api/chat/sessions/'.length))
      const session=chatSessions?.find(item=>item.id===id)
      if (session) data={...session,messages:[{type:'human',content:'问题保留了。'},{type:'ai',content:'回答保留了。',citations:[{title:'论文 A'}]}]}
    }
    else if(u.pathname.endsWith('/download')){if(!extras)data=undefined;else{res.writeHead(200,{'content-type':'application/pdf'});res.end(pdfFixture());return}}
    else if(u.pathname==='/api/transformations')data=extras?[{id:'transformation:custom',name:'迁移模板',title:'迁移模板',description:'从上游导入',prompt:'保留 {{ text }}。',apply_default:false}]:undefined
    else if(u.pathname.startsWith('/api/sources/'))data=docs.find(d=>d.id===decodeURIComponent(u.pathname.slice('/api/sources/'.length)))
    else if(u.pathname==='/api/models')data=extras?[{id:'model:chat',name:'fixture-chat',provider:'openai',type:'language',credential:'credential:one'},{id:'model:embed',name:'fixture-embed',provider:'openai',type:'embedding',credential:'credential:one'}]:undefined
    else if(u.pathname==='/api/models/defaults')data=extras?{default_chat_model:'model:chat',default_embedding_model:'model:embed'}:undefined
    else if(u.pathname==='/api/credentials')data=extras?[{id:'credential:one',name:'OpenAI',provider:'openai',base_url:'https://api.openai.com/v1',has_api_key:true}]:undefined
    else if(u.pathname==='/api/notes'&&u.searchParams.get('notebook_id')===book.id)data=[{id:'note:first',title:'结论',content:'# Research\n保留原格式 [source:old-id]',note_type:'ai',created:book.created,updated:book.updated}]
    if(data===undefined){res.writeHead(404);res.end('{}');return}res.end(JSON.stringify(data))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url=`http://127.0.0.1:${server.address().port}`
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true})})
  const cli=(args,pass=secret)=>exec(process.execPath,[script,'--url',url,...args],{cwd:root,env:{...process.env,OPEN_NOTEBOOK_PASSWORD:pass},timeout:60000,maxBuffer:2*1024*1024})
  return {dir,book,docs,requestLog,cli,secret}
}

test('read-only upstream REST migration: pagination, auth, archived state, native reimport and provenance', async t=>{
  const {dir,book,requestLog,cli,secret}=await scenario(t,{count:101})
  const listed=JSON.parse((await cli(['--list'])).stdout);assert.equal(listed[0].id,book.id);assert.equal(listed[0].archived,true)
  const output=path.join(dir,'source-export.json');const {stdout}=await cli(['--notebook',book.id,'--core',corePath,'--out',output]);assert(!stdout.includes(secret));assert.equal(JSON.parse(stdout).native_sources,101)
  const raw=await readFile(output,'utf8');assert(!raw.includes(secret));assert(!raw.includes('/upstream/private/'))
  const bundle=JSON.parse(raw);assert.equal(bundle.format,'open-notebook-rs');assert.equal(bundle.notebook.archived,true);assert.equal(bundle.sources.length,101);assert.equal(bundle.notes.length,2)
  const pdf=bundle.sources.find(v=>v.source.title==='论文 A');assert.equal(pdf.source.kind,'text');assert.equal(pdf.chunks[0].page,null);assert.equal(pdf.content,'研究文本 0，β-sheet')
  assert.equal(bundle.sources.find(v=>v.source.title==='资料 1').source.kind,'web');assert.equal(bundle.sources.find(v=>v.source.title==='资料 2').source.kind,'markdown')
  const audit=JSON.parse(bundle.notes.find(n=>n.title==='Open Notebook · 迁移记录').content);assert.equal(audit.sources[0].id,'source:s0');assert.equal(audit.sources[0].file_name,'document.pdf');assert.equal(audit.sources[1].asset_url,'https://example.org/original')
  const importedNote=bundle.notes.find(n=>n.title==='结论');assert.equal(importedNote.kind,'answer');assert.equal(importedNote.content,'# Research\n保留原格式 [source:old-id]')
  const core=new CoreProcess(corePath,path.join(dir,'restore'));try{await core.start();const restored=await core.request('POST','/api/import',{bundle});assert.equal(restored.archived,true);assert.equal(restored.source_count,101);assert.equal(restored.note_count,2)}finally{await core.stop()}
  assert.deepEqual(requestLog.filter(r=>r.path==='/api/sources').map(r=>r.query.offset),['0','100']);assert(requestLog.every(r=>r.method==='GET'&&r.authorized));assert(!requestLog.some(r=>r.path.startsWith('/api/notebooks/')))
  await assert.rejects(cli(['--notebook',book.id,'--core',corePath,'--out',output]),/输出文件已经存在/)
  assert.equal(await readFile(output,'utf8'),raw)
})

test('upstream insights and chat turns survive in the native backup', async t=>{
  const {dir,book,cli}=await scenario(t,{count:1,extras:true})
  const output=path.join(dir,'extra.json')
  await cli(['--notebook',book.id,'--core',corePath,'--out',output])
  const bundle=JSON.parse(await readFile(output,'utf8'))
  assert.match(bundle.sources[0].content,/Research evidence on page one/)
  assert.equal(bundle.sources[0].source.kind,'pdf')
  assert.equal(bundle.sources[0].chunks[0].page,1)
  assert.equal(bundle.sources[0].insights[0].title,'摘要')
  assert.equal(bundle.sources[0].insights[0].content,'洞见正文')
  assert.equal(bundle.sessions[0].session.title,'讨论')
  assert.equal(bundle.sessions[0].messages[1].content,'回答保留了。 [1]')
  assert.equal(bundle.sessions[0].messages[1].citations[0].source_title,'论文 A')
  assert.equal(bundle.sessions[0].messages[1].citations[0].page,1)
  const report=JSON.parse(bundle.notes.find(note=>note.title==='Open Notebook · 迁移记录').content)
  assert.deepEqual(report.providers[0],{name:'OpenAI',kind:'openai',base_url:'https://api.openai.com/v1',chat_model:'fixture-chat',embedding_model:'fixture-embed',has_api_key:true})
  assert.deepEqual(report.transformations,[{id:'transformation:custom',name:'迁移模板'}])
  assert.deepEqual(bundle.transformations.map(({name,prompt})=>({name,prompt})), [{name:'迁移模板',prompt:'保留 {{ text }}。'}])
  assert.equal(report.sources[0].original_text,true)
  assert(!JSON.stringify(bundle).includes('sk-'))
  const restored=new CoreProcess(corePath,path.join(dir,'restore'))
  try {
    await restored.start()
    await restored.request('POST','/api/import',{bundle})
    const providers=await restored.request('GET','/api/providers')
    assert.equal(providers.find(item=>item.chat_model==='fixture-chat')?.has_key,false)
    const templates=await restored.request('GET','/api/transformations')
    assert.ok(templates.some(item=>item.name==='迁移模板'))
  } finally { await restored.stop() }
})

test('all listed chat sessions migrate and restore beyond the former 200-session cap', async t=>{
  const {dir,book,cli}=await scenario(t,{count:0,chatCount:201})
  const output=path.join(dir,'all-chats.json')
  const {stdout}=await cli(['--notebook',book.id,'--core',corePath,'--out',output])
  assert.equal(JSON.parse(stdout).chats,201)
  const bundle=JSON.parse(await readFile(output,'utf8'))
  assert.equal(bundle.sessions.length,201)
  const lastSession=bundle.sessions.find(item=>item.session.title==='讨论 201')
  assert.equal(lastSession.messages.length,2)
  assert.equal(lastSession.messages[0].content,'问题保留了。')
  assert.match(lastSession.messages[1].content,/^回答保留了。/)

  const core=new CoreProcess(corePath,path.join(dir,'restore'))
  try {
    await core.start()
    const restored=await core.request('POST','/api/import',{bundle})
    const workspace=await core.request('GET',`/api/notebooks/${restored.id}/workspace`)
    assert.equal(workspace.sessions.length,201)
    assert.ok(workspace.sessions.some(session=>session.title==='讨论 201'))
  } finally { await core.stop() }
})

test('an oversized chat list or missing listed chat stops migration before publishing', async t=>{
  const oversized=await scenario(t,{count:0,chatCount:5001})
  const oversizedPath=path.join(oversized.dir,'too-many-chats.json')
  await assert.rejects(oversized.cli(['--notebook',oversized.book.id,'--core',corePath,'--out',oversizedPath]),/笔记本会话.*5000/)
  await assert.rejects(stat(oversizedPath),/ENOENT/)

  const incomplete=await scenario(t,{count:0,chatCount:1,missingChat:true})
  const incompletePath=path.join(incomplete.dir,'missing-chat.json')
  await assert.rejects(incomplete.cli(['--notebook',incomplete.book.id,'--core',corePath,'--out',incompletePath]),/chat\/sessions.*HTTP 404/)
  await assert.rejects(stat(incompletePath),/ENOENT/)
})

test('no partial backup on unavailable full_text, auth failure or list-count mismatch', async t=>{
  const {dir,book,cli}=await scenario(t,{emptyText:true});const out=path.join(dir,'empty.json')
  await assert.rejects(cli(['--notebook',book.id,'--core',corePath,'--out',out]),/没有可用的 full_text/);await assert.rejects(stat(out),{code:'ENOENT'})
  await assert.rejects(cli(['--list'],'invalid-test-password'),/HTTP 401/)
  const other=await scenario(t,{badCount:true});const invalid=path.join(other.dir,'bad.json')
  await assert.rejects(other.cli(['--notebook',other.book.id,'--core',corePath,'--out',invalid]),/条数不一致/);await assert.rejects(stat(invalid),{code:'ENOENT'})
})
