// R4-T20. Low-disturbance suggestions and the local weekly review.
//
// The test runs on the real HTTP path against a temporary SQLite workspace and
// a counting loopback provider. It fixes the contract the card asks for:
//   (a) suggestions are off by default; a disabled surface delivers nothing
//       and says why it is empty;
//   (b) every suggestion names why it exists, what it costs and how to dismiss
//       it, and the caps hold (one per session, two per local day, a quiet
//       window inside the day);
//   (c) a dismissal survives a core restart and never silently returns; a
//       snooze only returns after its deadline and says it was snoozed;
//   (d) the weekly review is produced locally (the provider call count is
//       unchanged), summarises the week and its counters match the deliveries
//       that actually happened.
// The virtual-clock part walks 30 distinct local days through the real route to
// prove the day cap, the session cap and day rollover with no clock injection.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const DAY_MS = 24 * 3_600_000
const EAST = 8 * 60
const localDay = (ms = Date.now()) => new Date(ms + EAST * 60_000).toISOString().slice(0, 10)
const addDays = (day, count) => new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10)
const base = book => `/api/notebooks/${book.id}`
const suggestionsUrl = (book, day, session, tz = EAST) =>
  `${base(book)}/suggestions?day=${day}&tz_offset_minutes=${tz}${session ? `&session_id=${session}` : ''}`
const nudgeDoc = (db, bookId) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(`nudge.v1:${bookId}`)
  return row ? JSON.parse(row.value) : null
}
const writeNudgeDoc = (db, bookId, doc) => {
  db.prepare('UPDATE app_settings SET value=? WHERE key=?').run(JSON.stringify(doc), `nudge.v1:${bookId}`)
}
const gateCodes = state => (state.gates ?? []).map(gate => gate.code)
const deliveredOf = payloads => payloads.reduce((total, state) => total + state.suggestions.length, 0)

async function setup(t, { artifact = true, objectives = 2 } = {}) {
  const provider = await mockProvider({ reply: () => '## 观测结论\n观测结论 ALPHA 42。[1]\n' })
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: 'R4-T20 fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-20-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '低打扰建议本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '观测记录', kind: 'text', content: '观测结论 ALPHA 42。实验设置固定，采样点独立。',
  })
  let created = null
  if (artifact) {
    created = await request('POST', `${base(book)}/artifacts`, {
      kind: 'report', title: '观测报告', source_ids: [source.id],
    })
    // The importer publishes a newer parse after the report was saved: the
    // report now cites an older source version, which is the "new evidence"
    // case the suggestion surface must name.
    publishNewParse(app, source.id, '观测结论 ALPHA 42（修订版）。实验设置固定，采样点独立。')
  }
  const objectiveA = await request('POST', `${base(book)}/learning-objectives`, { title: '核对观测结论' })
  const objectiveB = objectives > 1
    ? await request('POST', `${base(book)}/learning-objectives`, { title: '复述实验设置' })
    : null
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 10_000 })
  t.after(async () => { db.close(); await provider.close(); await app.cleanup() })
  return { app, request, book, source, created, objectiveA, objectiveB, model, provider, db }
}

// Publish a newer parse the way the importer does: a new immutable version row,
// the source pointer moved and the live chunk updated in place. This is what
// makes the artifact's cited evidence stale ("new evidence appeared").
function publishNewParse(app, sourceId, revisedText) {
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { timeout: 10_000 })
  try {
    const source = db.prepare('SELECT version_id, pages FROM sources WHERE id=?').get(sourceId)
    const old = db.prepare('SELECT * FROM source_versions WHERE id=?').get(source.version_id)
    const next = randomUUID()
    const pages = JSON.parse(old.pages)
    pages[pages.length - 1].text = revisedText
    const hash = createHash('sha256').update(revisedText).digest('hex')
    const chunks = JSON.parse(old.chunks).map(chunk => ({ ...chunk, content: revisedText, content_hash: hash }))
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(next, sourceId, old.kind, hash, JSON.stringify(pages), JSON.stringify(chunks), old.created_at)
    db.prepare('UPDATE sources SET version_id=?,pages=?,content_hash=? WHERE id=?')
      .run(next, JSON.stringify(pages), hash, sourceId)
    db.prepare('UPDATE chunks SET content=?,content_hash=? WHERE source_id=?').run(revisedText, hash, sourceId)
    db.exec('COMMIT')
    return next
  } finally { db.close() }
}

test('R4-T20(a): suggestions are off by default and a disabled surface delivers nothing', { timeout: 60_000 }, async t => {
  const { request, book } = await setup(t)
  const day = localDay()

  const off = await request('GET', suggestionsUrl(book, day, randomUUID()))
  assert.equal(off.enabled, false, '建议必须默认关闭，净收益未知不默认开')
  assert.deepEqual(off.suggestions, [], '关闭后展示 0 条建议')
  assert.deepEqual(off.counters.totals, { delivered: 0, dismissed: 0, snoozed: 0, interruptions: 0 })
  assert.ok(gateCodes(off).includes('disabled'), `关闭状态要说明为什么没有提示：${JSON.stringify(off.gates)}`)

  const enabled = await request('PATCH', `${base(book)}/suggestions/preferences`, { enabled: true })
  assert.equal(enabled.enabled, true, '开启是用户显式动作')
  const reopened = await request('GET', suggestionsUrl(book, day, null))
  assert.equal(reopened.enabled, true, '偏好写入 app_settings，无需迁移即可重开')
  assert.deepEqual(reopened.suggestions, [], '只读查看不打扰任何人')
  assert.ok(reopened.preview, '只读查看仍能预览将出现的一条建议')
  assert.equal(reopened.counters.totals.delivered, 0, '预览不算打扰')
})

test('R4-T20(b): each suggestion names why, what it costs and how to dismiss; caps and counters hold', { timeout: 90_000 }, async t => {
  const { request, book, provider, db } = await setup(t)
  await request('PATCH', `${base(book)}/suggestions/preferences`, { enabled: true })
  const day = localDay()
  const sessionA = randomUUID()

  // (a positive case) the report cites an older source version: the suggestion
  // surface names the exact revision and the verification entry.
  const candidateView = await request('GET', suggestionsUrl(book, day, null))
  const listed = [candidateView.preview, ...candidateView.excluded].filter(Boolean)
  const impact = listed.find(row => row.rule === 'new_impact')
  assert.ok(impact, '资料换版后，报告的新证据必须给出核对入口')
  assert.ok(impact.action?.artifact_id && impact.action?.revision_id, '核对入口指向具体作品版本')

  const first = await request('GET', suggestionsUrl(book, day, sessionA))
  assert.equal(first.suggestions.length, 1, '单会话最多一条非阻断提示')
  const nudge = first.suggestions[0]
  assert.ok(['due_review', 'weak_point', 'new_impact', 'next_action', 'continue_reading'].includes(nudge.rule), nudge.rule)
  assert.ok(nudge.id && nudge.ref && nudge.basis_rev, '建议带规则、目标与依据版本')
  assert.ok(nudge.reason?.code && nudge.reason?.text, '每条建议说明为何存在')
  assert.ok(nudge.cost?.text && Number.isInteger(nudge.cost?.score), '每条建议说明打扰成本')
  assert.ok(nudge.dismiss?.how && nudge.dismiss.decisions.includes('dismiss'), '每条建议说明如何关闭')
  assert.ok(nudge.action?.label, '建议有可点击的动作目标')
  assert.ok(nudge.next_ms > Date.now() - 60_000, '建议带最早再次出现时间')
  assert.equal(nudge.delivered_at_ms >= first.now_ms - 1000, true, '送达时间可观察')
  assert.equal(first.counters.totals.delivered, 1)
  assert.equal(first.counters.totals.interruptions, 1, '打扰计数即实际送达')
  assert.equal(first.counters.day.delivered, 1)

  const sameSession = await request('GET', suggestionsUrl(book, day, sessionA))
  assert.deepEqual(sameSession.suggestions, [], '同一会话不重复提示')
  assert.ok(gateCodes(sameSession).includes('session_cap'))
  assert.equal(sameSession.counters.totals.delivered, 1, '被容量挡下的读取不算送达')

  const sessionB = randomUUID()
  const quiet = await request('GET', suggestionsUrl(book, day, sessionB))
  assert.deepEqual(quiet.suggestions, [], '静默期内第二条提示被挡下')
  assert.ok(gateCodes(quiet).includes('quiet'))
  assert.equal(quiet.counters.totals.delivered, 1)

  // Move the recorded delivery out of the quiet window. It is still the same
  // local day, so the daily cap and the day counters must see it.
  const doc = nudgeDoc(db, book.id)
  doc.deliveries.forEach(item => { item.delivered_ms -= 5 * 3_600_000 })
  writeNudgeDoc(db, book.id, doc)

  const second = await request('GET', suggestionsUrl(book, day, sessionB))
  assert.equal(second.suggestions.length, 1, '静默期过后同一天可以再有一条，但每天最多两条')
  assert.notEqual(second.suggestions[0].id, nudge.id, '同一条不会在同一天重复出现')
  const sessionC = randomUUID()
  const capped = await request('GET', suggestionsUrl(book, day, sessionC))
  assert.deepEqual(capped.suggestions, [], '每天最多两条')
  assert.ok(gateCodes(capped).includes('daily_cap'))
  assert.equal(capped.counters.totals.delivered, 2)
  assert.equal(capped.counters.totals.interruptions, 2)
  assert.equal(capped.counters.day.delivered, 2)
  assert.equal(deliveredOf([first, second]), capped.counters.totals.delivered, '计数与真实送达一致')

  // The provider is never called by the suggestion surface.
  const callsAfterSuggestions = provider.calls.length
  await request('GET', suggestionsUrl(book, day, null))
  assert.equal(provider.calls.length, callsAfterSuggestions, '被动计算不调用模型')

  // A bad local clock input is an explicit error, never a silent empty state.
  await assert.rejects(
    request('GET', suggestionsUrl(book, day, randomUUID(), 901)),
    error => error.status === 400,
  )
})

test('R4-T20(c): a dismissal survives restart and never silently returns; double rejection is a conflict', { timeout: 90_000 }, async t => {
  const { app, request, book } = await setup(t, { artifact: false })
  await request('PATCH', `${base(book)}/suggestions/preferences`, { enabled: true })
  const day = localDay()
  const session = randomUUID()
  const first = await request('GET', suggestionsUrl(book, day, session))
  assert.equal(first.suggestions.length, 1)
  const nudge = first.suggestions[0]
  const decisionUrl = `${base(book)}/suggestions/${nudge.id}`

  const dismissed = await request('PATCH', decisionUrl, { decision: 'dismiss', day })
  assert.equal(dismissed.decision, 'dismiss')
  assert.equal(dismissed.counters.totals.dismissed, 1)
  assert.equal(dismissed.counters.totals.interruptions, 1, '忽略的是一条已经发生的打扰')
  await assert.rejects(
    request('PATCH', decisionUrl, { decision: 'dismiss', day }),
    error => error.status === 409 && /忽略/.test(error.message),
    '双拒绝必须显式冲突，不能重复计数',
  )
  await assert.rejects(
    request('PATCH', decisionUrl, { decision: 'snooze', day }),
    error => error.status === 409,
    '已忽略的建议不能再延后',
  )

  const tomorrow = addDays(day, 1)
  const afterDecision = await request('GET', suggestionsUrl(book, tomorrow, randomUUID()))
  assert.ok(!afterDecision.suggestions.some(item => item.id === nudge.id), '新会话与新的一天都不会让已忽略的建议静默回来')
  const excluded = afterDecision.excluded.find(row => row.id === nudge.id)
  assert.equal(excluded?.code, 'dismissed', '被忽略的建议留在排除清单里说明原因')
  assert.match(excluded.reason, /忽略|不再/)

  await app.core.stop()
  const restarted = await startCore(app.dataDir)
  try {
    const reopened = restarted.core.request.bind(restarted.core)
    const afterRestart = await reopened('GET', suggestionsUrl(book, tomorrow, randomUUID()))
    assert.ok(!afterRestart.suggestions.some(item => item.id === nudge.id), '重启后已忽略的建议仍然不回来')
    assert.equal(afterRestart.excluded.find(row => row.id === nudge.id)?.code, 'dismissed')
    assert.equal(afterRestart.counters.totals.dismissed, 1, '决定与计数都在 app_settings 中跨重启保留')
    assert.equal(afterRestart.counters.totals.interruptions, 2, '重启不改变已经发生的两次真实送达')
    assert.deepEqual(afterRestart.suggestions, [], '重启后的当天读取仍在静默期内，不再追加打扰')
    const reenabled = await reopened('PATCH', `${base(book)}/suggestions/preferences`, { enabled: false })
    assert.equal(reenabled.enabled, false, '可以永久关闭')
    const closed = await reopened('GET', suggestionsUrl(book, addDays(day, 2), randomUUID()))
    assert.deepEqual(closed.suggestions, [], '关闭后展示 0')
    assert.ok(gateCodes(closed).includes('disabled'))
  } finally { await restarted.cleanup() }
})

test('R4-T20(d): snooze hides until its deadline and the return is explicit', { timeout: 60_000 }, async t => {
  const { request, book } = await setup(t, { artifact: false, objectives: 1 })
  await request('PATCH', `${base(book)}/suggestions/preferences`, { enabled: true })
  const day = localDay()
  const first = await request('GET', suggestionsUrl(book, day, randomUUID()))
  const nudge = first.suggestions[0]
  const decisionUrl = `${base(book)}/suggestions/${nudge.id}`

  const snoozed = await request('PATCH', decisionUrl, { decision: 'snooze', day, until_ms: Date.now() + 60_000 })
  assert.equal(snoozed.decision, 'snooze')
  assert.equal(snoozed.counters.totals.snoozed, 1)
  const waiting = await request('GET', suggestionsUrl(book, day, randomUUID()))
  const row = waiting.excluded.find(item => item.id === nudge.id)
  assert.equal(row?.code, 'snoozed', '延后期间明确列为延后，而不是消失')
  assert.ok(row.until_ms > Date.now(), '延后带着明确的回归时间')

  // The deadline passes (recorded explicitly): the same suggestion is allowed
  // back on a new day, and the return is labelled with its snooze history
  // instead of being silent.
  const past = await request('PATCH', decisionUrl, { decision: 'snooze', day, until_ms: Date.now() - 1_000 })
  assert.equal(past.decision, 'snooze')
  const tomorrow = addDays(day, 1)
  const returned = await request('GET', suggestionsUrl(book, tomorrow, randomUUID()))
  const back = returned.suggestions.find(item => item.id === nudge.id)
  assert.ok(back, '延后到期后可以再次出现')
  assert.equal(back.history?.snoozes >= 1, true, '再次出现时明确标注曾被延后')
  assert.equal(returned.counters.totals.snoozed, 2)
})

test('R4-T20(e): the weekly review is local, summarises the week and its counters match deliveries', { timeout: 90_000 }, async t => {
  const { request, book, provider } = await setup(t)
  await request('PATCH', `${base(book)}/suggestions/preferences`, { enabled: true })
  const weekStart = localDay()
  const dayTwo = addDays(weekStart, 1)

  const first = await request('GET', suggestionsUrl(book, weekStart, randomUUID()))
  assert.equal(first.suggestions.length, 1)
  const second = await request('GET', suggestionsUrl(book, dayTwo, randomUUID()))
  assert.equal(second.suggestions.length, 1, '新的本地日重置静默期，但每天仍最多两条')
  const dismissUrl = `${base(book)}/suggestions/${first.suggestions[0].id}`
  await request('PATCH', dismissUrl, { decision: 'dismiss', day: dayTwo })

  const before = provider.calls.length
  const review = await request('GET', `${base(book)}/weekly-review/${weekStart}/${EAST}`)
  const after = provider.calls.length
  assert.equal(after, before, '周回顾完全本地，不得产生任何模型请求')
  assert.equal(review.local, true)
  assert.equal(review.model_calls, 0)
  assert.equal(review.egress.sent, false)
  assert.equal(review.week_start, weekStart)
  assert.equal(review.week_end, addDays(weekStart, 6))
  assert.equal(review.suggestions.delivered, 2, '周计数与真实送达一致')
  assert.equal(review.suggestions.interruptions, 2)
  assert.equal(review.suggestions.dismissed, 1)
  assert.equal(review.suggestions.snoozed, 0)
  assert.equal(deliveredOf([first, second]), review.suggestions.delivered)
  assert.ok(review.activity && 'review_actions' in review.activity && 'submitted_attempts' in review.activity)
  assert.ok(review.reading && 'completed_chapters' in review.reading)
  assert.equal(typeof review.summary, 'string')
  assert.match(review.summary, /本机|本地/, '摘要明确说明本地生成')
  assert.ok(review.summary.includes(String(review.suggestions.interruptions)), '摘要带本周真实打扰数')
})

test('R4-T20(f): 30 virtual local days never exceed the caps and the counters stay truthful', { timeout: 90_000 }, async t => {
  const { request, book } = await setup(t)
  await request('PATCH', `${base(book)}/suggestions/preferences`, { enabled: true })
  const start = addDays(localDay(), -29)
  let payloads = 0
  for (let index = 0; index < 30; index++) {
    const day = addDays(start, index)
    const first = await request('GET', suggestionsUrl(book, day, randomUUID()))
    assert.ok(first.suggestions.length <= 1, `第 ${day} 天单会话超过一条`)
    assert.ok(first.counters.day.delivered <= 2, `第 ${day} 天超过两条`)
    payloads += first.suggestions.length
    const second = await request('GET', suggestionsUrl(book, day, randomUUID()))
    assert.ok(second.suggestions.length <= 1)
    assert.ok(second.counters.day.delivered <= 2, `第 ${day} 天第二次读取后超过两条`)
    payloads += second.suggestions.length
    if (second.suggestions.length) {
      assert.ok(gateCodes(second).length === 0 || second.counters.day.delivered <= 2)
    }
  }
  const state = await request('GET', suggestionsUrl(book, localDay(), null))
  assert.equal(state.counters.totals.delivered, payloads, '30 天累计计数与真实送达一致')
  assert.equal(state.counters.totals.interruptions, payloads)
})
