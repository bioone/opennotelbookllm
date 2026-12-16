// R4-T20: the low-disturbance suggestion surface and the local weekly review.
//
// The suggestion shown here is the server's value-vs-interruption decision over
// committed rows: it names why it exists, what it costs, how to dismiss it and
// its earliest honest re-offer. This panel never invents a target and never
// grades. "忽略" is permanent for that suggestion, "延后" hides it until its
// deadline and labels its return, and the switch turns suggestions off entirely
// (they are off by default). The weekly review is assembled locally, states that
// nothing was sent, and never calls a model.
import { useCallback, useEffect, useRef, useState } from 'react'
import { BellOff, CalendarDays, Clock3, EyeOff, RefreshCw, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from '../api'
import type { LearningStepTarget } from '../types'

export type SuggestionAction = LearningStepTarget & {
  artifact_id?: string
  revision_id?: string
}

type Suggestion = {
  id: string
  rule: string
  ref: string
  basis_rev: string
  title: string
  action: SuggestionAction
  reason: { code: string; text: string }
  cost: { level: string; score: number; net: number; text: string }
  dismiss: { how: string; decisions: string[] }
  history: { snoozes: number; deliveries: number; previously_snoozed: boolean }
  next_ms: number
  delivered_at_ms?: number
}

type SuggestionExcluded = {
  id: string
  rule: string
  ref: string
  code: string
  reason: string
  value: number
  cost: number
  net: number
  until_ms?: number | null
}

type SuggestionState = {
  version: number
  enabled: boolean
  day: string
  now_ms: number
  gates: { code: string; reason: string; until_ms: number | null }[]
  suggestions: Suggestion[]
  preview: Suggestion | null
  excluded: SuggestionExcluded[]
  counters: {
    totals: { delivered: number; dismissed: number; snoozed: number; interruptions: number }
    day: { day: string; delivered: number; dismissed: number; snoozed: number; interruptions: number }
    week: { start: string; end: string; delivered: number; dismissed: number; snoozed: number; interruptions: number }
  }
  limits: { per_session: number; per_day: number; quiet_ms: number; net_threshold: number }
}

type WeeklyReviewState = {
  week_start: string
  week_end: string
  local: boolean
  model_calls: number
  egress: { sent: boolean; note: string }
  activity: {
    review_actions: number
    skipped: number
    deferred: number
    submitted_attempts: { count: number; correct: number; total: number }
    evidence_bound: number
    notes_saved: number
    reading_updates: number
  }
  reading: { completed_chapters: number; total_chapters: number }
  next_action: SuggestionAction | null
  due_count: number
  suggestions: { delivered: number; dismissed: number; snoozed: number; interruptions: number; by_rule: Record<string, number> }
  summary: string
}

const ruleLabels: Record<string, string> = {
  due_review: '到期复习', weak_point: '薄弱点', new_impact: '新证据', next_action: '下一步', continue_reading: '继续阅读',
}

function sessionId() {
  const cryptoApi = globalThis.crypto
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return `s-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function localClock() {
  const now = Date.now()
  const offset = -new Date().getTimezoneOffset()
  return { day: new Date(now + offset * 60_000).toISOString().slice(0, 10), offset }
}

function weekStartOf(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  const weekday = (date.getUTCDay() + 6) % 7
  date.setUTCDate(date.getUTCDate() - weekday)
  return date.toISOString().slice(0, 10)
}

export function LearningSuggestions({ notebookId, locked = false, onOpenAction }: {
  notebookId: string
  locked?: boolean
  onOpenAction?: (action: SuggestionAction) => void
}) {
  const base = `/api/notebooks/${notebookId}`
  const clock = useRef(localClock()).current
  const session = useRef(sessionId()).current
  const alive = useRef(false)
  const [state, setState] = useState<SuggestionState | null>(null)
  const [review, setReview] = useState<WeeklyReviewState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    setBusy(true); setError('')
    try {
      const payload = await request<SuggestionState>('GET',
        `${base}/suggestions?day=${clock.day}&tz_offset_minutes=${clock.offset}&session_id=${encodeURIComponent(session)}`)
      if (alive.current) setState(payload)
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }, [base, clock.day, clock.offset, session])

  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false }
  }, [load])

  async function changePreference(enabled: boolean) {
    setBusy(true); setError(''); setNotice('')
    try {
      const saved = await request<{ enabled: boolean; note: string }>('PATCH', `${base}/suggestions/preferences`, { enabled, day: clock.day })
      if (!alive.current) return
      setNotice(saved.note)
      await load()
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function decide(suggestion: Suggestion, decision: 'dismiss' | 'snooze') {
    setBusy(true); setError(''); setNotice('')
    try {
      const body = decision === 'snooze'
        ? { decision, day: clock.day, until_ms: Date.now() + 24 * 3_600_000 }
        : { decision, day: clock.day }
      await request('PATCH', `${base}/suggestions/${encodeURIComponent(suggestion.id)}`, body)
      if (!alive.current) return
      setNotice(decision === 'dismiss'
        ? '已忽略；这条建议不会再自动出现。'
        : '已延后 24 小时；到期后才会回来，并会标注曾被延后。')
      await load()
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  function open(suggestion: Suggestion) {
    if (suggestion.action.action === 'open_artifact') {
      setNotice('请在作品库中打开这份报告，按影响清单核对受影响的句子。')
      return
    }
    if (onOpenAction) onOpenAction(suggestion.action)
    else setNotice('这条建议暂时没有可在本面板打开的入口。')
  }

  async function loadReview() {
    setBusy(true); setError('')
    try {
      const payload = await request<WeeklyReviewState>('GET',
        `${base}/weekly-review/${weekStartOf(clock.day)}/${clock.offset}`)
      if (alive.current) setReview(payload)
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const disabled = locked || busy
  const suggestion = state?.suggestions[0] ?? null
  const emptyReason = state?.gates[0]?.reason
    ?? (state && !state.enabled ? '学习建议默认关闭，不会主动出现。' : '现在没有值得打扰你的建议。')

  return <section className="learning-suggestions" aria-label="低打扰学习建议" style={{ display: 'grid', gap: 8, border: '1px solid #e3eadd', borderRadius: 8, padding: '10px 12px' }}>
    <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
      <label className="check-label">
        <input type="checkbox" checked={state?.enabled === true} disabled={disabled || !state}
          aria-label="开启学习建议" onChange={event => void changePreference(event.target.checked)} />
        学习建议（默认关闭）
      </label>
      <button type="button" className="text-button" disabled={disabled} aria-label="刷新学习建议" onClick={() => void load()}>
        <RefreshCw size={13} />刷新
      </button>
    </header>
    <p className="form-hint" style={{ margin: 0 }} data-suggestion-limits>
      每会话最多 {state?.limits.per_session ?? 1} 条、每天最多 {state?.limits.per_day ?? 2} 条；同一天内两条之间会保持安静。
      {state && `本周打扰 ${state.counters.week.interruptions} 次 · 累计忽略 ${state.counters.totals.dismissed} 条 · 延后 ${state.counters.totals.snoozed} 次。`}
    </p>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}
    {!state && !error
      ? <p role="status" style={{ margin: 0 }}>正在读取建议状态…</p>
      : <>
        {suggestion
          ? <article data-suggestion-id={suggestion.id} data-suggestion-rule={suggestion.rule}
            style={{ display: 'grid', gap: 5, border: '1px solid #d8e3d0', borderRadius: 8, padding: '9px 11px', background: '#f7faf3' }}>
            <strong>{ruleLabels[suggestion.rule] ?? suggestion.rule}：{suggestion.title}</strong>
            <p data-suggestion-reason style={{ margin: 0 }}>为什么：{suggestion.reason.text}</p>
            <p className="form-hint" data-suggestion-cost style={{ margin: 0 }}>代价：{suggestion.cost.text}</p>
            {suggestion.history.previously_snoozed && <small data-suggestion-history>
              你之前延后过这条建议；这次是延后到期后的再次出现。
            </small>}
            <small>依据版本 {suggestion.basis_rev} · 最早再现 {new Date(suggestion.next_ms).toLocaleString('zh-CN')}</small>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="button primary" disabled={disabled} aria-label="打开建议目标"
                onClick={() => open(suggestion)}>{suggestion.action.label}</button>
              <button type="button" className="text-button" disabled={disabled} aria-label="忽略这条建议"
                onClick={() => void decide(suggestion, 'dismiss')}><EyeOff size={13} />忽略</button>
              <button type="button" className="text-button" disabled={disabled} aria-label="延后 24 小时"
                onClick={() => void decide(suggestion, 'snooze')}><Clock3 size={13} />延后 24 小时</button>
              <button type="button" className="text-button" disabled={disabled} aria-label="永久关闭学习建议"
                onClick={() => void changePreference(false)}><BellOff size={13} />永久关闭</button>
            </div>
            <small data-suggestion-dismiss-hint>{suggestion.dismiss.how}</small>
          </article>
          : <p data-suggestion-empty style={{ margin: 0 }}>{emptyReason}</p>}
        {(state?.excluded.length ?? 0) > 0 && <details data-suggestion-excluded={state?.excluded.length}>
          <summary>这次没有出现的建议（{state?.excluded.length}）</summary>
          <ul aria-label="被排除的建议" style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
            {(state?.excluded ?? []).map(row => <li key={row.id} data-excluded-code={row.code}>
              {ruleLabels[row.rule] ?? row.rule}（{row.id}）：{row.reason}
            </li>)}
          </ul>
        </details>}
      </>}

    <section aria-label="本地周回顾" style={{ display: 'grid', gap: 5, borderTop: '1px solid #edf1e6', paddingTop: 8 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong><ShieldCheck size={14} /> 本地周回顾</strong>
        <button type="button" className="text-button" disabled={disabled} aria-label="生成本地周回顾"
          onClick={() => void loadReview()}><CalendarDays size={13} />生成</button>
      </header>
      <p className="form-hint" style={{ margin: 0 }}>只在你的电脑上汇总已提交的记录，不调用模型、不发送任何数据。</p>
      {review && <>
        <p data-weekly-summary style={{ margin: 0 }}>{review.summary}</p>
        <small data-weekly-suggestions>
          本周建议 {review.suggestions.delivered} 条 · 打扰 {review.suggestions.interruptions} 次 · 忽略 {review.suggestions.dismissed} 条 · 延后 {review.suggestions.snoozed} 次；
          外发请求 {review.egress.sent ? '有' : '无'}（模型调用 {review.model_calls} 次）。
        </small>
        <small data-weekly-learning>
          本周复习操作 {review.activity.review_actions} 次、提交作答 {review.activity.submitted_attempts.count} 份、保存笔记 {review.activity.notes_saved} 条；
          阅读完成 {review.reading.completed_chapters} / {review.reading.total_chapters} 章。
        </small>
        {review.next_action && <small data-weekly-next>下周起点：{review.next_action.label}</small>}
      </>}
    </section>
  </section>
}
