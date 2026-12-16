// phase-3 review: the daily plan, the progress/weak-point projection and the
// editable learning journal. Every number here is a server projection over
// committed rows; the panel never grades, never fabricates a weak point, and
// shows the evidence row or attempt behind each one. The journal skeleton is
// generated locally by the server without a model, and a user edit is never
// overwritten by a later regeneration.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CalendarDays, RefreshCw, Save } from 'lucide-react'
import { errorMessage, request } from './api'
import {
  editJournalDraft, initialJournalState, journalKey, loadJournalEntry, markJournalSaved,
  type JournalDraftState, type JournalLoadSource,
} from './learning-journal/journal-draft'
import { LearningSuggestions } from './learning/Suggestion'
import type { SavedCitationResolution, SourceCitation } from './types'

type Step = {
  action: string; label: string; objective_id: string | null; quiz_id: string | null
  attempt_id: string | null; evidence_id: string | null; question_id: string | null; source_id: string | null
  overview_id?: string | null; chapter_id?: string | null
  title?: string | null; state?: string | null; due_at?: number | null; due?: boolean
  reason?: string; reasons?: string[]; valid_until?: number | null
}
type ExcludedStep = {
  objective_id: string; title?: string; state?: string; code: string; reason: string
  due_at?: number | null; due?: boolean; next_action?: string | null
}
type DueItem = {
  objective_id: string; title: string; state: string; next_action: string; due_at: number; due: boolean
  reason: string; evidence_count: number; basis_evidence_id: string | null; basis_attempt_id: string | null
  basis_kind: string | null; next_step?: Step | null
}
type WeakPoint = {
  objective_id: string; title: string; kind: string; reason: string; evidence_id: string | null
  attempt_id: string | null; question_id: string | null; at_ms: number | null; source_id: string | null
  next_step?: Step | null
}
type Plan = {
  day: string; tz_offset_minutes: number; day_start_ms: number; day_end_ms: number
  due: DueItem[]; due_count: number; weak_points: WeakPoint[]; weak_point_count: number
  next_action: Step | null
  next_action_excluded?: ExcludedStep[]
}
type ProgressItem = {
  objective_id: string; title: string
  reading: { completed: number; total: number }
  independent_pass: { count: number; state: string; last_at_ms: number }
  latest_outcome: { kind: string; attempt_id: string; at_ms: number } | null
  weak_points: WeakPoint[]
  next_step: Step
}
type Progress = {
  reading: { completed_chapters: number; total_chapters: number; latest: { title: string; chapter_title: string } | null }
  items: ProgressItem[]
}
type JournalEntry = {
  day: string; body: string; generated_body: string; user_edited: boolean; exists: boolean
  idempotent?: boolean; created_at: string | null; updated_at: string | null
}
type JournalList = { entries: JournalEntry[] }
type AttemptDetail = {
  result?: { feedback: { question_id: string; citations?: SourceCitation[] }[] }
}

const stateLabels: Record<string, string> = {
  not_assessed: '未评估', developing: '发展中', demonstrated: '已展示', needs_practice: '需练习',
}
const actionLabels: Record<string, string> = {
  independent_check: '独立检验', review_source: '回原文复习', review: '复习', continue_reading: '继续阅读',
}
const weakLabels: Record<string, string> = {
  incorrect: '最近一次有效作答错误', missing_independent: '还缺独立检验',
}

function localDay() {
  const now = Date.now()
  const offset = -new Date().getTimezoneOffset()
  return new Date(now + offset * 60_000).toISOString().slice(0, 10)
}

function sameStep(one: Step | null | undefined, two: Step | null | undefined) {
  if (!one || !two) return false
  return one.action === two.action && one.objective_id === two.objective_id && one.evidence_id === two.evidence_id
}

function StepButton({ step, onRun, disabled }: { step: Step; onRun: (step: Step) => void; disabled: boolean }) {
  return <button type="button" className="button secondary" disabled={disabled} aria-label={step.label}
    data-step-action={step.action} data-step-quiz={step.quiz_id ?? ''} data-step-source={step.source_id ?? ''}
    onClick={() => onRun(step)}>{step.label}</button>
}

export function LearningJournal({ notebookId, locked = false, onOpenQuiz, onOpenSourceEvidence }: {
  notebookId: string
  locked?: boolean
  onOpenQuiz?: (quizId: string) => void
  onOpenSourceEvidence?: (citation: SourceCitation, resolution: SavedCitationResolution) => void
}) {
  const base = `/api/notebooks/${notebookId}`
  const day = useRef(localDay()).current
  const offset = useRef(-new Date().getTimezoneOffset()).current
  const alive = useRef(false)
  const key = journalKey(notebookId, day)
  // Responses carry the key that was current when they were requested. A late
  // response for a previous notebook/day (or an older request) is dropped.
  const currentKey = useRef(key)
  currentKey.current = key
  const requestSeq = useRef(0)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [entry, setEntry] = useState<JournalEntry | null>(null)
  const [entries, setEntries] = useState<JournalEntry[]>([])
  const [journal, setJournal] = useState<JournalDraftState>(() => initialJournalState(notebookId, day))
  if (journal.key !== key) {
    // Render-phase reset: a different notebook/day must never show (or leak)
    // the previous panel's draft, even for one frame.
    setJournal(initialJournalState(notebookId, day))
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  function isCurrent(token: number, requestKey: string) {
    return alive.current && token === requestSeq.current && currentKey.current === requestKey
  }

  // Plan/progress and journal load separately: a plan refresh must never sit
  // in the same code path that writes the editor. The editor only changes
  // through `journal-draft` folds, which preserve a dirty draft.
  async function loadPlanData(token: number, requestKey: string) {
    const [planData, progressData] = await Promise.all([
      request<Plan>('GET', `${base}/learning-plan/${day}/${offset}`),
      request<Progress>('GET', `${base}/learning-progress`),
    ])
    if (!isCurrent(token, requestKey)) return
    setPlan(planData); setProgress(progressData)
  }

  async function loadJournalData(token: number, requestKey: string, source: JournalLoadSource) {
    const [dayEntry, list] = await Promise.all([
      request<JournalEntry>('GET', `${base}/learning-journal/${day}/${offset}`),
      request<JournalList>('GET', `${base}/learning-journal`),
    ])
    if (!isCurrent(token, requestKey)) return
    setEntry(dayEntry); setEntries(list.entries)
    setJournal(current => loadJournalEntry(current, dayEntry, source).state)
  }

  async function reload(source: JournalLoadSource = 'refresh') {
    const requestKey = currentKey.current
    const token = ++requestSeq.current
    setBusy(true); setError(''); setNotice('')
    try {
      await Promise.all([loadPlanData(token, requestKey), loadJournalData(token, requestKey, source)])
    } catch (cause) {
      if (isCurrent(token, requestKey)) setError(errorMessage(cause))
    } finally {
      if (isCurrent(token, requestKey)) setBusy(false)
    }
  }

  useEffect(() => {
    alive.current = true
    void reload('initial')
    return () => { alive.current = false }
    // The day and offset are captured once per panel instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base])

  async function saveEntry() {
    const requestKey = currentKey.current
    const token = ++requestSeq.current
    setBusy(true); setError(''); setNotice('')
    try {
      // Snapshot what the editor shows now. A failed PUT must leave exactly
      // this draft in place (the error is shown beside it).
      const body = journal.draft
      const saved = await request<JournalEntry>('PUT', `${base}/learning-journal/${day}/${offset}`, { body })
      if (!isCurrent(token, requestKey)) return
      setEntry(saved)
      setJournal(current => markJournalSaved(current, saved))
      setNotice(saved.user_edited
        ? '日志已保存。重新生成不会覆盖你的修改。'
        : '日志已保存，内容与自动生成的一致。')
      const list = await request<JournalList>('GET', `${base}/learning-journal`)
      if (!isCurrent(token, requestKey)) return
      setEntries(list.entries)
    } catch (cause) { if (isCurrent(token, requestKey)) setError(errorMessage(cause)) }
    finally { if (isCurrent(token, requestKey)) setBusy(false) }
  }

  async function regenerate() {
    const requestKey = currentKey.current
    const token = ++requestSeq.current
    setBusy(true); setError(''); setNotice('')
    try {
      const fresh = await request<JournalEntry>('POST', `${base}/learning-journal/${day}/${offset}/generate`, {})
      if (!isCurrent(token, requestKey)) return
      setEntry(fresh)
      // A dirty draft survives regeneration too: the fold keeps the local text
      // and only moves the saved baseline to the refreshed server view.
      setJournal(current => loadJournalEntry(current, fresh, 'regenerate').state)
      setNotice(fresh.idempotent
        ? '今日日志已是最新，没有新增重复记录。'
        : fresh.user_edited
          ? '已按今日活动刷新生成稿，你的修改保持不变。'
          : '已按今日活动生成今日日志。')
      const list = await request<JournalList>('GET', `${base}/learning-journal`)
      if (!isCurrent(token, requestKey)) return
      setEntries(list.entries)
    } catch (cause) { if (isCurrent(token, requestKey)) setError(errorMessage(cause)) }
    finally { if (isCurrent(token, requestKey)) setBusy(false) }
  }

  async function exportCalendar(scope: 'due' | 'all' = 'due') {
    setBusy(true); setError(''); setNotice('')
    try {
      const file = await request<{ filename: string; content: string; item_count: number; scope?: string }>('GET', scope === 'all' ? `${base}/review-queue/export?scope=all` : `${base}/review-queue/export`)
      if (!alive.current) return
      // The export is a local file: opaque content becomes a download and is
      // never sent anywhere. A repeated export reuses the same UIDs.
      const url = URL.createObjectURL(new Blob([file.content], { type: 'text/calendar;charset=utf-8' }))
      const anchor = document.createElement('a')
      anchor.href = url; anchor.download = file.filename
      document.body.appendChild(anchor); anchor.click(); anchor.remove()
      URL.revokeObjectURL(url)
      setNotice(scope === 'all'
        ? `已导出 ${file.item_count} 项全部到期日程（含本轮已跳过项；每项一个稳定 UID，重复导出不会重复建项）。`
        : `已导出 ${file.item_count} 项到期复习（不含本轮已跳过项；每项一个稳定 UID，重复导出不会重复建项）。`)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function runStep(step: Step) {
    setBusy(true); setError(''); setNotice('')
    try {
      if ((step.action === 'independent_check' || step.action === 'review') && step.quiz_id) {
        if (onOpenQuiz) onOpenQuiz(step.quiz_id)
        else if (alive.current) setNotice('请从学习目标面板打开关联测验。')
        return
      }
      if (step.action === 'review_source' && step.source_id && step.quiz_id && step.attempt_id && step.question_id) {
        if (!onOpenSourceEvidence) { if (alive.current) setNotice('当前面板没有打开原文的入口。'); return }
        const attempt = await request<AttemptDetail>('GET',
          `/api/notebooks/${notebookId}/quizzes/${step.quiz_id}/attempts/${step.attempt_id}`)
        const citation = (attempt.result?.feedback ?? []).find(item => item.question_id === step.question_id)?.citations?.[0]
        if (!citation) { if (alive.current) setNotice('这条证据没有可打开的原句引用。'); return }
        const resolution = await request<SavedCitationResolution & { citation: SourceCitation }>('GET',
          `/api/notebooks/${notebookId}/quizzes/${step.quiz_id}/attempts/${step.attempt_id}/questions/${step.question_id}/citations/${citation.label}/resolve`)
        if (alive.current) onOpenSourceEvidence(citation, resolution)
        return
      }
      if (step.action === 'continue_reading') { if (alive.current) setNotice('在上方的学习概览章节目录中继续阅读。'); return }
      if (alive.current) setNotice('这条建议暂时没有可在本面板打开的入口。')
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  const disabled = locked || busy
  const reading = progress?.reading
  const objectiveRows: ReactNode[] = []
  for (const item of progress?.items ?? []) {
    objectiveRows.push(<li key={item.objective_id} data-objective-id={item.objective_id}
      data-independent-pass={item.independent_pass.count} data-reading-completed={item.reading.completed}
      style={{ display: 'grid', gap: 3, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
      <strong>{item.title}</strong>
      <span>阅读完成 {item.reading.completed} / {item.reading.total} 章 · 独立通过 {item.independent_pass.count} 次</span>
      <span>当前状态 {item.independent_pass.state}（{stateLabels[item.independent_pass.state] ?? item.independent_pass.state}）</span>
      {item.latest_outcome
        ? <span>最新结果 {item.latest_outcome.kind} · 作答 {item.latest_outcome.attempt_id.slice(0, 8)}</span>
        : <span>还没有有效作答</span>}
      {item.weak_points.map((weak, index) => <span key={index} data-weak-kind={weak.kind}>
        薄弱点：{weakLabels[weak.kind] ?? weak.kind}{weak.evidence_id ? ` · 证据 ${weak.evidence_id.slice(0, 8)}` : ''}
      </span>)}
      <StepButton step={item.next_step} disabled={disabled} onRun={step => void runStep(step)} />
    </li>)
  }

  return <section className="modal-body learning-journal" aria-label="学习日志与今日安排" style={{ display: 'grid', gap: 14, alignContent: 'start', borderTop: '1px solid #edf1e6' }}>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}
    {journal.notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{journal.notice}</p>}

    <LearningSuggestions notebookId={notebookId} locked={locked} onOpenAction={action => void runStep({
      action: action.action,
      label: action.label,
      objective_id: action.objective_id ?? null,
      quiz_id: action.quiz_id ?? null,
      attempt_id: action.attempt_id ?? null,
      evidence_id: action.evidence_id ?? null,
      question_id: action.question_id ?? null,
      source_id: action.source_id ?? null,
      overview_id: action.overview_id ?? null,
      chapter_id: action.chapter_id ?? null,
    })} />

    <section aria-label="今日学习安排" style={{ display: 'grid', gap: 6 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <h4 style={{ margin: 0 }}>今日安排</h4>
        <button type="button" className="text-button" disabled={disabled} aria-label="刷新今日安排"
          onClick={() => void reload('refresh')}>刷新</button>
      </header>
      <p className="form-hint" style={{ margin: 0 }}>
        本地日期 {day}（UTC{offset >= 0 ? '+' : '-'}{String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:{String(Math.abs(offset) % 60).padStart(2, '0')}）。
        到期复习、薄弱点与下一步均由服务端按这份本地日期计算。
      </p>
      {!plan
        ? <p role="status" style={{ margin: 0 }}>正在读取今日安排…</p>
        : <>
          <p role="status" aria-label="今日安排计数" style={{ margin: 0 }}>
            到期复习 {plan.due_count} 项 · 薄弱点 {plan.weak_point_count} 项
          </p>
          {plan.due.length > 0 && <ul aria-label="今日到期复习" style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
            {plan.due.map(item => <li key={item.objective_id} data-objective-id={item.objective_id}
              data-due-at={item.due_at} data-state={item.state} style={{ display: 'grid', gap: 3, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
              <strong>{item.title}</strong>
              <span>状态 {item.state}（{stateLabels[item.state] ?? item.state}）· 建议 {item.next_action}（{actionLabels[item.next_action] ?? item.next_action}）</span>
              <span>到期 {new Date(item.due_at).toISOString()}（{item.due ? '已到期' : '未到期'}）</span>
              <span>原因 {item.reason}</span>
              <span data-basis-evidence={item.basis_evidence_id ?? ''} data-basis-attempt={item.basis_attempt_id ?? ''}>
                依据 {item.basis_evidence_id ? `证据 ${item.basis_evidence_id.slice(0, 8)} · 作答 ${item.basis_attempt_id} · ${item.basis_kind}` : '暂无作答证据'}
              </span>
              {item.next_step && <StepButton step={item.next_step} disabled={disabled} onRun={step => void runStep(step)} />}
            </li>)}
          </ul>}
          {plan.weak_points.length > 0 && <ul aria-label="薄弱点" style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
            {plan.weak_points.map((weak, index) => <li key={`${weak.objective_id}:${index}`} data-weak-kind={weak.kind}
              data-objective-id={weak.objective_id} style={{ display: 'grid', gap: 2 }}>
              <span>{weakLabels[weak.kind] ?? weak.kind}：{weak.title}</span>
              <small>{weak.reason}{weak.evidence_id ? ` · 证据 ${weak.evidence_id.slice(0, 8)} · 作答 ${weak.attempt_id}` : ''}</small>
            </li>)}
          </ul>}
          {plan.next_action && !sameStep(plan.next_action, plan.due[0]?.next_step) &&
            <p style={{ margin: 0, display: 'flex', gap: 8, alignItems: 'center' }}>
              <span>下一步：{plan.next_action.label}</span>
              <StepButton step={plan.next_action} disabled={disabled} onRun={step => void runStep(step)} />
            </p>}
          {plan.next_action?.reason && <p className="form-hint" data-next-action-reason style={{ margin: 0 }}>
            推荐理由：{plan.next_action.reason}
          </p>}
          {(plan.next_action_excluded?.length ?? 0) > 0 && <details data-plan-excluded={plan.next_action_excluded?.length}>
            <summary>本次没有推荐的目标（{plan.next_action_excluded?.length}）</summary>
            <ul aria-label="今日没有推荐的目标" style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
              {(plan.next_action_excluded ?? []).map(row => <li key={row.objective_id} data-excluded-code={row.code}>
                {row.title ?? row.objective_id}：{row.reason}
              </li>)}
            </ul>
          </details>}
        </>}
    </section>

    <section aria-label="学习进度" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>学习进度与薄弱点</h4>
      {!reading
        ? <p role="status" style={{ margin: 0 }}>正在读取学习进度…</p>
        : <>
          <p style={{ margin: 0 }}>
            阅读完成 {reading.completed_chapters} / {reading.total_chapters} 章
            {reading.latest && ` · 最近位置：${reading.latest.title} · ${reading.latest.chapter_title}`}
          </p>
          <p className="form-hint" style={{ margin: 0 }}>阅读完成与独立通过分开计数，提示练习和自评不进入独立通过。</p>
          {objectiveRows.length === 0
            ? <p className="form-hint" style={{ margin: 0 }}>还没有学习目标。</p>
            : <ul aria-label="学习进度目标" style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>{objectiveRows}</ul>}
        </>}
    </section>

    <section aria-label="学习日志" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>学习日志</h4>
      <p className="form-hint" style={{ margin: 0 }}>
        日志由当天的复习操作、卡片评分、提交作答、绑定证据和保存笔记生成，不调用模型；同一本地日只保留一条记录。
      </p>
      <label htmlFor={`journal-${notebookId}`}>今日日志内容（{day}）</label>
      <textarea id={`journal-${notebookId}`} aria-label="今日日志内容" rows={10} disabled={disabled}
        data-journal-dirty={journal.dirty ? 'true' : 'false'} data-journal-revision={journal.baseline?.revision ?? ''}
        value={journal.draft} onChange={event => setJournal(current => editJournalDraft(current, event.target.value))} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="button primary" disabled={disabled} onClick={() => void saveEntry()}>
          <Save size={14} />保存日志
        </button>
        <button type="button" className="button secondary" disabled={disabled} onClick={() => void regenerate()}>
          <RefreshCw size={14} />重新生成日志
        </button>
        <button type="button" className="button secondary" disabled={disabled} aria-label="导出待复习 (.ics)"
          onClick={() => void exportCalendar('due')}>
          <CalendarDays size={14} />导出待复习 (.ics)
        </button>
        <button type="button" className="button secondary" disabled={disabled} aria-label="导出全部日程 (.ics)"
          onClick={() => void exportCalendar('all')}>
          <CalendarDays size={14} />导出全部日程 (.ics)
        </button>
      </div>
      {entry && <small>{entry.user_edited ? '当前内容是你的修改，重新生成不会覆盖。' : '当前内容与自动生成的日志一致。'}</small>}
      <div aria-label="最近日志">
        <h5 style={{ margin: '4px 0' }}>最近日志（{entries.length}）</h5>
        {entries.length === 0
          ? <p className="form-hint" style={{ margin: 0 }}>还没有保存的学习日志。</p>
          : <ul style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
            {entries.map(item => <li key={item.day} data-journal-day={item.day}>
              <details>
                <summary>{item.day} 学习日志{item.user_edited ? '（已编辑）' : ''}</summary>
                <pre style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0', fontFamily: 'inherit' }}>{item.body}</pre>
              </details>
            </li>)}
          </ul>}
      </div>
    </section>
  </section>
}
