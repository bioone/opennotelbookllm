import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { startCore, mockProvider } from './fixtures.mjs'

const url = '/api/search/ask'
const strategy = (...searches) => JSON.stringify({ reasoning: 'Look for independent field observations', searches: searches.map(term => ({ term, instructions: `Find observations about ${term}` })) })
const answer = (text, ...citations) => JSON.stringify({ blocks: [{ text, citations }] })
const prompt = body => JSON.parse(body.messages.at(-1).content)
async function until(request, route, accept) {
  for (let i = 0; i < 250; i++) {
    const result = await request('GET', route)
    if (accept(result)) return result
    await delay(20)
  }
  assert.fail(`Timed out waiting for ${route}`)
}
const finished = (request, job) => until(request, `${url}/${job.id}`, receipt => !['queued', 'running'].includes(receipt.status))
const stageReached = arrived => Promise.race([arrived.promise, delay(6000, undefined, { ref: false }).then(() => assert.fail('fixture did not reach the expected stage'))])
async function setup(t, options) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ embedding: text => /heron|鹭/.test(text) ? [1, 0] : [0, 1], ...options })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const config = (chat_model, is_default = false) => request('POST', '/api/providers', {
    name: chat_model, kind: 'openai', base_url: provider.base_url, is_default, chat_model,
    ...(is_default ? { embedding_model: 'fixture-embedding', api_key: 'fixture-p10-only-in-memory' } : {}),
  })
  const plan = await config('fixture-plan', true)
  const individual = await config('fixture-individual')
  const synthesis = await config('fixture-synthesis')
  const models = { strategy_provider_id: plan.id, answer_provider_id: individual.id, final_provider_id: synthesis.id }
  const book = name => request('POST', '/api/notebooks', { name })
  const note = (book, title, content) => request('POST', '/api/notes', { notebook_id: book.id, title, content })
  const rebuild = async () => {
    const job = await request('POST', '/api/search/index', {})
    const done = await until(request, `/api/jobs/${job.id}`, receipt => !['queued','running'].includes(receipt.status))
    assert.equal(done.status, 'completed', done.error)
    provider.calls.length = 0
  }
  return { app, provider, request, book, note, rebuild, ask: fields => request('POST', url, { question: 'What was observed?', ...models, ...fields }) }
}

test('Ask runs scoped planned searches before synthesis and saves the grounded result to several notebooks', { timeout: 30_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: async body => {
    const input = prompt(body)
    if (body.model === 'fixture-plan') return strategy('heron', 'sparrow')
    if (body.model === 'fixture-individual') return answer(input.term === 'heron' ? 'Two birds at the inlet.' : 'One bird at the ridge.', input.evidence[0].ref)
    assert.deepEqual(input.answers.map(item => item.term), ['heron', 'sparrow'])
    arrived.resolve()
    await release.promise
    return answer('Two at the inlet; one at the ridge.', ...input.answers.flatMap(item => item.blocks.flatMap(block => block.citations)))
  } })
  const [a, b, outside] = await Promise.all(['Inlet', 'Ridge', 'Outside'].map(book))
  const first = await note(a, 'Inlet notebook entry', '鹭 at the inlet')
  const second = await request('POST', '/api/sources', { notebook_id: b.id, title: 'Ridge source', kind: 'text', content: 'On the ridge: a single bird.' })
  await note(outside, 'Outside record', '鹭 PRIVATE_OUTSIDE')
  await request('POST', '/api/sources', { title: 'Unlinked source', kind: 'text', content: '鹭 PRIVATE_UNLINKED' })
  await rebuild()
  const job = await ask({ notebook_ids: [a.id, b.id, a.id] })
  assert.equal(job.status, 'queued')
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('fixture did not reach synthesis'))])
    const live = await request('GET', url)
    assert.equal(live.phase, 'synthesis')
    assert.equal(live.result, null)
    assert.deepEqual(live.progress, { done: 2, total: 2 })
    assert.deepEqual(live.details.strategy.searches.map(item => item.term), ['heron', 'sparrow'])
    assert.equal(live.details.answers.length, 2)
    await assert.rejects(request('POST', `${url}/${job.id}/save`, { notebook_ids: [a.id] }), error => error.status === 409)
  } finally { release.resolve() }
  const done = await finished(request, job)
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'answered')
  assert.deepEqual(done.result.citations.map(item => item.id), [first.id, second.id])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan','fixture-embedding','fixture-individual','fixture-embedding','fixture-individual','fixture-synthesis'])
  assert.deepEqual(provider.calls.filter(call => call.path.endsWith('/embeddings')).map(call => call.body.input), [['heron'], ['sparrow']])
  assert(!JSON.stringify(provider.calls).includes('PRIVATE_'))
  assert(!JSON.stringify(provider.calls).includes('excerpt_anchor'))
  assert(done.result.evidence.every(item => item.excerpt_anchor === undefined))
  const save = notebooks => request('POST', `${url}/${job.id}/save`, { notebook_ids: notebooks.map(x => x.id) })
  await assert.rejects(save([a, { id: 'unknown-notebook' }]), error => error.status === 404)
  const saved = await save([a, b])
  assert.deepEqual(saved.map(n => n.notebook_id).sort(), [a.id, b.id].sort())
  for (const item of saved) {
    const stored = await request('GET', `/api/notes/${item.id}`)
    assert.equal(stored.title, 'What was observed?')
    assert.match(stored.content, /Two at the inlet; one at the ridge\./)
    assert.match(stored.content, /Inlet notebook entry/)
    assert.match(stored.content, /Ridge source/)
    assert.equal(stored.has_origin, true)
    assert.equal(stored.origin.original_answer, 'Two at the inlet; one at the ridge. [1] [2]')
    assert.equal(stored.origin.body_matches_saved, true)
    assert.deepEqual(stored.origin.snapshots.map(citation => citation.content), done.result.citations.map(citation => citation.content))
    const ownLabel = item.notebook_id === a.id ? 1 : 2
    const foreign = stored.origin.snapshots.find(citation => citation.label !== ownLabel)
    assert.equal(foreign.kind === 'note' ? foreign.note_id : foreign.source_id, null)
    assert.equal(foreign.version_id ?? null, null)
    assert.equal(foreign.excerpt_anchor ?? null, null)
    const resolve = label => request('GET', `/api/notebooks/${item.notebook_id}/notes/${item.id}/citations/${label}/resolve`)
    const own = await resolve(ownLabel)
    assert.equal(own.open_current, true)
    const detached = await resolve(foreign.label)
    assert.deepEqual([detached.open_current, detached.open_version], [false, false])
    assert.equal(detached.citation.content, foreign.content)
  }
  const savedInA = saved.find(item => item.notebook_id === a.id)
  await request('PATCH', `/api/notes/${savedInA.id}`, { content: '研究者后续改稿。' })
  const retried = await save([a, b])
  assert.deepEqual(retried.map(n => n.id), saved.map(n => n.id))
  const edited = retried.find(item => item.id === savedInA.id)
  assert.equal(edited.content, '研究者后续改稿。')
  assert.equal(edited.origin.body_matches_saved, false)
  assert.equal(edited.origin.original_answer, savedInA.origin.original_answer)

  const bundle = await request('GET', `/api/notebooks/${b.id}/export`)
  const clean = await startCore()
  try {
    const rpc = clean.core.request.bind(clean.core)
    const restored = await rpc('POST', '/api/import', { bundle })
    const workspace = await rpc('GET', `/api/notebooks/${restored.id}/workspace`)
    const restoredNote = workspace.notes.find(item => item.title === savedInA.title)
    const resolved = await rpc('GET', `/api/notebooks/${restored.id}/notes/${restoredNote.id}/citations/2/resolve`)
    assert.notEqual(resolved.source_id, second.id)
    assert.equal(resolved.source_id, workspace.sources[0].id)
    assert.equal(resolved.open_current, true)
    assert.equal(resolved.open_version, false)
  } finally { await clean.cleanup() }
})

test('an Ask note with evidence snapshots survives native export and restore', { timeout: 15_000 }, async t => {
  const { request, book, note, rebuild, ask } = await setup(t, { reply: body => body.model === 'fixture-plan' ? strategy('heron') : answer('One bird was seen.', 1) })
  const a = await book('Survey log')
  await note(a, 'Initial evidence', 'A 鹭 was seen outside the blind')
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [a.id] }))
  assert.equal(done.status, 'completed', done.error)
  const [saved] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] })
  const backup = await request('GET', `/api/notebooks/${a.id}/export`)
  assert.equal(backup.version, 8)
  for (let attempt = 0; attempt < 2; attempt++) {
    const restored = await request('POST', '/api/import', { bundle: backup })
    const copy = await request('GET', `/api/notebooks/${restored.id}/workspace`)
    const target = copy.notes.find(n => n.title === 'Initial evidence')
    const restoredNote = copy.notes.find(n => n.title === saved.title)
    assert.equal(restoredNote.content, saved.content)
    assert.equal(restoredNote.has_origin, true)
    const detail = await request('GET', `/api/notes/${restoredNote.id}`)
    assert.equal(detail.origin.original_answer, saved.origin.original_answer)
    assert.equal(detail.origin.body_matches_saved, true)
    assert.notEqual(detail.origin.save_request_id, saved.origin.save_request_id)
    const resolved = await request('GET', `/api/notebooks/${restored.id}/notes/${restoredNote.id}/citations/1/resolve`)
    assert.equal(resolved.open_current, true)
    assert.equal(resolved.citation.note_id, target.id)
    assert.equal(resolved.citation.content, 'A 鹭 was seen outside the blind')
  }
})

test('resaving an edited legacy Ask note preserves edits and attaches only its old excerpt', { timeout: 15_000 }, async t => {
  const term = 'calibration'
  const { app, request, book, ask } = await setup(t, {
    reply: body => body.model === 'fixture-plan' ? strategy(term) : answer('Voltage was 37 mV.', 1),
  })
  const notebook = await book('Legacy Ask')
  await request('POST', '/api/sources', {
    notebook_id: notebook.id, title: 'Original source', kind: 'text', content: 'calibration: 37 mV',
  })
  const done = await finished(request, await ask({ notebook_ids: [notebook.id], search_mode: 'text' }))
  assert.equal(done.status, 'completed', done.error)
  const { excerpt_anchor, version_id, ...oldCitation } = done.result.citations[0]
  assert.ok(excerpt_anchor)
  const note = await request('POST', '/api/notes', {
    notebook_id: notebook.id, title: 'Edited note', kind: 'answer', content: 'Edited before upgrading.',
  })
  // Earlier builds stored only the clipped hit and the destination note ID.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE jobs SET result=?,scope=? WHERE id=?')
      .run(JSON.stringify({ ...done.result, citations: [oldCitation] }), JSON.stringify({ [notebook.id]: note.id }), done.id)
  } finally { db.close() }
  const [saved] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [notebook.id] })
  assert.equal(saved.id, note.id)
  assert.equal(saved.content, note.content)
  assert.equal(saved.origin.original_answer, 'Voltage was 37 mV. [1]')
  assert.equal(saved.origin.body_matches_saved, false)
  const result = await request('GET', `/api/notebooks/${notebook.id}/notes/${saved.id}/citations/1/resolve`)
  assert.equal(result.citation.content, oldCitation.content)
  assert.equal(result.citation.source_id, null)
  assert.deepEqual([result.open_current, result.open_version], [false, false])
})

test('Ask stores the version that supplied a clipped PDF citation, across reparse, restart and save', { timeout: 20_000 }, async t => {
  const term = 'CALIBRATION77'
  const fact = `${term} 读数为 37 mV。`
  const fullPage = `未提供给模型的开头。 ${'🧪原文'.repeat(330)}${fact}`
  const { app, request, book, ask, provider } = await setup(t, { reply: body => {
    if (body.model === 'fixture-plan') return strategy(term)
    return answer('读数为 37 mV。', 1)
  } })
  const notebook = await book('资料更新')
  const source = await request('POST', '/api/sources', {
    notebook_id: notebook.id, title: '两页校准记录', kind: 'pdf',
    pages: [{ page: 1, text: '记录说明' }, { page: 2, text: fullPage }],
  })
  const done = await finished(request, await ask({ notebook_ids: [notebook.id], search_mode: 'text' }))
  assert.equal(done.status, 'completed', done.error)
  const quoted = done.result.citations[0]
  const sent = prompt(provider.calls.find(call => call.body.model === 'fixture-individual').body).evidence[0].excerpt
  assert.equal(quoted.page, 2)
  assert.equal(quoted.content, sent)
  assert(sent.includes(fact) && !sent.includes('未提供给模型的开头'))
  assert.ok(quoted.version_id)
  assert.ok(quoted.excerpt_anchor.start_char > 0)
  assert.equal(quoted.excerpt_anchor.record_hash, createHash('sha256').update(fullPage).digest('hex'))

  // Simulate publication of a newer parse to the same source in this temporary workspace.
  // Include an unreferenced superseded version to observe that startup reclamation has run.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const superseded = randomUUID()
  try {
    const old = db.prepare('SELECT * FROM source_versions WHERE id=?').get(quoted.version_id)
    const next = randomUUID()
    const pages = JSON.parse(old.pages)
    pages[1].text = `${term} 修订读数为 41 mV。`
    const revisedText = pages[1].text
    const hash = createHash('sha256').update(revisedText).digest('hex')
    const chunks = JSON.parse(old.chunks).map(chunk => chunk.id === quoted.chunk_id
      ? { ...chunk, content: revisedText, content_hash: hash }
      : chunk)
    const insertVersion = db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?,?,?,?,?,?,?)')
    db.exec('BEGIN IMMEDIATE')
    insertVersion.run(superseded, source.id, old.kind, 'unused-fixture', old.pages, old.chunks, old.created_at)
    insertVersion.run(next, source.id, old.kind, hash, JSON.stringify(pages), JSON.stringify(chunks), old.created_at)
    db.prepare('UPDATE sources SET version_id=?,pages=?,content_hash=? WHERE id=?').run(next, JSON.stringify(pages), hash, source.id)
    db.prepare('UPDATE chunks SET content=?,content_hash=? WHERE id=?').run(revisedText, hash, quoted.chunk_id)
    db.exec('COMMIT')
  } finally { db.close() }

  await app.core.stop()
  const resumed = await startCore(app.dataDir)
  try {
    const reopened = resumed.core.request.bind(resumed.core)
    for (let tries = 0; tries < 100; tries++) {
      try { await reopened('GET', `/api/source-versions/${superseded}`) }
      catch (error) { if (error.status === 404) break; throw error }
      assert(tries < 99, 'startup did not reclaim the unreferenced version')
      await delay(25)
    }
    const [saved] = await reopened('POST', `${url}/${done.id}/save`, { notebook_ids: [notebook.id] })
    const resolveRoute = `/api/notebooks/${notebook.id}/notes/${saved.id}/citations/1/resolve`
    const old = await reopened('GET', resolveRoute)
    assert.equal(old.citation.content, sent)
    assert.equal(old.open_current, false)
    assert.equal(old.open_version, true)
    assert.equal(old.version_id, quoted.version_id)
    assert.equal(old.version_chunk.content, fullPage)

    await reopened('DELETE', `/api/notebooks/${notebook.id}/sources/${source.id}`)
    const detached = await reopened('GET', resolveRoute)
    assert.equal(detached.citation.content, sent)
    assert.deepEqual([detached.open_current, detached.open_version], [false, false])
    assert.equal(detached.version_chunk, undefined)
  } finally { await resumed.cleanup() }
})

test('no supported claims skips synthesis and saves a refusal with the original question and scope', { timeout: 15_000 }, async t => {
  const { provider, request, book, note, rebuild, ask } = await setup(t, { reply: body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    assert.equal(body.model, 'fixture-individual')
    assert.equal(prompt(body).evidence.length, 1)
    return '{"blocks":[]}'
  } })
  const a = await book('Incidental mentions')
  await note(a, 'Only a title match', '鹭, a name on a checklist; no observations.')
  await rebuild()
  const question = '这份观察记录中有几只白鹭？'
  const done = await finished(request, await ask({ notebook_ids: [a.id], question }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'no_evidence')
  assert.equal(done.request.question, question)
  assert.match(done.result.refusal, /本次检索范围内未找到足够证据/)
  assert.deepEqual(done.result.scope, { kind: 'notebooks', notebooks: [{ id: a.id, name: 'Incidental mentions' }] })
  assert.deepEqual(done.result.blocks, [])
  assert.deepEqual(done.result.citations, [])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan','fixture-embedding','fixture-individual'])

  await request('PATCH', `/api/notebooks/${a.id}`, { name: 'Renamed after the research' })
  const save = () => request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] })
  const [saved] = await save()
  assert.equal(saved.title, question)
  assert(saved.content.includes(question))
  assert(saved.content.includes('Incidental mentions'))
  assert(saved.content.includes(done.result.refusal))
  assert.doesNotMatch(saved.content, /保存时的快照|Renamed after the research/)
  assert.deepEqual(saved.origin.snapshots, [])
  assert.equal(saved.origin.original_answer, saved.content)
  await request('PATCH', `/api/notes/${saved.id}`, { content: '继续补充观察记录' })
  const [again] = await save()
  assert.equal(again.id, saved.id)
  assert.equal(again.content, '继续补充观察记录')
  assert.equal(again.origin.original_answer, saved.origin.original_answer)
})

test('Ask preserves a conditional answer and exposes unsupported and excluded aspects separately', { timeout: 15_000 }, async t => {
  const finding = '干燥 20 °C 下，响应时间为 80 ms。'
  const gaps = [
    { kind: 'unsupported', text: '未找到可支持工作电压的证据' },
    { kind: 'excluded', text: '湿润条件下的响应时间未用于回答干燥工况' },
  ]
  const { request, book, note, ask } = await setup(t, { reply: body => {
    const data = prompt(body)
    if (body.model === 'fixture-plan') return strategy('dryresponse', 'voltage')
    if (body.model === 'fixture-individual') return answer(finding, data.evidence[0].ref)
    return JSON.stringify({ blocks: data.answers[0].blocks, gaps })
  } })
  const a = await book('实验工况')
  const measured = await note(a, '传感器响应', 'dryresponse 干燥 20 °C 下，响应时间为 80 ms。')
  const done = await finished(request, await ask({
    notebook_ids: [a.id], search_mode: 'text', question: '干燥工况的响应时间和工作电压是什么？',
  }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'partial_evidence')
  assert.equal(done.result.blocks[0].text, finding)
  assert.deepEqual(done.result.gaps, gaps)
  assert.deepEqual(done.result.citations.map(item => item.id), [measured.id])
  assert.equal(done.result.refusal, undefined)
  const [saved] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] })
  assert(saved.content.includes(finding))
  for (const gap of gaps) assert(saved.content.includes(gap.text))
  assert.equal(saved.origin.snapshots.length, 1)
})

test('Ask keeps cited disagreements only for a shared condition and retains findings under different conditions', { timeout: 15_000 }, async t => {
  const condition = '20 °C'
  const { provider, request, book, note, ask } = await setup(t, { reply: body => {
    const data = prompt(body)
    if (body.model === 'fixture-plan') return strategy('responsemarker')
    if (body.model === 'fixture-individual') {
      return JSON.stringify({ blocks: data.evidence.map(item => ({
        text: item.excerpt.replace('responsemarker ', ''), citations: [item.ref],
      })) })
    }
    return JSON.stringify({ blocks: [], conflicts: [{ condition, positions: data.answers[0].blocks }] })
  } })
  const a = await book('响应时间复核')
  const first = await note(a, '实验 A', 'responsemarker 干燥 20 °C 下，A 记录 80 ms。')
  const second = await note(a, '实验 B', 'responsemarker 干燥 20 °C 下，B 记录 110 ms。')
  const run = () => ask({ notebook_ids: [a.id], search_mode: 'text' }).then(job => finished(request, job))
  const shared = await run()
  assert.equal(shared.status, 'completed', shared.error)
  assert.equal(shared.result.outcome, 'conflicting_evidence')
  assert.equal(shared.result.conflicts.length, 1)
  const reported = shared.result.conflicts[0]
  assert.equal(reported.condition, condition)
  assert.equal(reported.positions.length, 2)
  assert.deepEqual(shared.result.citations.map(item => item.id).sort(), [first.id, second.id].sort())
  assert.deepEqual(reported.positions.flatMap(block => block.citations).sort(),
    shared.result.citations.map(item => item.ref).sort())
  // Store the report outside the next search's scope so its excerpts cannot
  // become a third research source.
  const archive = await book('分歧结果归档')
  const [saved] = await request('POST', `${url}/${shared.id}/save`, { notebook_ids: [archive.id] })
  assert.equal(saved.notebook_id, archive.id)
  assert.match(saved.content, /同条件下的分歧/)
  assert.equal(saved.origin.snapshots.length, 2)

  // The synthesis repeats its mistaken label. 20 °C as a substring of
  // 120 °C cannot anchor it, and the separately cited findings still survive.
  await request('PATCH', `/api/notes/${second.id}`, {
    content: 'responsemarker 干燥 120 °C 下，B 记录 110 ms。',
  })
  const distinct = await run()
  const lastIndividual = provider.calls.findLast(call => call.body.model === 'fixture-individual')
  assert.deepEqual(prompt(lastIndividual.body).evidence.map(item => item.title).sort(), ['实验 A', '实验 B'])
  assert.equal(distinct.status, 'completed', distinct.error)
  assert.equal(distinct.result.outcome, 'answered')
  assert.equal(distinct.result.conflicts, undefined)
  assert.deepEqual(distinct.result.blocks.map(item => item.text).sort(), [
    '干燥 20 °C 下，A 记录 80 ms。', '干燥 120 °C 下，B 记录 110 ms。',
  ].sort())
  assert.deepEqual(distinct.result.citations.map(item => item.id).sort(), [first.id, second.id].sort())
})

test('Ask stops after a malformed or empty strategy and before a malformed scope leaves the core', { timeout: 15_000 }, async t => {
  let raw = '```json\n{}\n```'
  const { app, provider, request, ask } = await setup(t, { reply: () => raw })
  for (const notebook_ids of [null, ['unknown-book'], ['bad book']]) {
    await assert.rejects(ask({ notebook_ids }), error => [400,404].includes(error.status))
  }
  await assert.rejects(ask({ api_key: 'not-allowed' }), error => error.status === 400)
  assert.equal(provider.calls.length, 0)
  assert.equal(await request('GET', url), null)
  for (const value of ['```json\n{}\n```', strategy('  '), strategy('a','b','c','d','e','f')]) {
    raw = value
    const done = await finished(request, await ask({}))
    assert.equal(done.status, 'failed')
    assert.match(done.error, /规划.*无效 JSON 或没有可用搜索词/)
    assert.equal(done.result, null)
    assert.equal(done.details, undefined)
  }
  assert.deepEqual(provider.calls.map(call => call.body.model), Array(3).fill('fixture-plan'))
  for (const file of (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))) {
    assert(!(await readFile(path.join(app.dataDir, file))).includes(Buffer.from('fixture-p10-only-in-memory')))
  }
})

test('unknown references in individual and final answers cannot become citations or notes', { timeout: 15_000 }, async t => {
  let stage = 'fixture-individual'
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    if (body.model === stage) return answer('Unverified claim', 2)
    return answer('One bird was seen.', 1)
  } })
  const a = await book('Citation test')
  await note(a, 'First observation', '鹭 at inlet')
  await note(a, 'Other uncited observation', '鹭 at the ridge')
  await rebuild()
  for (const model of ['fixture-individual','fixture-synthesis']) {
    stage = model
    const before = provider.calls.length
    // For the individual stage choose a label absent from the retrieved evidence.
    if (model === 'fixture-individual') await request('DELETE', `/api/notes/${(await request('GET', `/api/notebooks/${a.id}/workspace`)).notes.find(n => n.title.startsWith('Other')).id}`)
    else { await note(a, 'Uncited second observation', '鹭 ridge'); await rebuild() }
    const done = await finished(request, await ask({ notebook_ids: [a.id] }))
    assert.equal(done.status, 'failed')
    assert.match(done.error, /无效的结构化回答或引文/)
    assert.equal(done.result, null)
    assert.equal(done.details, undefined)
    await assert.rejects(request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] }), error => error.status === 409)
    assert.equal(provider.calls.at(-1)?.body.model, model)
    assert(!provider.calls.slice(model === 'fixture-individual' ? before : 0).some(call => call.body.messages?.some(message => message.content.includes('Unverified claim'))))
  }
})

test('no matches in selected notebooks never sends an excluded source or asks for a language-model answer', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: body => {
    assert.equal(body.model, 'fixture-plan')
    return strategy('heron')
  } })
  const [inside, outside] = await Promise.all(['Selected', 'Another notebook'].map(book))
  await note(inside, 'Unrelated vector', 'A sparrow on the ridge')
  await note(outside, 'Outside vector', '鹭 PRIVATE_OUTSIDE_SAME_VECTOR')
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [inside.id] }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'no_evidence')
  assert.deepEqual(done.result.answers, [{ term: 'heron', blocks: [] }])
  assert.deepEqual(done.result.blocks, [])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan','fixture-embedding'])
  assert(!JSON.stringify(provider.calls).includes('PRIVATE_OUTSIDE'))
})

test('Ask hybrid fuses a lexical-only answer into a full vector page within the selected notebook', { timeout: 30_000 }, async t => {
  const term = 'heron'
  const fact = 'The heron band reads ZR-77.'
  const { request, provider, book, note, rebuild, ask } = await setup(t, {
    // Only the literal query and the bird observations point along the query axis.
    // The note with the actual band number is a lexical hit with cosine zero.
    embedding: text => text === term || text.includes('wading bird') ? [1, 0] : [0, 1],
    reply: body => {
      if (body.model === 'fixture-plan') return strategy(term)
      const input = prompt(body)
      if (body.model === 'fixture-individual') {
        const hit = input.evidence.find(item => item.excerpt === fact)
        return hit ? answer('The band reads ZR-77.', hit.ref) : '{"blocks":[]}'
      }
      return answer('The band reads ZR-77.', ...input.answers[0].blocks[0].citations)
    },
  })
  const scope = await book('Selected survey')
  const outside = await book('Other survey')
  for (let i = 1; i <= 10; i++) {
    await note(scope, `Field log ${i}`, `A wading bird was seen at station ${i}.`)
  }
  const lexical = await note(scope, 'Band log', fact)
  await note(outside, 'Outside log', 'A wading bird with a heron band reads PRIVATE_OUTSIDE.')
  await rebuild()

  const notebook_ids = [scope.id]
  const vector = await finished(request, await ask({ notebook_ids, search_mode: 'vector' }))
  assert.equal(vector.status, 'completed', vector.error)
  assert.equal(vector.result.outcome, 'no_evidence')
  const dense = prompt(provider.calls.find(call => call.body.model === 'fixture-individual').body).evidence
  assert.equal(dense.length, 10)
  assert(dense.every(item => item.excerpt.startsWith('A wading bird was seen at station ')))
  assert(!JSON.stringify(provider.calls).includes('PRIVATE_OUTSIDE'))

  provider.calls.length = 0
  const hybrid = await finished(request, await ask({ notebook_ids, search_mode: 'hybrid' }))
  assert.equal(hybrid.status, 'completed', hybrid.error)
  assert.equal(hybrid.result.outcome, 'answered')
  const hits = prompt(provider.calls.find(call => call.body.model === 'fixture-individual').body).evidence
  const cited = hits.find(hit => hit.excerpt === fact)
  assert(cited, 'the lexical-only observation must reach the individual model')
  assert.deepEqual(hybrid.result.blocks[0].citations, [cited.ref])
  assert.deepEqual(hybrid.result.citations.map(hit => [hit.id, hit.content]), [[lexical.id, fact]])
  assert(!JSON.stringify([provider.calls, hybrid.result]).includes('PRIVATE_OUTSIDE'))
  const library = await request('POST', '/api/search', { notebook_ids, query: term, mode: 'hybrid', limit: 10, explain: true })
  assert.equal(library.mode, 'hybrid')
  assert.equal(library.receipt.sparse_ranked, 1)
  assert.equal(library.receipt.dense_ranked, 10)
  assert.deepEqual(hits.map(hit => hit.excerpt), library.results.map(hit => hit.content))
})

test('Ask hybrid searches unindexed notebooks lexically without sending an embedding query', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, {
    reply: body => {
      if (body.model === 'fixture-plan') return strategy('heron')
      const input = prompt(body)
      const refs = body.model === 'fixture-individual'
        ? input.evidence.map(hit => hit.ref)
        : input.answers[0].blocks[0].citations
      return answer('A heron was recorded.', ...refs)
    },
  })
  const inside = await book('Unindexed survey')
  const outside = await book('Indexed survey')
  await note(outside, 'Elsewhere', 'heron PRIVATE_OUTSIDE')
  await rebuild()
  const lexical = await note(inside, 'New field log', 'heron at the inlet')
  const done = await finished(request, await ask({ notebook_ids: [inside.id], search_mode: 'hybrid' }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'answered')
  assert.deepEqual(done.result.citations.map(hit => hit.id), [lexical.id])
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan', 'fixture-individual', 'fixture-synthesis'])
  assert(!JSON.stringify([provider.calls, done.result]).includes('PRIVATE_OUTSIDE'))
})

test('a scope with no index completes without embedding or text fallback', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: () => strategy('heron', 'sparrow') })
  const [inside, outside] = await Promise.all(['Unindexed', 'Indexed'].map(book))
  await note(outside, 'Outside vector', '鹭 outside the selection')
  await rebuild()
  await note(inside, 'A lexical hit is not indexed', 'Possible heron sighting')
  const done = await finished(request, await ask({ notebook_ids: [inside.id] }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'no_evidence')
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan'])
  assert.deepEqual(done.result.answers, ['heron', 'sparrow'].map(term => ({ term, blocks: [] })))
})

test('whole-library Ask preserves insight, note and PDF passage identities, including unlinked evidence', { timeout: 15_000 }, async t => {
  const { request, provider, book, note, rebuild, ask } = await setup(t, { reply: body => {
    const system = body.messages[0].content
    if (system.startsWith('Ask planning')) return strategy('heron')
    if (!system.startsWith('Ask ')) return '鹭 was confirmed from visual field marks.'
    const data = prompt(body)
    if (system.startsWith('Ask individual')) {
      assert.equal(data.evidence.length, 3)
      return answer('Three records corroborate the observation.', ...data.evidence.map(item => item.ref))
    }
    return answer('Confirmed on the bank.', ...data.answers[0].blocks[0].citations)
  } })
  const a = await book('Survey notebook')
  const n = await note(a, 'Field log', '鹭 landed on the lower bank')
  const source = await request('POST', '/api/sources', { notebook_id: a.id, title: 'Field PDF', kind: 'pdf', pages: [{ page: 1, text: 'Other animals' }, { page: 2, text: '鹭 visited the site' }] })
  const template = await request('POST', '/api/transformations', { name: 'Check report', prompt: 'Describe the observation.' })
  const link = `/api/notebooks/${a.id}/sources/${source.id}`
  const generated = await request('POST', `${link}/insights`, { transformation_id: template.id })
  assert.equal((await until(request, `/api/jobs/${generated.id}`, x => !['queued','running'].includes(x.status))).status, 'completed')
  const [insight] = await request('GET', `${link}/insights`)
  await request('DELETE', link)
  await rebuild()
  const done = await finished(request, await ask({ notebook_ids: [] }))
  assert.equal(done.status, 'completed', done.error)
  const citations = Object.fromEntries(done.result.citations.map(item => [item.kind, item]))
  assert.deepEqual([citations.source.id, citations.source.page], [source.id, 2])
  assert.equal(citations.note.id, n.id)
  assert.deepEqual([citations.insight.id, citations.insight.source_id], [insight.id, source.id])
  for (const id of [source.id, n.id, insight.id]) assert(!JSON.stringify(provider.calls).includes(id))
  assert.ok(citations.insight.excerpt_anchor)
  const [saved] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [a.id] })
  const detached = saved.origin.snapshots.find(item => item.kind === 'insight')
  assert.deepEqual([detached.source_id, detached.insight_id], [null, null])
  assert.equal(detached.content, citations.insight.content)

  const other = await book('另一份研究记录')
  await request('POST', `/api/notebooks/${other.id}/sources/${source.id}`, {})
  const [inScope] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [other.id] })
  const aligned = inScope.origin.snapshots.find(item => item.kind === 'insight')
  const resolved = await request('GET', `/api/notebooks/${other.id}/notes/${inScope.id}/citations/${aligned.label}/resolve`)
  assert.equal(resolved.open_current, true)
  assert.equal(resolved.insight_id, insight.id)
})

test('an uncited excerpt changed during later retrieval prevents further evidence disclosure', { timeout: 15_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { request, provider, book, note, rebuild, ask } = await setup(t, {
    reply: body => body.model === 'fixture-plan' ? strategy('heron', 'sparrow') : answer('One valid finding.', prompt(body).evidence.find(item => item.title === 'Cited').ref),
    beforeEmbed: async body => { if (body.input[0] === 'sparrow') { arrived.resolve(); await release.promise } },
  })
  const a = await book('Edit during query')
  const uncited = await note(a, 'Uncited', '鹭 UNCITED_MATERIAL')
  await note(a, 'Cited', '鹭 supported observation')
  await note(a, 'Later evidence', 'A sparrow on the ridge')
  await rebuild()
  const job = await ask({ notebook_ids: [a.id] })
  try {
    await stageReached(arrived)
    assert(JSON.stringify(provider.calls).includes('UNCITED_MATERIAL'))
    await request('PATCH', `/api/notes/${uncited.id}`, { content: 'New record' })
    await request('PATCH', `/api/notes/${uncited.id}`, { content: uncited.content })
  } finally { release.resolve() }
  const done = await finished(request, job)
  assert.equal(done.status, 'failed')
  assert.match(done.error, /证据.*已变化/)
  assert.equal(done.result, null)
  assert.deepEqual(provider.calls.map(call => call.body.model), ['fixture-plan', 'fixture-embedding', 'fixture-individual', 'fixture-embedding'])
  assert(!JSON.stringify(provider.calls).includes('Later evidence'))
})

test('relinking a cited source during synthesis rejects publication of the late reply', { timeout: 15_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { provider, request, book, rebuild, ask } = await setup(t, { reply: async body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    if (body.model === 'fixture-synthesis') { arrived.resolve(); await release.promise }
    return answer('A bird was recorded.', 1)
  } })
  const a = await book('Original link')
  const source = await request('POST', '/api/sources', { notebook_id:a.id, kind:'text', title:'Field document', content:'鹭 at the inlet' })
  await rebuild()
  const job = await ask({ notebook_ids: [a.id] })
  try {
    await stageReached(arrived)
    await assert.rejects(ask({ notebook_ids: [a.id] }), error => error.status === 409)
    const link = `/api/notebooks/${a.id}/sources/${source.id}`
    await request('DELETE', link)
    await request('POST', link, {})
  } finally { release.resolve() }
  const done = await finished(request, job)
  assert.equal(done.status, 'failed')
  assert.match(done.error, /证据.*已变化/)
  assert.equal(done.result, null)
  assert.equal(provider.calls.filter(call => call.body.model === 'fixture-synthesis').length, 1)
})

test('reopening after core termination does not replay a paid Ask or persist partial answers', { timeout: 15_000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  const { app, request, provider, book, note, rebuild, ask } = await setup(t, { reply: async body => {
    if (body.model === 'fixture-plan') return strategy('heron')
    if (body.model === 'fixture-synthesis') { arrived.resolve(); await release.promise }
    return answer('LIVE_ANSWER_NOT_PUBLISHED', 1)
  } })
  const a = await book('Interruption')
  await note(a, 'Evidence', '鹭 at dawn')
  await rebuild()
  const job = await ask({ notebook_ids: [a.id] })
  try {
    await stageReached(arrived)
    assert(JSON.stringify(await request('GET', url)).includes('LIVE_ANSWER_NOT_PUBLISHED'))
    const child = app.core.child
    const killed = once(child, 'exit')
    assert(child.kill('SIGKILL'))
    await killed
  } finally { release.resolve() }
  const reopened = await startCore(app.dataDir)
  try {
    const latest = await reopened.core.request('GET', url)
    assert.deepEqual([latest.id, latest.status, latest.phase, latest.result, latest.details], [job.id, 'failed', 'synthesis', null, undefined])
    assert.match(latest.error, /未自动重试/)
    assert.equal(provider.calls.length, 4)
    for (const name of (await readdir(app.dataDir)).filter(name => name.startsWith('notebook.sqlite3'))) {
      assert(!(await readFile(path.join(app.dataDir, name))).includes(Buffer.from('LIVE_ANSWER_NOT_PUBLISHED')))
    }
  } finally { await reopened.cleanup() }
})

test('Ask text and hybrid complete grounded research without an embedding model or vector index', { timeout: 15_000 }, async t => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    const system = body.messages[0].content
    if (system.startsWith('Ask planning')) return strategy('白鹭')
    const data = prompt(body)
    if (system.startsWith('Ask individual')) return answer('观测点记录了白鹭栖息。', ...data.evidence.map(item => item.ref))
    return answer('多处记录证实白鹭栖息。', ...data.answers[0].blocks[0].citations)
  } })
  t.after(async () => { await provider.close(); await app.cleanup() })
  const request = (method, p, body) => app.core.request(method, p, body)
  await request('POST', '/api/providers', {
    name: 'Chat-only provider',
    kind: 'openai',
    base_url: provider.base_url,
    chat_model: 'fixture-chat-only',
    embedding_model: '',
    is_default: true,
    api_key: 'chat-only-key',
  })
  const book = await request('POST', '/api/notebooks', { name: '无向量笔记本' })
  const note = await request('POST', '/api/notes', { notebook_id: book.id, title: '湿地记录', content: '清晨湿地浅滩出现三只白鹭栖息。' })
  for (const search_mode of ['text', 'hybrid']) {
    const job = await request('POST', url, { question: '湿地有哪些鸟类？', notebook_ids: [book.id], search_mode })
    const done = await finished(request, job)
    assert.equal(done.status, 'completed', done.error)
    assert.equal(done.result.outcome, 'answered')
    assert.deepEqual(done.result.citations.map(hit => hit.id), [note.id])
  }
  assert(!provider.calls.some(call => call.path.endsWith('/embeddings')))
})

test('Ask gives the model and saved citations the matching passage beyond the excerpt prefix', { timeout: 15_000 }, async t => {
  const fact = '仪器 ZR-77 的读数为 37 mV。'
  const content = `旧编号仅供比对 xzr-77x。 ${'🧪无关前文'.repeat(195)}${fact}`
  const terms = ['zr-77', 'unlisted zr-77']
  const { request, provider, book, note, ask } = await setup(t, {
    reply: body => {
      if (body.model === 'fixture-plan') return strategy(...terms)
      if (body.model === 'fixture-individual') {
        const match = prompt(body).evidence.find(item => item.excerpt.includes(fact))
        return match ? answer('读数为 37 mV。', match.ref) : '{"blocks":[]}'
      }
      const { answers } = prompt(body)
      return answer('记录中的仪器读数为 37 mV。', ...answers.flatMap(item => item.blocks.flatMap(block => block.citations)))
    },
  })
  const included = await book('现场读数')
  const excluded = await book('其他范围')
  const evidence = await note(included, '完整记录', content)
  await note(excluded, '范围外记录', '仪器 ZR-77：PRIVATE_OUTSIDE。')
  const done = await finished(request, await ask({ notebook_ids: [included.id], search_mode: 'text' }))
  assert.equal(done.status, 'completed', done.error)
  assert.equal(done.result.outcome, 'answered')
  assert.deepEqual(done.result.citations.map(item => item.id), [evidence.id, evidence.id])

  const sent = provider.calls.filter(call => call.body.model === 'fixture-individual').map(call => prompt(call.body))
  assert.deepEqual(sent.map(item => item.term), terms)
  for (const [index, input] of sent.entries()) {
    assert.equal(input.evidence.length, 1)
    const excerpt = input.evidence[0].excerpt
    assert(excerpt.includes(fact))
    assert(content.includes(excerpt), 'the model must receive a contiguous original excerpt')
    assert([...excerpt].length <= 800)
    assert.equal(done.result.citations[index].content, excerpt)
  }
  assert(!provider.calls.some(call => call.path.endsWith('/embeddings')))
  assert(!JSON.stringify(provider.calls).includes('PRIVATE_OUTSIDE'))
  const [saved] = await request('POST', `${url}/${done.id}/save`, { notebook_ids: [included.id] })
  const stored = await request('GET', `/api/notes/${saved.id}`)
  assert(stored.content.includes(sent[0].evidence[0].excerpt))
})

// R2-T09. Opening a citation in a committed Ask result goes through the server
// resolver: it re-checks the saved excerpt against the current record and only
// opens the current text when the excerpt still stands. A changed page, an
// edited note or an unlinked source keeps showing the answer-time snapshot
// instead of silently jumping to different words; a forged job or ref is not a
// resolvable citation at all.
test('R2-T09: an Ask citation resolves on the server and never silently jumps to changed text', { timeout: 45_000 }, async t => {
  const { app, request, book, rebuild, ask } = await setup(t, { reply: body => {
    const input = prompt(body)
    if (body.model === 'fixture-plan') return strategy('observation')
    if (body.model === 'fixture-individual') return answer('Field note.', ...input.evidence.map(item => item.ref))
    return answer('Grounded.', ...[...new Set(input.answers.flatMap(item => item.blocks.flatMap(block => block.citations)))])
  } })
  const a = await book('A')
  const source = await request('POST', '/api/sources', { notebook_id: a.id, title: '网页记录', kind: 'web', url: 'https://example.org/page', content: 'OLD_SENTINEL 观测记录。' })
  const note = await request('POST', '/api/notes', { notebook_id: a.id, title: '现场笔记', content: 'NOTE_SENTINEL 观测。' })
  await rebuild()
  const job = await finished(request, await ask({ notebook_ids: [a.id] }))
  assert.equal(job.status, 'completed', job.error)
  const refOf = kind => job.result.citations.find(item => item.kind === kind).ref
  const resolve = ref => request('GET', `${url}/${job.id}/citations/${ref}/resolve`)

  // Untouched records resolve to the current text.
  const sourceRef = refOf('source')
  const noteRef = refOf('note')
  const current = await resolve(sourceRef)
  assert.equal(current.status, 'current_text_match')
  assert.equal(current.open_current, true)
  assert.ok(current.citation.content.includes('OLD_SENTINEL'))
  assert.equal((await resolve(noteRef)).status, 'current_text_match')

  // The page moves on to v2: the old citation shows its own snapshot and does
  // not open the new words.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const next = 'NEW_SENTINEL 改版后的正文。'
    const hash = createHash('sha256').update(next).digest('hex')
    db.prepare('UPDATE sources SET content=?, content_hash=? WHERE id=?').run(next, hash, source.id)
    db.prepare('UPDATE chunks SET content=?, content_hash=? WHERE source_id=?').run(next, hash, source.id)
  } finally { db.close() }
  const stale = await resolve(sourceRef)
  assert.equal(stale.status, 'snapshot_only')
  assert.equal(stale.open_current, false)
  assert.ok(stale.citation.content.includes('OLD_SENTINEL'))
  assert.ok(!JSON.stringify(stale).includes('NEW_SENTINEL'), 'the changed text must not leak through the resolution')

  // An edited note is its own snapshot too.
  await request('PATCH', `/api/notes/${note.id}`, { content: 'NOTE_SENTINEL 已改写的笔记。' })
  const edited = await resolve(noteRef)
  assert.equal(edited.status, 'snapshot_only')
  assert.equal(edited.open_current, false)
  assert.ok(edited.citation.content.includes('NOTE_SENTINEL'))

  // Unlinking the source leaves no current record to open.
  await request('DELETE', `/api/notebooks/${a.id}/sources/${source.id}`)
  const detached = await resolve(sourceRef)
  assert.ok(['snapshot_only', 'unavailable'].includes(detached.status), detached.status)
  assert.equal(detached.open_current, false)
  assert.ok(detached.citation.content.includes('OLD_SENTINEL'))

  // Forged ids are not citations.
  await assert.rejects(resolve(9999), error => error.status === 404)
  await assert.rejects(request('GET', `${url}/does-not-exist/citations/1/resolve`), error => error.status === 404)
  const indexJob = await request('POST', '/api/search/index', {})
  await assert.rejects(request('GET', `${url}/${indexJob.id}/citations/1/resolve`), error => error.status === 404)
})

// R2-T11. The final synthesis may withdraw the individual findings: an answer
// of "the evidence does not establish this" is a valid, saveable refusal, not a
// failed run and not a reason to resurrect the withdrawn blocks. Supported
// parts plus a gap stay a partial answer; garbled output still fails.
test('R2-T11: a synthesis that withdraws its findings saves a clean refusal', { timeout: 30_000 }, async t => {
  const findings = 'Dry calibration response 42 ms.'
  const gap = 'The evidence concerns dry conditions and cannot establish wet performance.'
  let synthesis = 'withdraw'
  const { request, book, note, ask } = await setup(t, { reply: body => {
    const data = prompt(body)
    if (body.model === 'fixture-plan') return strategy('校准')
    if (body.model === 'fixture-individual') {
      return JSON.stringify({ blocks: [{ text: findings, citations: [data.evidence[0].ref] }] })
    }
    if (synthesis === 'withdraw') return JSON.stringify({ blocks: [], gaps: [{ kind: 'unsupported', text: gap }], conflicts: [] })
    if (synthesis === 'partial') return JSON.stringify({ blocks: [{ text: findings, citations: [data.answers.find(answer => answer.blocks.length).blocks[0].citations[0]] }], gaps: [{ kind: 'unsupported', text: gap }] })
    return '不是 JSON 的乱码'
  } })
  const bookA = await book('撤回检验')
  await note(bookA, '干燥记录', '干燥条件下校准响应 42 ms。')
  const question = '校准响应是多少？'
  const run = () => ask({ notebook_ids: [bookA.id], search_mode: 'text', question }).then(job => finished(request, job))

  const withdrawn = await run()
  assert.equal(withdrawn.status, 'completed', withdrawn.error)
  assert.equal(withdrawn.result.outcome, 'no_evidence')
  assert.deepEqual(withdrawn.result.blocks, [], 'a withdrawn finding must not be restored as the answer')
  assert.deepEqual(withdrawn.result.citations, [])
  assert.deepEqual(withdrawn.result.gaps, [{ kind: 'unsupported', text: gap }])
  assert.match(withdrawn.result.refusal, /依据不足|足够证据/)
  assert.equal(withdrawn.result.answers.length, 1)
  assert.deepEqual(withdrawn.result.answers[0].blocks.map(block => block.text), [findings],
    'the individual findings stay in the audit trail')
  assert.equal(withdrawn.result.answers[0].blocks[0].citations.length, 1)
  const [saved] = await request('POST', `${url}/${withdrawn.id}/save`, { notebook_ids: [bookA.id] })
  const noteDetail = await request('GET', `/api/notes/${saved.id}`)
  assert.match(noteDetail.content, new RegExp(question))
  assert.match(noteDetail.content, /依据不足|足够证据/)
  assert.deepEqual(noteDetail.origin.snapshots, [])

  synthesis = 'partial'
  const partial = await run()
  assert.equal(partial.status, 'completed', partial.error)
  assert.equal(partial.result.outcome, 'partial_evidence')
  assert.deepEqual(partial.result.blocks.map(block => block.text), [findings])
  assert.deepEqual(partial.result.gaps, [{ kind: 'unsupported', text: gap }])

  synthesis = 'garbled'
  const failed = await run()
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /无效|汇总/)
  assert.equal(failed.result, null)
})
