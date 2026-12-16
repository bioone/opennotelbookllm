// R3-T18 follow-up (joint R4-T18/R4-T11): the style blind-review transaction
// boundaries from the 2026-12-16 review, promoted to a formal test:
//
//   a) a normal pair dispatches exactly two calls and the ledger counts both;
//   b) with the notebook request cap at zero the review is refused before any
//      dispatch and no result is stored;
//   c) a sample withdrawn while the control draft is in flight aborts the pair:
//      the withdrawn text never reaches the model and no decision is published;
//   d) deleting the notebook removes the authorship and style documents, so a
//      sealed blind draft cannot survive its book;
//   e) a review whose two dispatches are not both available is not stored.
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const tag = 'DRAFTMARKER'
const sampleTag = 'AUTHORTESTONLY'
const statement = `${tag} 实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。`

async function setup(t, { reviewReply = null } = {}) {
  const app = await startCore()
  let withdraw
  let lateWithdraw
  let unlink
  let reviewCalls = 0
  let firstAck = false
  const provider = await mockProvider({ reply: async body => {
    const text = JSON.stringify(body.messages ?? [])
    if (!text.includes('只重写')) return `## 判断\n${statement}`
    reviewCalls += 1
    if (unlink && reviewCalls === 1) {
      const invoke = unlink
      unlink = null
      await invoke()
      firstAck = true
    }
    if (lateWithdraw && reviewCalls === 2) {
      const invoke = lateWithdraw
      lateWithdraw = null
      await invoke()
      firstAck = true
    }
    if (withdraw) {
      const invoke = withdraw
      withdraw = null
      await invoke()
      firstAck = true
    }
    if (reviewReply) return reviewReply(reviewCalls, text)
    return (text.includes('lead_with_conclusion') ? '先给判断。' : '') + statement
  } })
  t.after(async () => { await provider.close(); await app.cleanup() })
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'R3-T18 文风', kind: 'openai', base_url: provider.base_url, chat_model: 'r3-t18-style', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: '文风事务本' })
  const base = `/api/notebooks/${book.id}`
  const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '样本资料', kind: 'text', content: '实验测得延迟 42 ms。只测了一台设备，不能外推。' })
  const report = await request('POST', `${base}/artifacts`, { kind: 'report', title: '记录', source_ids: [source.id] })
  const note = (title, content) => request('POST', '/api/notes', { notebook_id: book.id, title, content })
  const genre = workId => request('POST', `${base}/style-genre`, { work_id: workId, genre: 'brief' })
  for (const label of ['甲', '乙', '丙']) {
    const created = await note(label, `${label}站的演示笔记，仅用作本次临时试验。`)
    await request('POST', `${base}/edit-signals`, { work_id: created.id, intent: 'preference', slot: 'opening', action: 'lead_with_conclusion' })
    await genre(created.id)
  }
  const { rules } = await request('GET', `${base}/style-rules?genre=brief`)
  const rule = rules.find(item => item.action === 'lead_with_conclusion')
  assert.equal(rule.state, 'needs_confirmation')
  await request('POST', `${base}/style-rules/${rule.id}/decision`, { decision: 'accept' })
  const work = await note('风格样本', `${sampleTag} 我写项目简报时习惯先讲结果，然后用具体例子表达判断。`)
  await genre(work.id)
  const revision = (await request('GET', `/api/notes/${work.id}/revisions`)).revisions[0]
  const admission = await request('POST', `${base}/writing-samples`, { work_id: work.id, revision_id: revision.id, declared: true })
  assert.ok(admission.trusted)
  const samplePath = `${base}/writing-samples/${admission.sample.id}`
  const draft = { artifact_id: report.artifact.id, revision_id: report.revision.id, section_id: report.sections[0].id, genre: 'brief' }
  const attempt = async run => {
    try { return await run() } catch (error) { return { error: error.code, http: error.status } }
  }
  const compare = async includeExamples => {
    const before = (await request('GET', `${base}/usage`)).request_count
    const calls = provider.calls.length
    const out = await attempt(() => request('POST', `${base}/style-reviews`, { ...draft, include_examples: includeExamples }))
    const dispatches = provider.calls.slice(calls)
    return {
      saved: Boolean(out.review_id),
      http: out.http,
      error: out.error,
      actual: dispatches.length,
      ledgerDelta: (await request('GET', `${base}/usage`)).request_count - before,
      containsSample: dispatches.map(call => JSON.stringify(call.body.messages).includes(sampleTag)),
      equivalent: out.rigor?.equivalent,
    }
  }
  return {
    app, request, provider, book, base, compare, attempt, draft,
    armWithdrawal: () => { withdraw = () => request('DELETE', samplePath) },
    armLateWithdrawal: () => { lateWithdraw = () => request('DELETE', samplePath) },
    armUnlink: () => { unlink = () => request('DELETE', `${base}/sources/${source.id}`) },
    withdrawalAcknowledged: () => firstAck,
    openReview: async includeExamples => {
      const out = await attempt(() => request('POST', `${base}/style-reviews`, { ...draft, include_examples: includeExamples }))
      return out
    },
  }
}

test('R3-T18(e): a normal blind pair dispatches twice, meters twice and never sends the sample by default', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  const normal = await fx.compare(true)
  assert.equal(normal.saved, true)
  assert.equal(normal.actual, 2)
  assert.equal(normal.ledgerDelta, 2, 'both dispatches are durable ledger rows')
  assert.deepEqual(normal.containsSample, [false, true], 'only the explicitly requested styled arm carries the sample')
  const privateOnly = await fx.compare(false)
  assert.equal(privateOnly.saved, true)
  assert.equal(privateOnly.containsSample.includes(true), false, 'without the explicit request no sample is sent')
})

test('R3-T18(f): a zero cap refuses the review before dispatch and a single-request cap stops the pair', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  await fx.request('PATCH', `${fx.base}/usage`, { request_limit: 0 })
  const callsBefore = fx.provider.calls.length
  const denied = await fx.openReview(false)
  assert.equal(denied.http, 409)
  assert.equal(fx.provider.calls.length - callsBefore, 0, 'no provider request is built when the cap is exhausted')
  assert.equal((await fx.request('GET', `${fx.base}/style-reviews`)).reviews.length, 0, 'no review is stored')

  // One remaining request cannot cover a pair: the first call is metered, the
  // second is refused, and no review is offered.
  await fx.request('PATCH', `${fx.base}/usage`, { request_limit: 1 })
  const partial = await fx.openReview(false)
  assert.equal(partial.http, 409)
  assert.equal(partial.error, 'usage_budget_exhausted')
  const usage = await fx.request('GET', `${fx.base}/usage`)
  assert.equal(usage.request_count, 1, 'the dispatched first call stays recorded')
})

test('R3-T18(g): a sample withdrawn during the control call aborts the pair without sending it', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  fx.armWithdrawal()
  const calls = fx.provider.calls.length
  const during = await fx.openReview(true)
  assert.equal(during.http, 409, 'the stale pair is refused, not published')
  assert.ok(fx.withdrawalAcknowledged(), 'the withdrawal happened while the first call was in flight')
  const dispatches = fx.provider.calls.slice(calls)
  assert.equal(dispatches.length, 1, 'the styled arm is never dispatched after the withdrawal')
  assert.equal(JSON.stringify(dispatches[0].body.messages).includes(sampleTag), false, 'the withdrawn sample is never sent')
  assert.equal((await fx.request('GET', `${fx.base}/style-reviews`)).reviews.length, 0, 'no stale decision is stored')

  // A fresh review after the withdrawal moves on without the sample.
  const after = await fx.openReview(true)
  assert.equal(after.review_id != null, true)
})

test('R3-T18(h): deleting the notebook removes the authorship, style and memory documents', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  await fx.compare(true)
  const readSettings = () => {
    const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try {
      const rows = db.prepare('SELECT key,value FROM app_settings WHERE instr(key,?)>0 ORDER BY key').all(fx.book.id)
      return { prefixes: rows.map(row => row.key.split(':')[0]), savedDraftStillPresent: rows.some(row => row.value.includes(tag)) }
    } finally { db.close() }
  }
  const existing = readSettings()
  assert.equal(existing.savedDraftStillPresent, true, 'the sealed draft exists while its notebook does')
  assert.ok(existing.prefixes.includes('personalization.style.v1'))
  await fx.request('DELETE', fx.base)
  const removed = readSettings()
  assert.equal(removed.savedDraftStillPresent, false, 'no sealed draft survives its notebook')
  assert.deepEqual(removed.prefixes, [], 'no personalization document is left pointing at a dead notebook')
})

test('R3-T18(j): two identically wrong drafts are refused against the original section and cited evidence', { timeout: 60_000 }, async t => {
  const fx = await setup(t, { reviewReply: () => '甲设备延迟 98765 ms。[1] 只测了一台设备，不能外推。' })
  const before = (await fx.request('GET', `${fx.base}/usage`)).request_count
  const calls = fx.provider.calls.length
  const out = await fx.attempt(() => fx.request('POST', `${fx.base}/style-reviews`, { ...fx.draft, include_examples: false }))
  const dispatches = fx.provider.calls.slice(calls)
  const ledgerDelta = (await fx.request('GET', `${fx.base}/usage`)).request_count - before
  assert.equal(out.http, 409, 'two identically wrong drafts must not be offered as a blind pair')
  assert.equal(out.review_id ?? null, null, 'no review is returned or stored')
  assert.equal(dispatches.length, 2, 'both dispatches already happened and stay metered')
  assert.equal(ledgerDelta, 2, 'metering matches the two dispatched calls')
  assert.equal((await fx.request('GET', `${fx.base}/style-reviews`)).reviews.length, 0)
})

test('R3-T18(k): a sample withdrawn after the second dispatch prevents publication but keeps both metered calls', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  fx.armLateWithdrawal()
  const before = (await fx.request('GET', `${fx.base}/usage`)).request_count
  const calls = fx.provider.calls.length
  const out = await fx.attempt(() => fx.request('POST', `${fx.base}/style-reviews`, { ...fx.draft, include_examples: true }))
  const dispatches = fx.provider.calls.slice(calls)
  const ledgerDelta = (await fx.request('GET', `${fx.base}/usage`)).request_count - before
  assert.ok(fx.withdrawalAcknowledged(), 'the withdrawal happened while the second request was already in flight')
  assert.equal(dispatches.length, 2, 'both calls were already dispatched before the late withdrawal')
  assert.equal(JSON.stringify(dispatches[1].body.messages).includes(sampleTag), true, 'the second request had already carried the sample')
  assert.equal(ledgerDelta, 2, 'the already-issued second request is never refunded')
  assert.equal(out.http, 409, 'a stale late-returning pair must not be published')
  assert.equal(out.review_id ?? null, null)
  assert.equal((await fx.request('GET', `${fx.base}/style-reviews`)).reviews.length, 0, 'no learnable review decision is stored')
})

test('R3-T18(l): unlinking the report source during the control call stops the styled arm', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  fx.armUnlink()
  const before = (await fx.request('GET', `${fx.base}/usage`)).request_count
  const calls = fx.provider.calls.length
  const out = await fx.attempt(() => fx.request('POST', `${fx.base}/style-reviews`, { ...fx.draft, include_examples: false }))
  const dispatches = fx.provider.calls.slice(calls)
  const ledgerDelta = (await fx.request('GET', `${fx.base}/usage`)).request_count - before
  assert.ok(fx.withdrawalAcknowledged(), 'the source was unlinked while the first call was in flight')
  assert.equal(out.http, 409, 'the stale pair is refused before the second dispatch')
  assert.equal(out.review_id ?? null, null)
  assert.equal(dispatches.length, 1, 'the styled arm is never dispatched after its evidence was unlinked')
  assert.equal(ledgerDelta, 1, 'only the dispatched control call is metered')
  assert.equal((await fx.request('GET', `${fx.base}/style-reviews`)).reviews.length, 0)
})

test('R3-T18(m): differently worded drafts that keep the original facts and limits are still accepted', { timeout: 60_000 }, async t => {
  const fx = await setup(t, { reviewReply: turn => (turn === 1 ? '测量记录显示，' : '先给出结论：') + statement })
  const result = await fx.compare(false)
  assert.equal(result.saved, true, 'a legitimate style rewrite is still offered')
  assert.equal(result.http, undefined)
  assert.equal(result.actual, 2)
  assert.equal(result.ledgerDelta, 2)
  assert.equal(result.equivalent, true)
  assert.equal((await fx.request('GET', `${fx.base}/style-reviews`)).reviews.length, 1)
})
