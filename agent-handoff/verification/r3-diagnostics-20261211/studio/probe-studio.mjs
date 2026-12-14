// Read-only product review; fixture data and loopback model only.
// Usage: ON_REVIEW_PROJECT=/absolute/project ON_CORE_BIN=/absolute/core node probe-studio.mjs
// Exit 0 means the probe completed; consult individual defect_observed fields.
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'

const root = process.env.ON_REVIEW_PROJECT ?? '/workspace/scratch/6573f7c2286d/review3/source/opennotelbookllm-main'
const out = process.env.ON_REVIEW_OUTPUT ?? path.dirname(new URL(import.meta.url).pathname)
const sha = b => createHash('sha256').update(b).digest('hex')
const source = await readFile(path.join(root, 'apps/desktop/src/SlideEditor.tsx'), 'utf8')
const selector = source.match(/setLines\(loaded\.pages\.map\(page => \{[\s\S]*?\n\s*\}\)\)/)?.[0]
assert.ok(selector, 'locate the production reopen selector')
const loaded = { pages: [{id:'page-B',position:1}] }
const current = {scenes:[{position:1,page:{id:'page-A'},narration:'A narration',subtitle:'A'}, {position:2,page:{id:'page-B'},narration:'B narration',subtitle:'B'}]}
let selected
vm.runInNewContext(selector, {loaded,current,setLines: value => {selected=value}})
const results = {project:root, source_hash:sha(source), mode:'local loopback fixtures; no external model', probes:[{
  id:'STUDIO-P01', kind:'production_selector_extraction_not_full_electron',
  trigger:'page A removed; page B now position 1; stored video retains A position 1 and B position 2',
  expected:'page B receives B narration', observed:selected,
  defect_observed:selected[0].narration==='A narration',
}]}

if (!process.env.ON_CORE_BIN) {
  results.http='Not Run: ON_CORE_BIN not supplied'
} else {
  const {startCore,mockProvider} = await import(pathToFileURL(path.join(root,'tests/fixtures.mjs')))
  const {wav} = await import(pathToFileURL(path.join(root,'tests/audio-fixtures.mjs')))
  // Preserve domain behavior while avoiding an optional expensive codec run.
  // The fixture records audio/scene payloads; no claim is made about final MP4 quality.
  const provider = await mockProvider({reply:()=>'',speechAudio:wav(16000)})
  const app = await startCore()
  try {
    const call = app.core.request.bind(app.core)
    await call('POST','/api/providers',{name:'review-local-speech',kind:'openai',base_url:provider.base_url,chat_model:'fixture',is_default:true})
    const book = await call('POST','/api/notebooks',{name:'review-studio-fixture'})
    const stage=path.join(app.dataDir,'import-staging');await mkdir(stage,{recursive:true})
    const key=`${randomUUID()}.xlsx`;await writeFile(path.join(stage,key),'fixture extraction input')
    const [job]=await call('POST','/api/source-imports',{notebook_ids:[book.id],items:[{kind:'file',name:'measure.xlsx',asset:key,title:'measurement'}],embed:false})
    let done=await call('POST',`/api/source-imports/${job.id}/file`,{pages:[{page:null,text:'Measurement 42 mM'}],cells:[{sheet:'measure',coordinate:'B1',raw:'42 mM',unit:'mM',missing:false}]})
    for(let n=0;n<100 && ['queued','running'].includes(done.status);n++){await new Promise(r=>setTimeout(r,20));done=await call('GET',`/api/jobs/${job.id}`)}
    assert.equal(done.status,'completed',done.error)
    const deck=await call('POST',`/api/notebooks/${book.id}/slides`,{source_id:done.source_id})
    const lines=[{narration:'Concentration is 42 mM.',subtitle:'42 mM'},{narration:'Second page note.',subtitle:'Note'}]
    const callsBefore=provider.calls.filter(x=>x.path.endsWith('/audio/speech')).length
    let invalid
    try {await call('POST',`/api/slides/${deck.id}/video`,{scenes:[lines[0],{...lines[1],narration_audio:`${randomUUID()}.wav`}],speak:true});invalid={unexpected_success:true}}
    catch(e){invalid={status:e.status,message:e.message}}
    const speechDelta=provider.calls.filter(x=>x.path.endsWith('/audio/speech')).length-callsBefore
    results.probes.push({id:'STUDIO-P02',kind:'real_core_http_loopback_speech',trigger:'second scene supplies a valid-looking but nonexistent staged-audio key; first scene needs speech',expected:'reject request before any speech call',observed:{...invalid,speech_calls:speechDelta},defect_observed:speechDelta>0 && !invalid.unexpected_success})
    const video=await call('POST',`/api/slides/${deck.id}/video`,{scenes:lines,speak:true})
    const audioPath=path.join(app.dataDir,'assets','videos',video.id,'narration-1.wav')
    const audioBefore=sha(await readFile(audioPath))
    const db=new DatabaseSync(path.join(app.dataDir,'notebook.sqlite3'))
    try{db.prepare("UPDATE source_cells SET raw_value='99 mM' WHERE source_id=? AND coordinate='B1'").run(deck.source_id)}finally{db.close()}
    const changed=await call('GET',`/api/slides/${deck.id}`)
    assert.equal(changed.pages[0].review_state,'needs_review')
    await call('PATCH',`/api/slides/${deck.id}/pages/${changed.pages[0].id}`,{adopt_source_value:true})
    const rebuilt=await call('PATCH',`/api/videos/${video.id}/scenes/1`,lines[0])
    const scene=rebuilt.scenes[0]
    results.probes.push({id:'STUDIO-P03',kind:'real_core_http_source_revision_fixture',trigger:'source value changes 42 to 99; adopt updated page, rebuild with the unchanged saved narration/subtitle',expected:'require narration review or a matching revision; old factual audio must not be endorsed by the new page evidence',observed:{narration:scene.narration,subtitle:scene.subtitle,slide_text:scene.slide_text,page:scene.page,evidence:scene.evidence,audio_hash_before:audioBefore,audio_hash_after:sha(await readFile(audioPath)),audio_ms:scene.narration_audio_ms},defect_observed:scene.narration.includes('42') && scene.slide_text.includes('99') && JSON.stringify(scene.evidence).includes('99')})
    await call('DELETE',`/api/slides/${deck.id}/pages/${deck.pages[0].id}`)
    const remaining=await call('GET',`/api/slides/${deck.id}`)
    const oldSceneAtNewPosition=rebuilt.scenes.find(x=>x.position===remaining.pages[0].position)
    const correctScene=rebuilt.scenes.find(x=>x.page?.id===remaining.pages[0].id)
    let wrongRebuild
    try{await call('PATCH',`/api/videos/${video.id}/scenes/${remaining.pages[0].position}`,lines[0]);wrongRebuild='unexpected success'}catch(e){wrongRebuild={status:e.status,message:e.message}}
    const accepted=await call('PATCH',`/api/videos/${video.id}/scenes/${correctScene.position}`,lines[1])
    results.probes.push({id:'STUDIO-P04',kind:'real_core_http_with_production_ui_selector',trigger:'reopen B now at position 1 after deleting A',expected:'UI routes B to stored scene 2 by page identity',observed:{current_page_id:remaining.pages[0].id,ui_position:remaining.pages[0].position,ui_selected_page_id:oldSceneAtNewPosition.page.id,ui_request:wrongRebuild,correct_scene_position:correctScene.position,correct_request_succeeded:accepted.id===video.id},defect_observed:oldSceneAtNewPosition.page.id!==remaining.pages[0].id && wrongRebuild.status===409 && accepted.id===video.id})
  } finally {await app.cleanup();await provider.close()}
}
await mkdir(out,{recursive:true})
await writeFile(path.join(out,'studio-probe-results.json'),JSON.stringify(results,null,2))
console.log(JSON.stringify(results,null,2))
