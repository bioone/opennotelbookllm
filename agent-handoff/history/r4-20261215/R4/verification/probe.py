"""在目标仓库根目录运行。读取目标测试 helper，仅在系统临时目录拼接三段 Node 实验，退出码表示探针执行，结论读 OBS，不代表验收通过。"""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
root=Path.cwd()
def fixture(name):
    return (root/'tests'/f'{name}.test.mjs').read_text(encoding='utf8').split("\ntest('")[0]
def run(name,code):
    with TemporaryDirectory() as tmp:
        f=Path(tmp)/f'{name}.mjs'
        f.write_text(code.replace("from './","from '"+(root/'tests').as_uri()+'/'),encoding='utf8')
        return subprocess.call(['node','--test',str(f)])
mem=fixture('memory')+"""
test('OBS memory',async t=>{
 const {request,add,book,source,setEnabled,send,chatCalls,memory,entriesUrl,connection}=await setup(t)
 await setEnabled(book,true)
 const a=await add(book,{text:ALPHA,kind:'preference',provenance:'user_entered'})
 const s=await request('POST','/api/sessions',{notebook_id:book.id,title:'one session'})
 const talk=()=>request('POST','/api/chat',{session_id:s.id,message:question,provider_id:connection.id,source_ids:[source.id],mode:'context'})
 const first=await talk()
 await request('DELETE',entriesUrl(book)+'/'+a.id)
 await talk()
 const call=chatCalls().at(-1).body
 const clean=(await send()).call
 console.log('OBS recall',JSON.stringify({first:first.message.content,afterDelete:call.messages.map(x=>[x.role,x.content.includes('MEMORY_ALPHA')]),fresh:JSON.stringify(clean).includes('MEMORY_ALPHA')}))
 await add(book,{text:'汉'.repeat(500),kind:'preference',provenance:'user_entered'})
 await add(book,{text:BETA,kind:'goal',provenance:'user_entered'})
 const c=await send()
 console.log('OBS budget',JSON.stringify({count:(await memory(book)).injectable_count,hasBlock:JSON.stringify(c.call).includes('[LEARNING_MEMORY]'),beta:JSON.stringify(c.call).includes(BETA)}))
 await request('DELETE',entriesUrl(book))
 const n=await request('POST','/api/notes',{notebook_id:book.id,title:'goal',content:'OLDMEM use A.'})
 await add(book,{text:'OLDMEM use A.',kind:'fact',provenance:'from_note',source_ref:n.id})
 await request('PATCH','/api/notes/'+n.id,{content:'Corrected to B.'})
 console.log('OBS revision',JSON.stringify({stale:(await memory(book)).entries[0].stale,oldInSystem:(await send()).call.messages[0].content.includes('OLDMEM')}))
})
"""
learn=fixture('learning-objectives')+"""
test('OBS learning',async t=>{
 const {request,book,quiz}=await setup(t)
 const obj=await request('POST',objectiveBase(book),{title:'能解释无关的线性代数问题'})
 const attempt=await request('POST',quizPath(book,quiz)+'/attempts',{})
 const q=singleQuestion(attempt), p=attemptPath(book,quiz,attempt)
 await request('POST',p+'/help',{question_id:q.id,kind:'hint'})
 const graded=await request('POST',p+'/submit',{base_version:attempt.version,answers:[{question_id:q.id,selected_ids:[q.options[1].id]}]})
 const b=await request('POST',objectivePath(book,obj)+'/evidence',{attempt_id:attempt.id})
 console.log('OBS bound',JSON.stringify({n:b.created,items:b.evidence.map(x=>({answered:x.question_id===q.id,kind:x.kind,help:x.help_seen}))}))
})
"""
src=(root/'tests/interactive-artifacts.test.mjs').read_text(encoding='utf8')
chart=src.split('const cells =')[0]+"""
const cells=[['名称','类别','数值'],['A','X',''],['B','X','-2'],['C','X','3']].flatMap((row,i)=>row.map((raw,j)=>({sheet:'S',coordinate:'ABC'[j]+(i+1),raw,unit:null,missing:!raw})))
"""+src[src.index("test('R3-T25"):src.index("  assert.equal(artifact.template")].replace('R3-T25: offline interactive artifact is scriptless, exportable and stable across restart','OBS chart and export bytes').replace('A1:C3','A1:C4').replace("'sum'","'mean'").replace("'bar'","'line'")+"""
 const actualExport=await request('GET','/api/interactive-artifacts/'+artifact.id+'/export')
 const exportIdentical=Buffer.from(actualExport.base64,'base64').toString('utf8')===html
 assert.equal(exportIdentical,true)
 console.log('OBS chart',JSON.stringify({exportIdentical,chart:analysis.result.chart,svg:html.match(/<svg.*?<\\/svg>/s)?.[0]}))
})
"""
if __name__=='__main__':
    raise SystemExit(max(run('mem',mem),run('learn',learn),run('chart',chart)))
