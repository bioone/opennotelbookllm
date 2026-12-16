// Run in source root after cargo build. Synthetic offline version transition only in fresh temp workspace.
import {DatabaseSync} from 'node:sqlite'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
const {startCore}=await import(pathToFileURL(resolve('tests/fixtures.mjs')))
const a=await startCore()
let b
try{
  const req=a.core.request.bind(a.core)
  const book=await req('POST','/api/notebooks',{name:'Synthetic version fixture'})
  const source=await req('POST','/api/sources',{notebook_id:book.id,title:'Latency',kind:'web',url:'https://example.org/a',content:'常温延时 42 ms'})
  const old=(await req('GET','/api/sources/'+source.id)).source.version_id
  const item={metric:'延时',condition:'常温',value:42,unit:'ms',source_id:source.id,source_version_id:old}
  const endpoint='/api/notebooks/'+book.id+'/comparisons'
  const c=await req('POST',endpoint,{items:[item,item],save:{title:'Latency'}})
  const v='/api/source-versions/'+old
  await req('GET',v)
  await a.core.stop()
  const db=new DatabaseSync(join(a.dataDir,'notebook.sqlite3'))
  const target=randomUUID()
  try {
    // Same body, new version kind as when refresh restores initial text. No network fetch.
    db.exec('BEGIN IMMEDIATE')
    db.prepare("INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) SELECT ?,source_id,'web',content_hash,pages,chunks,created_at FROM source_versions WHERE id=?").run(target,old)
    db.prepare("UPDATE sources SET version_id=?,evidence_revision=? WHERE id=?").run(target,randomUUID(),source.id)
    db.exec('COMMIT')
    assert.equal(db.prepare("SELECT count(*) n FROM source_versions WHERE source_id=?").get(source.id).n,2)
  } finally{db.close()}
  b=await startCore(a.dataDir)
  const read=b.core.request.bind(b.core)
  await delay(500)
  const x=await read('GET',endpoint+'?comparison_id='+c.saved.id)
  const check=async id=>{try{await read('GET','/api/source-versions/'+id);return 200}catch(e){return e.status}}
  const out={node:process.version,fixture:'same content, synthetic parse→web pointer transition on stopped temp DB; real restart',saved_points_to_old:x.comparisons[0].items[0].source_version_id===old,snapshot:x.comparisons[0].items[0].original_text,before:200,after:await check(old),current:await check(target)}
  console.log(JSON.stringify(out,null,2))
  if(process.argv.includes('--strict'))assert.equal(out.after,200,'Saved comparison lost version')
}finally{await b?.cleanup();await a.cleanup()}
