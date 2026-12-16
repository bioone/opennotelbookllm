// R4-T12. A report carries an evidence plan before it is written: what was
// read, what stayed unread, where two sources disagree, which source version
// each outline claim points at, and how many calls/bytes the chosen depth tier
// may spend. Every assertion below runs on the real HTTP path against a local
// fixture provider, and the provider endpoint is the receiver that measures the
// request that actually left the core.
//
// The six conditions from the card:
//   (a) explicit read/unread accounting equals the set actually sent;
//   (b) two framings of one question are explained, not averaged;
//   (c) claim outline items point at a legal source version plus limitations;
//   (d) switching the purpose changes the outline inside the same budget;
//   (e) quick/guided/deep never exceed their request budgets;
//   (f) a >50k-char or unparseable source is reported as not fully read.
// The integrator extension is covered too: a personal annotation travels as
// evidence, is named in coverage, and an edit/deletion cannot silently change
// an existing plan.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { startCore } from './fixtures.mjs'
import { budgetProvider, outboundBytes, outputReserve } from './budget-fixture.mjs'

// Real provider request bodies are part of the evidence (the endpoint is the
// receiver). Set ON_R4_12_DUMP to a path to save them; nothing else changes.
const recorded = []

const WINDOW = 262144
const TIERS = {
  quick: { calls: 1, input: 6000, output: 1200 },
  guided: { calls: 3, input: 14000, output: 4000 },
  deep: { calls: 8, input: 64000, output: 14000 },
}
const REPLY = '## 判断\n依据已读片段给出结论 [1]。\n\n## 口径与差异\n两篇资料的条件不同，结论不能相互抵消 [1]。\n\n## 未读与未解\n未读资料不能当作全文 [1]。\n'

async function setup(t, { reply = REPLY, window = WINDOW } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await budgetProvider({ window, reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-T12 fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'r4-12-fixture', is_default: true, source_chat_context_tokens: window,
  })
  const book = await request('POST', '/api/notebooks', { name: '证据计划' })
  const chatCalls = () => provider.calls.filter(call => call.kind === 'chat')
  t.after(async () => {
    if (!process.env.ON_R4_12_DUMP) return
    recorded.push({
      test: t.name,
      provider: provider.base_url,
      calls: chatCalls().map(call => ({
        path: call.path,
        max_tokens: call.body?.max_tokens ?? null,
        messages: call.body?.messages ?? [],
      })),
    })
    await mkdir(path.dirname(process.env.ON_R4_12_DUMP), { recursive: true })
    await writeFile(process.env.ON_R4_12_DUMP, JSON.stringify({ platform: process.platform, node: process.version, cases: recorded }, null, 2) + '\n')
  })
  return { app, request, provider, book, chatCalls }
}

async function addSource(request, book, title, content) {
  return request('POST', '/api/sources', { notebook_id: book.id, title, kind: 'text', content })
}

async function sourceChunks(request, id) {
  const detail = await request('GET', `/api/sources/${id}`)
  return { version: detail.source.version_id, chunks: detail.chunks }
}

function filler(prefix, index, sentences = 14) {
  return `记录 ${index} ${prefix}：传感器 SENTINEL-${index} 在干燥条件下响应时间保持稳定，结论支持当前方案 [${index}]。` +
    '补充说明：该判断只适用于本次测试条件，不能外推。'.repeat(sentences)
}

/** A member source with no parsable text: the import happened, extraction did not. */
function insertUnparseableSource(app, book) {
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  const id = '00000000-0000-4000-8000-0000000000ff'
  try {
    db.prepare(`INSERT INTO sources(id,title,kind,url,content,pages,identity_key,content_hash,status,created_at,updated_at)
      VALUES(?,?,?,NULL,?,?,?,?,?,?,?)`)
      .run(id, '不可解析扫描件', 'text', '', '[]', `key-${id}`, `hash-${id}`, 'failed', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
    db.prepare('INSERT INTO notebook_sources(notebook_id,source_id) VALUES(?,?)').run(book.id, id)
  } finally { db.close() }
  return id
}

test('R4-T12(a): read/unread accounting equals the set actually sent to the model', { timeout: 60_000 }, async t => {
  const { request, provider, book, chatCalls } = await setup(t)
  const sources = []
  for (let index = 1; index <= 8; index++) {
    sources.push(await addSource(request, book, `观测记录 ${index}`, filler('响应时间观测', index)))
  }
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '覆盖核验', question: '传感器在干燥条件下是否支持当前方案？',
    source_ids: sources.map(source => source.id), purpose: 'learning', depth: 'quick',
  })
  const coverage = created.coverage
  assert.ok(coverage && coverage.version === 1, 'the report carries an explicit coverage receipt')
  assert.equal(coverage.total_sources, 8)
  assert.equal(coverage.sent.length, coverage.sent_chunks)
  assert.ok(coverage.sent_chunks >= 1, 'at least one chunk is sent')
  assert.ok(coverage.unread_sources >= 1, `expected unread sources, got ${JSON.stringify(coverage)}`)
  assert.equal(coverage.mode, 'partial')
  assert.equal(coverage.claimed_full_text, false)
  assert.ok(coverage.read_percent < 100, 'a partial read can never be 100%')
  console.log(`[R4-T12] (a) quick coverage=${JSON.stringify({ mode: coverage.mode, read_percent: coverage.read_percent, read_sources: coverage.read_sources, total_sources: coverage.total_sources, sent_chunks: coverage.sent_chunks, total_chunks: coverage.total_chunks, unread: coverage.unread.length })}`)

  const prompt = JSON.stringify(chatCalls().at(-1).body)
  const details = await Promise.all(sources.map(source => sourceChunks(request, source.id)))
  const chunkById = new Map(details.flatMap(detail => detail.chunks.map(chunk => [chunk.id, chunk])))
  // Every sent chunk really is in the provider request. A full chunk travels in
  // full; a chunk the budget could only fit as a bounded excerpt (the receipt
  // says so with `clipped` and the coverage reports it as not fully read) must
  // still contribute a real contiguous excerpt of its own text, never another
  // chunk's or invented text.
  for (const entry of coverage.sent) {
    const chunk = chunkById.get(entry.chunk_id)
    assert.ok(chunk, `sent chunk ${entry.chunk_id} must belong to a selected source`)
    if (!entry.clipped) {
      assert.ok(prompt.includes(chunk.content), `sent chunk ${entry.chunk_id} must appear in the request`)
    } else {
      assert.ok(coverage.clipped_chunks >= 1, 'a clipped entry must be counted as clipped')
      assert.equal(entry.excerpt_hash?.length, 64, 'a clipped entry names its excerpt digest')
      let found = false
      for (let start = 0; start + 120 <= chunk.content.length && !found; start += 120) {
        found = prompt.includes(chunk.content.slice(start, start + 120))
      }
      assert.ok(found, `clipped chunk ${entry.chunk_id} must send a contiguous excerpt of its own content`)
      const row = coverage.sources.find(source => source.source_id === entry.source_id)
      assert.equal(row?.fully_read, false, 'a clipped chunk can never make its source fully read')
    }
  }
  assert.equal(coverage.clipped_chunks, coverage.sent.filter(entry => entry.clipped).length)
  // Every unsent chunk never left the core.
  const sentIds = new Set(coverage.sent.map(entry => entry.chunk_id))
  for (const detail of details) {
    for (const chunk of detail.chunks) {
      if (!sentIds.has(chunk.id)) {
        assert.ok(!prompt.includes(chunk.content), `unread chunk ${chunk.id} must never be sent`)
      }
    }
  }
  // The full-text claim is only possible when nothing is unread.
  const tiny = await addSource(request, book, '唯一小记录', '唯一结论 TINY-MARKER 42 ms，只测了一次。')
  const full = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '完整覆盖', question: '唯一结论是什么？',
    source_ids: [tiny.id], purpose: 'learning', depth: 'deep',
  })
  assert.equal(full.coverage.mode, 'complete')
  assert.equal(full.coverage.read_percent, 100)
  assert.equal(full.coverage.claimed_full_text, true)
  assert.deepEqual(full.coverage.unread, [])
  const fullPrompt = JSON.stringify(chatCalls().at(-1).body)
  assert.ok(fullPrompt.includes('TINY-MARKER'))
})

test('R4-T12(b): sources that disagree are explained in the plan before any averaging', { timeout: 60_000 }, async t => {
  const { request, book } = await setup(t)
  const dry = await addSource(request, book, '方案评估（干燥）', '在干燥条件下，传感器响应时间为 80 ms，结论支持更换方案。只测了一台设备，不能外推。')
  const wet = await addSource(request, book, '方案评估（湿润）', '在湿润条件下，传感器响应时间为 120 ms，结论不支持更换方案。')
  const planBody = {
    kind: 'report', title: '方案比较', question: '干燥与湿润条件下是否支持更换方案？',
    source_ids: [dry.id, wet.id], purpose: 'decision', depth: 'guided',
  }
  const plan = await request('POST', `/api/notebooks/${book.id}/report-plans`, planBody)
  assert.equal(plan.version, 1)
  assert.ok(plan.contradictions.length >= 1, `expected a stated difference: ${JSON.stringify(plan)}`)
  const conflict = plan.contradictions[0]
  assert.deepEqual(
    conflict.sides.map(side => side.source_id).sort(),
    [dry.id, wet.id].sort(),
  )
  const difference = plan.outline.find(item => item.intent === 'difference')
  assert.ok(difference, 'the outline must state the difference as its own item')
  assert.match(JSON.stringify(difference), /干燥/)
  assert.match(JSON.stringify(difference), /湿润/)

  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, { ...planBody, plan_digest: plan.digest })
  assert.ok(created.plan.contradictions.length >= 1, 'the generated revision keeps the stated difference')
  assert.ok(created.plan.outline.some(item => item.intent === 'difference'))
  assert.equal(created.plan.digest, plan.digest)
})

test('R4-T12(c): claim items point at a legal source version and keep their limitations', { timeout: 60_000 }, async t => {
  const { request, book } = await setup(t)
  const source = await addSource(
    request, book, '延迟记录',
    '在干燥条件下，传感器响应时间为 80 ms。只测了一台设备，不能外推。湿润条件下的响应时间为 120 ms。',
  )
  const plan = await request('POST', `/api/notebooks/${book.id}/report-plans`, {
    kind: 'report', title: '延迟计划', question: '传感器响应时间是多少？',
    source_ids: [source.id], purpose: 'learning', depth: 'guided',
  })
  const detail = await sourceChunks(request, source.id)
  assert.ok(detail.version, 'a source imported through the API carries a parse version')
  const items = plan.outline.filter(item => item.evidence.length > 0)
  assert.ok(items.length >= 1, 'the outline carries claim items')
  for (const item of items) {
    for (const entry of item.evidence) {
      assert.equal(entry.kind, 'source')
      assert.equal(entry.version_legal, true, `${JSON.stringify(entry)} must point at a legal version`)
      assert.equal(entry.source_version_id, detail.version)
      assert.ok(detail.chunks.some(chunk => chunk.id === entry.chunk_id))
    }
  }
  const limited = plan.outline.find(item => item.limits.some(limit => String(limit).includes('不能外推')))
  assert.ok(limited, `the limitations must stay on the item: ${JSON.stringify(plan.outline)}`)
  const claims = (plan.claims || []).filter(claim => claim.kind === 'claim')
  assert.ok(claims.length >= 1)
  assert.ok(claims.every(claim => claim.source_version_id === detail.version))
  assert.ok(plan.evidence_pack.claims.length === plan.claims.length)
})

test('R4-T12(d): switching purpose changes the outline inside the same budget, and the digest confirms it', { timeout: 60_000 }, async t => {
  const { request, provider, book, chatCalls } = await setup(t)
  const first = await addSource(request, book, '稳定记录', '在常温条件下样品稳定，测量值 42 mg。只测了一个批次，不能外推。')
  const second = await addSource(request, book, '不稳定记录', '在常温条件下样品不稳定，测量值 7 mg。')
  const base = { kind: 'report', title: '用途对比', question: '样品是否稳定？', source_ids: [first.id, second.id], depth: 'guided' }
  const learning = await request('POST', `/api/notebooks/${book.id}/report-plans`, { ...base, purpose: 'learning' })
  const decision = await request('POST', `/api/notebooks/${book.id}/report-plans`, { ...base, purpose: 'decision' })
  assert.equal(learning.purpose, 'learning')
  assert.equal(decision.purpose, 'decision')
  assert.notDeepEqual(
    learning.outline.map(item => item.heading),
    decision.outline.map(item => item.heading),
  )
  assert.ok(learning.outline.some(item => item.intent === 'self_check'), 'a learning report ends in self-check')
  assert.equal(decision.outline.some(item => item.intent === 'decision'), true, 'a decision report ends in an action item')
  assert.deepEqual(
    { tier: learning.budget.tier, calls: learning.budget.calls_limit, input: learning.budget.input_limit, output: learning.budget.output_limit, effective: learning.budget.input_effective },
    { tier: decision.budget.tier, calls: decision.budget.calls_limit, input: decision.budget.input_limit, output: decision.budget.output_limit, effective: decision.budget.input_effective },
    'the purpose does not widen the tier budget',
  )
  assert.equal(learning.budget.within_budget, true)
  assert.equal(decision.budget.within_budget, true)

  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    ...base, purpose: 'decision', plan_digest: decision.digest,
  })
  assert.equal(created.plan.purpose, 'decision')
  assert.equal(created.plan.digest, decision.digest)
  // The user check: compare the confirmed outline with what was actually sent.
  const sent = new Set(created.plan.coverage.sent.map(entry => entry.chunk_id))
  assert.ok(sent.size >= 1)
  assert.ok(Array.isArray(created.plan.follow.addressed))
  assert.ok(Array.isArray(created.plan.follow.missing))
  assert.ok(created.plan.follow.addressed.length + created.plan.follow.missing.length === created.plan.outline.length)
  const callsBefore = chatCalls().length
  await assert.rejects(
    request('POST', `/api/notebooks/${book.id}/artifacts`, { ...base, purpose: 'decision', plan_digest: '0'.repeat(64) }),
    error => error.status === 409 && /大纲|计划/.test(error.message),
  )
  assert.equal(chatCalls().length, callsBefore, 'a stale plan digest never reaches the model')
  assert.equal(provider.rejections.length, 0)
})

test('R4-T12(e): quick, guided and deep each stay inside their own request budget', { timeout: 120_000 }, async t => {
  const { request, provider, book, chatCalls } = await setup(t)
  const sources = []
  for (let index = 1; index <= 12; index++) {
    sources.push(await addSource(request, book, `预算资料 ${index}`, filler('预算观测', index, 14)))
  }
  const seen = {}
  for (const [tier, caps] of Object.entries(TIERS)) {
    const before = chatCalls().length
    const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
      kind: 'report', title: `${tier} 报告`, question: '传感器在干燥条件下是否支持当前方案？',
      source_ids: sources.map(source => source.id), purpose: 'learning', depth: tier,
    })
    const calls = chatCalls().slice(before)
    assert.equal(calls.length, 1, `${tier}: one generation call`)
    assert.ok(calls.length <= caps.calls, `${tier}: call limit`)
    const body = calls[0].body
    const bytes = outboundBytes(body)
    assert.ok(bytes <= caps.input, `${tier}: request ${bytes} bytes exceeds the ${caps.input}-byte input ceiling`)
    assert.equal(body.max_tokens, Math.min(caps.output, outputReserve(WINDOW)), `${tier}: output reserve is the smaller of tier and window`)
    assert.equal(created.plan.budget.tier, tier)
    assert.equal(created.plan.budget.calls_limit, caps.calls)
    assert.equal(created.plan.budget.input_limit, caps.input)
    assert.equal(created.plan.budget.within_budget, true)
    assert.equal(created.plan.budget.input_used, bytes, 'the plan accounts for exactly the bytes that left')
    seen[tier] = { sent: created.coverage.sent_chunks, mode: created.coverage.mode, bytes }
    console.log(`[R4-T12] (e) ${tier} calls=${calls.length} bytes=${bytes} max_tokens=${body.max_tokens} sent=${created.coverage.sent_chunks}/${created.coverage.total_chunks} mode=${created.coverage.mode} read_percent=${created.coverage.read_percent}`)
  }
  assert.ok(seen.quick.sent < 12, 'quick cannot read every source')
  assert.ok(seen.guided.sent > seen.quick.sent, 'guided reads strictly more than quick')
  assert.ok(seen.deep.sent > seen.guided.sent, 'deep reads strictly more than guided')
  assert.equal(seen.deep.mode, 'complete', 'deep fits the whole scope')
  assert.equal(seen.deep.sent, 12)
  assert.equal(seen.quick.mode, 'partial')
  assert.equal(seen.guided.mode, 'partial')
  assert.equal(provider.rejections.length, 0)
})

test('R4-T12(f): a >50k source and an unparseable source are named as not fully read', { timeout: 60_000 }, async t => {
  const { request, app, book, chatCalls } = await setup(t)
  // Every paragraph carries a unique marker so an unread chunk can never be
  // "present" merely through the chunker's boundary overlap.
  const paragraphs = Array.from({ length: 80 }, (_, index) =>
    `HUNK-${index} 长文档观测数据，响应时间保持稳定。` + '补充观测记录。'.repeat(90))
  const hugeBody = `${paragraphs.join('\n')}\nTAIL-ONLY-MARKER`
  assert.ok(hugeBody.length > 50_000)
  const huge = await addSource(request, book, '超长文档', hugeBody)
  const small = await addSource(request, book, '小记录', '短记录中的结论 SHORT-MARKER 支持当前方案。')
  const broken = insertUnparseableSource(app, book)
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '长文档核验', question: '长文档中的观测结论是什么？',
    source_ids: [huge.id, small.id, broken], purpose: 'learning', depth: 'deep',
  })
  const coverage = created.coverage
  assert.equal(coverage.mode, 'partial')
  assert.equal(coverage.claimed_full_text, false)
  assert.ok(coverage.read_percent < 100)
  const hugeRow = coverage.sources.find(row => row.source_id === huge.id)
  assert.ok(hugeRow, 'the long source is named')
  assert.equal(hugeRow.fully_read, false)
  assert.ok(hugeRow.unread_chunk_ranges.length >= 1, 'the unread part is explicit as ranges')
  const brokenRow = coverage.sources.find(row => row.source_id === broken)
  assert.ok(brokenRow, 'the unparseable source is named')
  assert.equal(brokenRow.sent_chunks, 0)
  assert.ok(
    coverage.unread.some(entry => entry.source_id === broken && ['no_readable_text', 'not_ready'].includes(entry.reason)),
    `the unparseable reason is explicit: ${JSON.stringify(coverage.unread)}`,
  )
  // The prompt is measured with the endpoint's own bytes: the exact chunks the
  // receipt calls unread are the exact chunks that never left.
  const prompt = JSON.stringify(chatCalls().at(-1).body)
  const detail = await sourceChunks(request, huge.id)
  for (const [start, end] of hugeRow.unread_chunk_ranges) {
    for (let ordinal = start; ordinal <= end; ordinal++) {
      const chunk = detail.chunks[ordinal - 1]
      assert.ok(chunk, `chunk ${ordinal} exists`)
      assert.ok(!prompt.includes(chunk.content), `unread chunk ${ordinal} must not be sent`)
    }
  }
  assert.ok(prompt.includes('SHORT-MARKER'))
  console.log(`[R4-T12] (f) huge unread_ranges=${JSON.stringify(hugeRow.unread_chunk_ranges)} read_percent=${coverage.read_percent} broken_reason=${coverage.unread.find(entry => entry.source_id === broken)?.reason}`)
})

test('R4-T12 notes: an annotation travels as evidence, is named, and an edit cannot silently change the plan', { timeout: 90_000 }, async t => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, app, book, chatCalls } = await setup(t, {
    reply: async body => {
      arrived.resolve()
      await release.promise
      return REPLY
    },
  })
  const dry = await addSource(request, book, '论文甲', '在干燥条件下，传感器响应时间为 80 ms，结论支持更换方案。')
  const wet = await addSource(request, book, '论文乙', '在湿润条件下，传感器响应时间为 120 ms，结论不支持更换方案。')
  const note = await request('POST', '/api/notes', {
    notebook_id: book.id, title: '我的批注', content: 'NOTE-MARKER 我怀疑湿润条件的那组样本量不足，先不要据此决定。',
  })
  const plan = await request('POST', `/api/notebooks/${book.id}/report-plans`, {
    kind: 'report', title: '带批注的比较', question: '是否更换方案？',
    source_ids: [dry.id, wet.id], purpose: 'decision', depth: 'guided',
  })
  assert.equal(plan.notes.length, 1, 'the personal annotation is part of the plan')
  assert.equal(plan.notes[0].note_id, note.id)
  assert.equal(plan.notes[0].read, true)
  assert.match(JSON.stringify(plan.notes[0].excerpt), /NOTE-MARKER/)
  const noteRow = plan.coverage.sources.find(row => row.kind === 'note')
  assert.ok(noteRow, 'coverage names the annotation')
  assert.equal(noteRow.source_title, '我的批注')
  assert.ok(plan.coverage.sent.some(entry => entry.kind === 'note' && entry.note_id === note.id))
  assert.ok(plan.outline.some(item => item.intent === 'limits'), 'the annotation is offered to the risk item')

  // A preview digest is a promise about the plan; editing the note before the
  // paid call must break the promise instead of silently rewriting it.
  await assert.rejects(
    (async () => {
      const pending = request('POST', `/api/notebooks/${book.id}/artifacts`, {
        kind: 'report', title: '带批注的比较', question: '是否更换方案？',
        source_ids: [dry.id, wet.id], purpose: 'decision', depth: 'guided', plan_digest: plan.digest,
      })
      await arrived.promise
      await request('PATCH', `/api/notes/${note.id}`, { title: '我的批注', content: 'NOTE-MARKER-EDITED 我改了想法。' })
      release.resolve()
      return pending
    })(),
    error => error.status === 409 && /批注|计划/.test(error.message),
  )

  // The successful path: the annotation arrives at the provider with its own ref.
  const fresh = await request('POST', `/api/notebooks/${book.id}/report-plans`, {
    kind: 'report', title: '带批注的比较', question: '是否更换方案？',
    source_ids: [dry.id, wet.id], purpose: 'decision', depth: 'guided',
  })
  const generation = request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '带批注的比较', question: '是否更换方案？',
    source_ids: [dry.id, wet.id], purpose: 'decision', depth: 'guided', plan_digest: fresh.digest,
  })
  const created = await generation
  assert.ok(created.plan.notes.length >= 1, 'the published revision keeps the annotation stamp')
  const noteEntry = created.coverage.sent.find(entry => entry.kind === 'note')
  assert.ok(noteEntry, 'the annotation was actually selected as evidence')
  const prompt = JSON.stringify(chatCalls().at(-1).body)
  assert.ok(prompt.includes('NOTE-MARKER'), 'the annotation reached the model with its own ref')

  // After publication, the stored plan never claims a newer edit is the
  // annotation it originally quoted; the state says so explicitly.
  await request('PATCH', `/api/notes/${note.id}`, { title: '我的批注', content: 'NOTE-MARKER-EDITED-AGAIN 又改了一次。' })
  const reloaded = await request('GET', `/api/artifacts/${created.artifact.id}`)
  assert.ok(reloaded.plan.notes.length >= 1)
  assert.equal(reloaded.plan.notes[0].state, 'edited')
  assert.match(JSON.stringify(reloaded.plan.notes[0].excerpt), /NOTE-MARKER/, 'the snapshot keeps what was read')
  await request('DELETE', `/api/notes/${note.id}`)
  const deleted = await request('GET', `/api/artifacts/${created.artifact.id}`)
  assert.equal(deleted.plan.notes[0].state, 'deleted')
})
