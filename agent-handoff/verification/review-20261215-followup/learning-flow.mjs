// Temporary workspaces only. A wrong answer is submitted AFTER a correct answer.
// Bind the same attempts to two objectives in opposite orders and observe which answer drives the queue.
import { startCore, mockProvider } from '../../../tests/fixtures.mjs'
import { publishedStudioJob } from '../../../tests/studio-learning-jobs.mjs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'

if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core.')
const quoteA = '甲站记录的风速为 80 米每秒。'
const quoteB = '乙站记录的风速为 120 米每秒。'
function quizReply(body) {
  const evidence = JSON.parse(body.messages.at(-1).content).evidence
  const cite = quote => ({ ref: evidence.find(item => item.excerpt.includes(quote)).ref, quote })
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt: '甲站的读数是多少？', hint: '查看甲站。', options: ['80','120','160'],
      correct_option_indexes: [0], explanation: '甲站为 80。', citations: [cite(quoteA)] },
    { kind: 'multiple_choice', prompt: '涉及哪两站？', hint: '看站名。', options: ['甲站','乙站','丙站'],
      correct_option_indexes: [0,1], explanation: '涉及甲乙两站。', citations: [cite(quoteA),cite(quoteB)] },
    { kind: 'fill_blank', prompt: '乙站的风速读数，填数字。', hint: '查看乙站。', options: [],
      accepted_answers: ['120'], explanation: '乙站为 120。', citations: [cite(quoteB)] },
  ] })
}

const app = await startCore()
let mock, other
try {
  mock = await mockProvider({reply:quizReply})
  const req = app.core.request.bind(app.core)
  const book = await req('POST','/api/notebooks',{name:'学习验证本'})
  const base = '/api/notebooks/' + book.id
  const model = await req('POST','/api/providers',{name:'Fixture',kind:'openai',base_url:mock.base_url,chat_model:'local',is_default:true})
  const source = (title,content)=>req('POST','/api/sources',{notebook_id:book.id,kind:'text',title,content})
  const a = await source('甲站',quoteA)
  const b = await source('乙站',quoteB)
  const goals = base + '/learning-objectives'
  const forward = await req('POST',goals,{title:'目标 A 识别风速'})
  const reverse = await req('POST',goals,{title:'目标 B 识别风速'})
  const quiz = await publishedStudioJob(req,base+'/quizzes',{title:'观察记录',source_ids:[a.id,b.id],
    kinds:['single_choice','multiple_choice','fill_blank'],question_count:3,provider_id:model.id},'quiz',1)
  const attempts = base + '/quizzes/' + quiz.id + '/attempts'
  async function submit(right) {
    const attempt = await req('POST',attempts,{})
    const q = attempt.questions.find(x=>x.kind==='single_choice')
    const answers = attempt.questions.map(x=>x.kind==='fill_blank' ? {question_id:x.id,text:'120'}
      : {question_id:x.id,selected_ids:x.kind==='single_choice' ? [x.options[right?0:1].id] : x.options.slice(0,2).map(o=>o.id)})
    const graded = await req('POST',attempts+'/'+attempt.id+'/submit',{base_version:attempt.version,answers})
    assert.equal(graded.result.correct,right?3:2)
    return {attempt_id:attempt.id,question_ids:[q.id]}
  }
  const earlier = await submit(true)
  await wait(90)
  const later = await submit(false)
  const bind = (goal,answer)=>req('POST', goals+'/'+goal.id+'/evidence',answer)
  await bind(forward,earlier)
  await bind(reverse,later)
  await wait(90)
  await bind(forward,later)
  await bind(reverse,earlier)
  const states = async () => {
    const items = (await req('GET',base+'/review-queue')).items
    return [forward,reverse].map(g => {
      const row=items.find(item=>item.objective_id===g.id)
      return {state:row.state, uses_latest_submission:row.basis_attempt_id===later.attempt_id, count:row.evidence_count}
    })
  }
  const initial = await states()
  const marker = 'SYNTHETIC-NOTE-7158'
  await req('PUT',base+'/wrong-answers/'+later.attempt_id+'/questions/'+later.question_ids[0]+'/note',{note:marker})
  const copy = await req('POST',base+'/portable-copy')
  const included = JSON.stringify(copy.bundle).includes(marker)
  const counts = Object.keys(copy.manifest.counts)
  const items = [...new Set(copy.manifest.items.map(i=>i.kind))]
  const explicit = counts.includes('wrong_notes') || items.includes('wrong_note')
  other = await startCore()
  const restore = other.core.request.bind(other.core)
  const imported = await restore('POST','/api/portable-copy/import',copy)
  const restored = await restore('GET','/api/notebooks/'+imported.notebook.id+'/wrong-answers')
  const travels = restored.entries.some(row=>row.note===marker)
  await req('DELETE',base+'/sources/'+a.id)
  const afterUnlink=await states()
  const flags=(await req('GET',goals+'/'+forward.id)).evidence.map(row=>row.stale)
  await req('DELETE',base)
  const db=new DatabaseSync(path.join(app.dataDir,'notebook.sqlite3'),{readOnly:true})
  let retained
  try { retained=db.prepare('SELECT COUNT(*) AS n FROM app_settings WHERE instr(value,?)>0').get(marker).n }
  finally { db.close() }
  const contracts = {
    chronological_control: initial[0].state==='needs_practice' && initial[0].uses_latest_submission,
    same_history_same_decision: initial[1].state===initial[0].state && initial[1].uses_latest_submission,
    no_current_credit_for_removed_basis: flags.length===2 && flags.every(Boolean) && afterUnlink.every(r=>r.count===0),
    export_round_trip_control: included===travels,
    note_disclosed_if_exported: !included || explicit,
    no_orphan_wrong_answer_note: retained===0,
  }
  console.log(JSON.stringify({initial, afterUnlink, stale_flags:flags, copy:{ included,travels,counts,items },
    deleted_book_wrong_note_rows:retained,contracts},null,2))
  if (process.argv.includes('--check') && Object.values(contracts).some(v=>!v)) process.exitCode=1
} finally {
  try { await other?.cleanup() } finally { try { await mock?.close() } finally { await app.cleanup() } }
}
