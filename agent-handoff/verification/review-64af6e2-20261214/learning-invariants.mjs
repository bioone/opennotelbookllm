// Supplemental local-only checks inspired by DeepTutor's practice and revision tests.
// Reads review_decisions from the disposable fixture only. No database writes via SQL.
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { startCore } from '../../../tests/fixtures.mjs'

if (process.env.ON_CORE_BIN) throw Error('Unset ON_CORE_BIN so fixtures can check binary freshness.')
const app = await startCore()
let db
try {
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '新目标与卡片修订测试' })
  const base = '/api/notebooks/' + book.id
  const goal = await request('POST', base + '/learning-objectives', { title: '解释海拔读数' })
  const queue = base + '/review-queue'
  db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'), { readOnly: true })
  const count = db.prepare('SELECT COUNT(*) AS n FROM review_decisions WHERE objective_id = ?')
  const due = new Set()
  const history = []
  for (let i = 0; i < 3; i++) {
    if (i) await wait(45)
    const { items } = await request('GET', queue)
    if (items.length !== 1 || items[0].objective_id !== goal.id || items[0].state !== 'not_assessed') {
      throw Error('Expected a single new, unassessed goal in the queue')
    }
    due.add(items[0].due_at)
    history.push(count.get(goal.id).n)
  }
  const defer = queue + '/' + goal.id + '/defer'
  async function postStatus(route, body) {
    try { return { accepted: true, result: await request('POST', route, body) } }
    catch (e) {
      if (!e.status) throw e
      return { accepted: false, status: e.status }
    }
  }
  const past = await postStatus(defer, { until_ms: Date.now() - 86400000 })
  const future = await postStatus(defer, { until_ms: Date.now() + 86400000 })

  const citation = '甲地海拔 800 米，乙地海拔 920 米。'
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '测量记录', content: citation })
  const deck = await request('POST', base + '/learning-decks', {
    title: '测量卡组',
    cards: ['甲地读数', '乙地读数', '测量单位'].map((prompt, i) => ({
      prompt, answer: ['800', '920', '米'][i], citation, source_id: source.id,
    })),
  })
  const card = deck.cards[0]
  const events = '/api/learning-cards/' + card.id + '/review-events'
  const first = { grade: 'known', request_id: 'view-one', card_revision: card.revision }
  const recorded = await request('POST', events, first)
  const repeated = await request('POST', events, first)
  await request('PATCH', '/api/learning-decks/' + deck.id + '/cards/' + card.id, { answer: '甲地的海拔是 800 米。' })
  const changed = await request('GET', events)
  const stale = await postStatus(events, { grade: 'again', request_id: 'delayed-from-old-view', card_revision: card.revision })
  const current = await request('GET', events)

  const observation = {
    empty_goal: { different_due_dates: due.size, decision_row_counts: history },
    defer: { past_accepted: past.accepted, past_status: past.status, future_accepted: future.accepted },
    revisions: { old_revision: card.revision, after_edit: changed.current_revision, after_edit_self_rating: changed.mastery,
      previous_event_revision: changed.events[0]?.card_revision, stale_review_accepted: stale.accepted, stale_status: stale.status,
      stale_review_saved_as_revision: stale.result?.event?.card_revision, events_after: current.events.length },
  }
  const tests = {
    'T19-read-does-not-shift-due-or-append': due.size === 1 && history[0] === history[2],
    'T19-past-defer-rejected': !past.accepted && [400,422].includes(past.status),
    'T19-future-control': future.accepted && future.result.due === false,
    'T20-idempotent-control': recorded.event.id === repeated.event.id && repeated.idempotent && changed.events.length === 1,
    'T20-history-control': changed.current_revision === 2 && changed.events[0]?.card_revision === 1,
    'T20-stale-view-cannot-grade-new-revision': stale.status === 409 && current.events.length === 1 && current.mastery === changed.mastery,
  }
  console.log(JSON.stringify({ observation, tests }, null, 2))
  if (process.argv.includes('--check') && Object.values(tests).includes(false)) process.exitCode = 1
} finally {
  try { db?.close() } finally { await app.cleanup() }
}
