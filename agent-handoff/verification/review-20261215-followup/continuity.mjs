// Read-only review of product behavior. Only disposable fixture workspaces are written.
// Without --check the script records observed behavior. --check runs proposed acceptance criteria.
import { startCore, mockProvider } from '../../../tests/fixtures.mjs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import assert from 'node:assert/strict'

if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core.')
const seen = {}
const contracts = {}
async function capture(f) {
  try { return await f() }
  catch (e) {
    if (!e.status) throw e
    return { status: e.status, code: e.code }
  }
}
async function sandbox(run) {
  const app = await startCore()
  try {
    const req = app.core.request.bind(app.core)
    const book = await req('POST', '/api/notebooks', { name: 'Follow-up fixture' })
    const base = '/api/notebooks/' + book.id
    const add = (title,content) => req('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title, content })
    await run({ req, app, book, base, add })
  } finally { await app.cleanup() }
}

async function quantities({ req, base, add }) {
  async function item(title, content, value, locator) {
    const s = await add(title, content)
    const { source } = await req('GET', '/api/sources/' + s.id)
    assert.ok(source.version_id)
    return { metric: '延时', condition: '常温', value, unit: 'ms', locator,
      source_id: s.id, source_version_id: source.version_id }
  }
  const ref = await item('参考', '常温延时 42 ms', 42)
  const long = await item('三位数', '142 ms', 142)
  const uncertainty = await item('误差', '常温延时 180 ± 42 ms', 42)
  const range = await item('区间', '常温延时 30–42 ms', 42)
  const scale = await item('相同测量', '常温延时 0.042 s', 42)
  const other = await item('不同条件', '低温延时 42 ms', 42)
  const compare = a => capture(async () => {
    const {comparisons: [row]} = await req('POST', base + '/comparisons', { items: [a,ref] })
    const v = row.items[0]
    return { verdict: row.verdict, value: v.value, locator: v.locator, condition: v.condition }
  })
  const cases = seen.quantities = {
    full_142: await compare(long),
    converted: await compare(scale),
    wrong_whole_value: await compare({ ...long, value:42 }),
    suffix_only: await compare({ ...long, value:42, locator:{ start:1, end:6 } }),
    uncertainty: await compare(uncertainty),
    upper_bound: await compare(range),
    different_condition_same_input: await compare(other),
  }
  contracts.quantity_controls = cases.full_142.verdict === 'conflict' && cases.converted.verdict === 'comparable' &&
    cases.wrong_whole_value.status === 400
  const conservative = x => [400,422].includes(x.status) || ['unknown','not_comparable'].includes(x.verdict)
  contracts.no_partial_number = conservative(cases.suffix_only)
  contracts.uncertainty_not_point_estimate = conservative(cases.uncertainty)
  contracts.range_not_point_estimate = conservative(cases.upper_bound)
}

async function ownership({ req, app, base, book }) {
  const foreign = await req('POST','/api/notebooks',{name:'另一个本'})
  const other = '/api/notebooks/' + foreign.id
  const putMemory = async (p,text) => {
    await req('PUT',p + '/memory',{ enabled:true })
    await req('POST',p + '/memory/entries',{ text, kind:'fact', provenance:'user_entered' })
  }
  await putMemory(base,'LOCAL-ONLY-MEMORY-7182')
  await putMemory(other,'OTHER-MEMORY-5839')
  const o = base + '/learning-objectives'
  const a = await req('POST',o,{title:'前置目标'})
  const b = await req('POST',o,{title:'依赖目标'})
  await req('POST',o + '/relations',{ dependent_id:b.id, prerequisite_id:a.id })
  const journal = base + '/learning-journal/2026-12-14/480'
  await req('PUT',journal,{body:'LOCAL-ONLY-JOURNAL-9336'})
  const db = new DatabaseSync(path.join(app.dataDir,'notebook.sqlite3'),{readOnly:true})
  try {
    const rows = () => db.prepare('SELECT key,value FROM app_settings WHERE instr(key,?)>0 ORDER BY key').all(book.id)
    const summary = () => ({
      keys: rows().map(r => r.key.replace(book.id, '<book>')),
      memory_text_present: rows().some(r=>r.value.includes('LOCAL-ONLY-MEMORY-7182')),
      journal_text_present: rows().some(r=>r.value.includes('LOCAL-ONLY-JOURNAL-9336')),
    })
    const before = summary()
    await req('DELETE',base)
    const after = summary()
    const deleted = await capture(() => req('GET',base + '/memory'))
    const sibling = JSON.stringify(await req('GET',other + '/memory')).includes('OTHER-MEMORY-5839')
    seen.ownership = { before, after, deleted_http_status: deleted.status, sibling_kept:sibling }
    contracts.delete_control = deleted.status === 404 && sibling && before.memory_text_present && before.journal_text_present
    contracts.no_orphaned_learning_settings = after.keys.length === 0
  } finally { db.close() }
}

async function regeneration({ req, base, add }, mode) {
  const source = await add('读数','甲站观测值为 42 ms。')
  const answer = '## 观察结果\n\n甲站观测值为 42 ms。[1]\n'
  let arrived, release
  const dispatched = new Promise(ok => { arrived = ok })
  const hold = new Promise(ok => { release = ok })
  let rewriteCalls = 0
  const mock = await mockProvider({reply: async body => {
    if (!body.messages.at(-1).content.includes('只重写')) return answer
    rewriteCalls++
    arrived()
    await hold
    return '甲站观测值为 42 ms。[1]'
  }})
  try {
    const model = await req('POST','/api/providers',{name:'loopback',kind:'openai',base_url:mock.base_url,
      chat_model:'fixture',is_default:true})
    const first = await req('POST',base + '/artifacts',{title:'样本报告',kind:'report',source_ids:[source.id]})
    const path = '/api/artifacts/' + first.artifact.id
    const target = first.sections.find(s=>s.evidence.some(e=>e.source_id===source.id))
    assert.ok(target)
    const rewrite = () => capture(() => req('POST',path + '/sections/' + target.id + '/regenerate',
      {base_revision_id:first.revision.id, provider_id:model.id}))
    const inflight = rewrite()
    let timeout
    try {
      await Promise.race([dispatched, inflight.then(()=>{throw Error('regeneration exited before model request')}),
        new Promise((_,fail)=> {timeout=setTimeout(()=>fail(Error('loopback provider timed out')),8000)})])
      if (mode === 'unlink') await req('DELETE',base + '/sources/' + source.id)
    } finally { clearTimeout(timeout); release() }
    const result = await inflight
    const latest = await req('GET',path)
    const deps = await req('GET',path + '/revisions/' + latest.revision.id + '/dependencies')
    const summary = seen['rewrite_' + mode] = { rewriteCalls, error_status:result.status,
      before_revision:first.revision.revision_number, after_revision:latest.revision.revision_number,
      section:latest.sections.find(s=>s.id===target.id)?.status,
      dependency:deps.units.find(u=>u.section_id===target.id)?.status,
      counted:(await req('GET',base + '/usage')).request_count }
    if (mode === 'normal') contracts.rewrite_control = summary.after_revision === 2 && summary.dependency === 'current' && rewriteCalls === 1
    else contracts.prevent_stale_publication = summary.after_revision === 1 && [409,404].includes(summary.error_status)
  } finally { release(); await mock.close() }
}

const scenarios = { quantities, ownership, normal: fx=>regeneration(fx,'normal'), unlink: fx=>regeneration(fx,'unlink') }
for (const [name, fn] of Object.entries(scenarios)) {
  try { await sandbox(fn) }
  catch (e) { console.error(name, e); process.exitCode = 2 }
}
console.log(JSON.stringify({ seen, contracts },null,2))
if (process.argv.includes('--check') && !process.exitCode && Object.values(contracts).some(v=>v !== true)) process.exitCode = 1
