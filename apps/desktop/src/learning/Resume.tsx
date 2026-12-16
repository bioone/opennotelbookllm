// R4-T15: the resume route back to the source.
//
// The action shown here is the server's shared next-action projection over
// committed rows: it names the exact quiz, source citation or overview chapter,
// carries the reason it was picked over the other candidates, and keeps the
// evidence anchor and deferral deadline that make it replayable. This panel
// never invents a target and never grades: it only opens what the server named,
// and "later" / "skip this round" append one review action without completing
// anything.
import { useState } from 'react'
import { ArrowUpRight, Clock } from 'lucide-react'
import { errorMessage, request } from '../api'
import type { LearningStepTarget, SavedCitationResolution, SourceCitation } from '../types'

const DAY_MS = 24 * 3_600_000

export type ResumeTarget = LearningStepTarget & {
  title?: string | null
  state?: string | null
  due_at?: number | null
  due?: boolean
  anchor_ms?: number | null
  valid_until?: number | null
  override?: string | null
  reasons?: string[]
  reason?: string
}

export type ResumeExcluded = {
  objective_id: string
  title?: string
  state?: string
  code: string
  reason: string
  due_at?: number | null
  due?: boolean
  next_action?: string | null
}

type AttemptDetail = {
  result?: { feedback: { question_id: string; citations?: SourceCitation[] }[] }
}

export function actionable(action: ResumeTarget | null | undefined) {
  if (!action) return false
  if ((action.action === 'independent_check' || action.action === 'review') && action.quiz_id) return true
  if (action.action === 'review_source') {
    return Boolean(action.source_id && action.quiz_id && action.attempt_id && action.question_id)
  }
  return action.action === 'continue_reading' && Boolean(action.overview_id)
}

export function Resume({ notebookId, action, excluded = [], locked = false, onOpenQuiz, onOpenSourceEvidence, onOpenOverview, onChanged }: {
  notebookId: string
  action: ResumeTarget
  excluded?: ResumeExcluded[]
  locked?: boolean
  onOpenQuiz?: (quizId: string) => void
  onOpenSourceEvidence?: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  onOpenOverview?: (overviewId: string, chapterId?: string) => void
  onChanged?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function open() {
    setBusy(true); setError(''); setNotice('')
    try {
      if ((action.action === 'independent_check' || action.action === 'review') && action.quiz_id) {
        if (onOpenQuiz) onOpenQuiz(action.quiz_id)
        else setNotice('请从学习目标面板打开关联测验。')
        return
      }
      if (action.action === 'review_source' && action.source_id && action.quiz_id && action.attempt_id && action.question_id) {
        if (!onOpenSourceEvidence) { setNotice('当前面板没有打开原文的入口。'); return }
        const attempt = await request<AttemptDetail>('GET',
          `/api/notebooks/${notebookId}/quizzes/${action.quiz_id}/attempts/${action.attempt_id}`)
        const citation = (attempt.result?.feedback ?? []).find(item => item.question_id === action.question_id)?.citations?.[0]
        if (!citation) { setNotice('这条证据没有可打开的原句引用。'); return }
        const resolution = await request<SavedCitationResolution & { citation: SourceCitation }>('GET',
          `/api/notebooks/${notebookId}/quizzes/${action.quiz_id}/attempts/${action.attempt_id}/questions/${action.question_id}/citations/${encodeURIComponent(citation.label)}/resolve`)
        onOpenSourceEvidence(citation, resolution)
        return
      }
      if (action.action === 'continue_reading' && action.overview_id) {
        if (onOpenOverview) onOpenOverview(action.overview_id, action.chapter_id ?? undefined)
        else setNotice('当前面板没有打开学习概览的入口。')
        return
      }
      setNotice('这条建议暂时没有可在本面板打开的入口。')
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  async function reviewAction(kind: 'skip' | 'defer') {
    if (!action.objective_id) return
    setBusy(true); setError(''); setNotice('')
    try {
      // "Later" defers 24 hours; both actions append one row and never complete.
      const body = kind === 'defer' ? { until_ms: Date.now() + DAY_MS } : {}
      await request('POST', `/api/notebooks/${notebookId}/review-queue/${action.objective_id}/${kind}`, body)
      setNotice(kind === 'skip'
        ? '已跳过这一轮；新证据出现前不会再推荐它，到期时间不变。'
        : '已延期 24 小时；到期时间前不会把它推荐为下一步。')
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  const disabled = locked || busy
  return <section className="learning-resume" aria-label="可执行的下一步"
    data-resume-action={action.action} data-resume-objective={action.objective_id ?? ''}
    data-resume-due={action.due_at ?? ''} data-resume-due-now={action.due ? 'true' : 'false'}
    style={{ display: 'grid', gap: 5, border: '1px solid #d8e3d0', borderRadius: 8, padding: '9px 11px', background: '#f7faf3' }}>
    <span>下一步：{action.label}</span>
    {action.reason && <p className="form-hint" data-resume-reason style={{ margin: 0 }}>{action.reason}</p>}
    {typeof action.due_at === 'number' &&
      <small data-resume-due-line>
        到期 {new Date(action.due_at).toLocaleString('zh-CN')}{action.due ? '（已到期）' : '（未到期）'}
        {typeof action.valid_until === 'number' ? ` · 延期到 ${new Date(action.valid_until).toLocaleString('zh-CN')}` : ''}
      </small>}
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {actionable(action)
        ? <button type="button" className="button primary" disabled={disabled} aria-label="继续学习"
          onClick={() => void open()}><ArrowUpRight size={14} />继续学习</button>
        : <small>这条下一步还没有可打开的测验证据或章节目标。</small>}
      {action.objective_id && <button type="button" className="text-button" disabled={disabled}
        aria-label="稍后 24 小时" onClick={() => void reviewAction('defer')}><Clock size={13} />稍后 24 小时</button>}
      {action.objective_id && <button type="button" className="text-button" disabled={disabled}
        aria-label="本次跳过" onClick={() => void reviewAction('skip')}>本次跳过</button>}
    </div>
    {excluded.length > 0 && <details data-resume-excluded={excluded.length}>
      <summary>为什么不是其他目标（{excluded.length}）</summary>
      <ul aria-label="本次没有推荐的目标" style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
        {excluded.map(row => <li key={row.objective_id} data-excluded-code={row.code}>
          {row.title ?? row.objective_id}：{row.reason}
        </li>)}
      </ul>
    </details>}
  </section>
}
