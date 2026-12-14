// Review fixture: production API + real Rust evidence planner + local mock model.
// Does not evaluate model quality, real PDF extraction, or a complete Electron UI.
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const root = process.env.ON_REVIEW_PROJECT ?? '/workspace/scratch/6573f7c2286d/review3/work/project'
const out = process.env.ON_REVIEW_OUTPUT ?? path.dirname(new URL(import.meta.url).pathname)
assert.ok(process.env.ON_CORE_BIN, 'provide the compiled baseline core')
const {startCore,mockProvider} = await import(pathToFileURL(path.join(root,'tests/fixtures.mjs')))
let captured
const provider = await mockProvider({reply:body=>{
  captured = body
  const input = JSON.parse(body.messages.at(-1).content)
  const first = input.evidence[0], last = input.evidence[1] ?? first
  return JSON.stringify({chapters:[
    {title:'引入与条件',body:'阅读这份记录的开头，核对实验的条件。',question:'记录给出了哪些条件？',citations:[{ref:first.ref,quote:first.excerpt}],recommended:['mind_map']},
    {title:'回顾与检查',body:'结合最后的记录，检查后续还需要复核哪些测量。',question:'还缺少哪些测量证据？',citations:[{ref:last.ref,quote:last.excerpt}],recommended:['quiz']}
  ]})
}})
const app = await startCore()
try {
  const call = app.core.request.bind(app.core)
  const connection = await call('POST','/api/providers',{name:'studio-coverage-loopback',kind:'openai',base_url:provider.base_url,chat_model:'fixture',source_chat_context_tokens:131072,is_default:true})
  const book = await call('POST','/api/notebooks',{name:'Long source coverage probe'})
  const secret = 'MIDDLE_ONLY_FACT_731KPA'
  const pages = Array.from({length:20},(_,i)=>({page:i+1,text:i===9
    ? `第 10 章 催化阈值。独有测量结果为 731 kPa，原始记录编号 ${secret}。该数据仅在本章存在。`
    : `第 ${i+1} 章 常规说明。本章记录实验装置的维护流程和温度条件，使用同一仪器重复测量。章节索引 SECTION_${i+1}.`}))
  const source = await call('POST','/api/sources',{notebook_id:book.id,title:'20 章实验记录',kind:'pdf',pages})
  const db = new DatabaseSync(path.join(app.dataDir,'notebook.sqlite3'))
  let chunks
  try {chunks=db.prepare('SELECT ordinal,page,content FROM chunks WHERE source_id=? ORDER BY ordinal').all(source.id)} finally {db.close()}
  assert.equal(chunks.length,20)
  assert.ok(chunks[9].content.includes(secret))
  const overview = await call('POST',`/api/notebooks/${book.id}/learning-overviews`,{title:'催化阈值学习',focus:'请优先讲解第 10 章中关于催化阈值的测量依据',chapter_count:2,provider_id:connection.id,source_ids:[source.id]})
  assert.ok(captured)
  const input = JSON.parse(captured.messages.at(-1).content)
  const requestText = JSON.stringify(captured)
  const result={id:'STUDIO-P05',kind:'production_http_model_request_capture',fixture:'20 parsed pages imported through production POST /api/sources; no real PDF parser tested',configured_context_tokens:131072,source_chunk_count:chunks.length,critical_fact_chunk:{ordinal:9,page:10},focus:input.focus,offered_evidence:input.evidence.map(x=>({ref:x.ref,page:x.page,excerpt:x.excerpt})),model_input_contains_middle_fact:requestText.includes(secret),model_input_contains_731:requestText.includes('731'),overview_created:!!overview.id,limitation_observed:!requestText.includes(secret),source_hash:createHash('sha256').update(await readFile(path.join(root,'crates/notebook-core/src/studio_evidence.rs'))).digest('hex'),boundary:'Proves missing offered evidence despite large context and targeted focus. Does not assert real model output quality or a regression from R2.'}
  await writeFile(path.join(out,'studio-coverage-prompt.json'),JSON.stringify(captured,null,2))
  await writeFile(path.join(out,'studio-coverage-results.json'),JSON.stringify(result,null,2))
  console.log(JSON.stringify(result,null,2))
} finally {await app.cleanup();await provider.close()}
