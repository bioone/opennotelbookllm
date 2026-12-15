// Review-only. Temporary SQLite, production routes, synthetic parsed sheet.
// PPTX content is read by Python zipfile + ElementTree, independently of the Rust exporter.
import { startCore, waitForJob } from '../../../tests/fixtures.mjs'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import assert from 'node:assert/strict'

if (process.env.ON_CORE_BIN) throw Error('Unset ON_CORE_BIN for the freshness check')
const app=await startCore()
const req=app.core.request.bind(app.core)
const zipReader=String.raw`
import sys, re, io, zipfile, json, xml.etree.ElementTree as ET
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    assert z.testzip() is None
    names=[n for n in z.namelist() if re.fullmatch(r'ppt/slides/slide[0-9]+\.xml',n)]
    names.sort(key=lambda n:int(re.search(r'([0-9]+)\.xml$',n)[1]))
    print(json.dumps([' '.join(ET.fromstring(z.read(n)).itertext()) for n in names],ensure_ascii=True))
`
async function readPpt(route) {
  try {
    const file=await req('GET',route)
    const result=spawnSync('python',['-c',zipReader],{input:Buffer.from(file.base64,'base64')})
    assert.equal(result.status,0,result.stderr?.toString())
    return {status:200, slides:JSON.parse(result.stdout.toString())}
  } catch(e) {
    if (!e.status) throw e
    return {status:e.status}
  }
}

try {
  const book=await req('POST','/api/notebooks',{name:'计划审查'})
  const base='/api/notebooks/'+book.id
  const stage=path.join(app.dataDir,'import-staging')
  await mkdir(stage,{recursive:true})
  const asset=randomUUID()+'.xlsx'
  await writeFile(path.join(stage,asset),'controlled parse fixture for slide-plan review')
  const [job]=await req('POST','/api/source-imports',{
    notebook_ids:[book.id],items:[{kind:'file',name:'读数.xlsx',title:'读数',asset}], embed:false
  })
  const evidence=Array.from({length:5},(_,i)=>'EVIDENCE-'+(i+2)+' verified by station.')
  const done=await waitForJob(req,await req('POST','/api/source-imports/'+job.id+'/file',{
    pages:[{page:null,text:['常温读数','42 ms',...evidence].join('\n')}],
    cells:[{sheet:'Data',coordinate:'B1',raw:'42 ms',unit:'ms',missing:false}]
  }))
  assert.equal(done.status,'completed',done.error)
  const id=done.source_id
  const create=async cell=>{
    const pages=[{title:'NUMBER-1',layout:'metric',bullets:['Station mean'],
      numbers:[{label:'response',value:cell==='B1'?'42':'98765',unit:'ms',source_cell:'Data!'+cell}]}]
    evidence.forEach((quote,i)=>pages.push({layout:'note',title:'PAGE-'+(i+2),bullets:['TAKEAWAY-'+(i+2)],
      facts:[{source_id:id,quote,text:quote}]}))
    const {id:deck}=await req('POST',base+'/slide-plans',{goal:'核对六页计划',purpose:'slides',source_ids:[id],pages})
    return '/api/slides/'+deck
  }
  async function render(route,base_revision) {
    await req('POST',route+'/plan/review',{base_revision})
    return req('POST',route+'/generate',{})
  }

  const bad=await create('Z9')
  const missing=await render(bad,1)
  const blocked=await readPpt(bad+'/pptx')
  const pinned=await readPpt(bad+'/pptx?revision=1')
  const good=await create('B1')
  const first=await render(good,1)
  const initial=await readPpt(good+'/pptx?revision=1')
  const repeated=await req('POST',good+'/generate',{})
  const chosen=first.pages.find(p=>p.title==='PAGE-3')
  const removed=first.pages.find(p=>p.title==='PAGE-5')
  assert.ok(chosen && removed)
  await req('PATCH',good+'/pages/'+chosen.id,{title:'MY-EDIT-3',bullets:['MY-LOCAL-BULLET']})
  const deleted=await req('DELETE',good+'/pages/'+removed.id)
  const after=await req('GET',good)
  const current=await readPpt(good+'/pptx')
  const history=await readPpt(good+'/pptx?revision=1')
  // As in SlideEditor.savePlanPage, edit another page of the returned plan.
  const plan=after.plan
  const pages=plan.pages.map((p,i)=>i===1?{...p,title:'UPDATED-2'}:p)
  await req('PATCH',good+'/plan',{base_revision:plan.plan_revision,goal:plan.goal,purpose:plan.purpose,source_ids:plan.source_ids,pages})
  const next=await render(good,plan.plan_revision+1)
  const retained=first.pages.filter(p=>['PAGE-4','PAGE-6'].includes(p.title))
  const kept=retained.filter(p=>next.pages.some(n=>n.id===p.id && n.content_hash===p.content_hash)).length
  const output=await readPpt(good+'/pptx')
  const seen={
    missing_cell:{review:missing.pages[0].review_state,head_status:blocked.status,pinned_status:pinned.status,
      pinned_first_slide:pinned.slides?.[0]},
    valid:{initial_pages:initial.slides?.length,initial_first_slide:initial.slides?.[0]},
    after_user_edit:{rendered:deleted.pages.length,plan:after.plan.pages.length,head_titles:after.pages.map(p=>p.title),
      plan_titles:after.plan.pages.map(p=>p.title),export_count:current.slides?.length},
    regenerated:{titles:next.pages.map(p=>p.title),export_count:output.slides?.length,unchanged_kept:kept,inspected:retained.length},
  }
  const has=(exported,marker)=>exported.slides?.some(s=>s.includes(marker))
  const checks={
    valid_and_idempotent:initial.slides?.length===6 && has(initial,'42') &&
      JSON.stringify(first.pages.map(p=>p.id))===JSON.stringify(repeated.pages.map(p=>p.id)),
    missing_control:missing.pages[0].review_state==='needs_review' && blocked.status===409,
    no_unverified_pinned_export:[400,409,422].includes(pinned.status),
    saved_page_control:current.slides?.length===5 && has(current,'MY-EDIT-3') && !has(current,'PAGE-5'),
    historical_control:JSON.stringify(history.slides)===JSON.stringify(initial.slides),
    deleted_page_stays_deleted:output.slides?.length===5 && !has(output,'PAGE-5'),
    unrelated_page_edit_survives:has(output,'MY-EDIT-3') && has(output,'MY-LOCAL-BULLET'),
    unchanged_page_identity_preserved:retained.length===2 && kept===2,
  }
  console.log(JSON.stringify({seen,checks},null,2))
  if(process.argv.includes('--check') && !Object.values(checks).every(Boolean)) process.exitCode=1
} finally { await app.cleanup() }
