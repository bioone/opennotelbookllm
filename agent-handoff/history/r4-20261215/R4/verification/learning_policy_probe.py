"""Read uploaded test helpers from the repository root. Only touch a temporary test DB.
Use: python /path/to/learning_policy_probe.py   (after building core)
Success means the observations ran, NOT that the tested product meets R4 criteria.
"""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
root=Path.cwd()
src=(root/'tests'/'review-queue.test.mjs').read_text(encoding='utf8').split("\ntest('")[0]
code=src+"""
test('R4-OBS policy boundary conditions',async t=>{
  const {request,book,body,quiz,db}=await setup(t)
  const obj=await request('POST',objectiveBase(book),{title:'辨认响应时间'})
  const quiz2=await publishedStudioJob(request,quizBase(book),{...body,title:'再测响应'},'quiz',1)
  const a=await submittedAttempt(request,book,quiz)
  const b=await submittedAttempt(request,book,quiz2)
  assert.equal(a.questions[0].prompt,b.questions[0].prompt)
  assert.notEqual(a.questions[0].id,b.questions[0].id)
  const pin=(attempt,stamp)=>db.prepare("UPDATE quiz_attempts SET updated_at=? WHERE id=?").run(stamp,attempt.id)
  const bind=(attempt,ix=0)=>request('POST',evidencePath(book,obj),{attempt_id:attempt.id,question_ids:[attempt.questions[ix].id]})
  const state=async()=>itemOf(await request('GET',queueBase(book))).state
  const at=h=>iso(Date.parse("2026-12-01T00:00:00Z")+h*3600000)
  await bind(a); await bind(b)
  pin(a,at(0)); pin(b,at(1))
  let observed={same_prompt_a_b:true,different_ids:true,control_1h:await state()}
  pin(a,'absent-date')
  observed.bad_first_date=await state()
  pin(a,at(0)); pin(b,at(24))
  observed.identical_question_24h=await state()
  const wrong=correctAnswers(a).map((x,i)=>i===0?{...x,selected_ids:[a.questions[0].options[2].id]}:x)
  const c=await submittedAttempt(request,book,quiz,wrong)
  await bind(c); pin(c,at(25))
  observed.then_error=await state()
  const d=await submittedAttempt(request,book,quiz)
  await bind(d,1); pin(d,at(26))
  observed.one_new_correct_one_hour_after_error=await state()
  console.log('OBS',JSON.stringify(observed))
})
"""
with TemporaryDirectory() as tmp:
    f=Path(tmp)/'policy.mjs'
    f.write_text(code.replace("from './","from '"+(root/'tests').as_uri()+'/'),encoding='utf8')
    raise SystemExit(subprocess.call(['node','--test',str(f)]))
