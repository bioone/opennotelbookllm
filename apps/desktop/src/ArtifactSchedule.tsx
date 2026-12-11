import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { CalendarClock } from 'lucide-react'
import { errorMessage, request } from './api'
import type { ArtifactKind, Job } from './types'
import { StudioSourcePicker, type GenerationInputs } from './StudioGenerationInputs'
import './artifact-schedule.css'

export const artifactNames: Record<ArtifactKind, string> = { report: '研究报告', study_guide: '学习指南', faq: '常见问题' }
export const artifactRequest = (kind: ArtifactKind, providerId: string, sourceIds: string[]) => ({ kind, provider_id: providerId || undefined, source_ids: sourceIds })

type Attempt = { key: string; jobId?: string }
// Retain only identifiers and the selected time, never source text or credentials.
const cache = new Map<string, string>()
function read(key: string) {
  try { return localStorage.getItem(key) ?? cache.get(key) } catch { return cache.get(key) }
}
function write(key: string, text: string) {
  cache.set(key, text)
  try { localStorage.setItem(key, text) } catch { /* In this session the same request still reuses its key. */ }
}
function attemptFor(key: string): Attempt | undefined {
  try {
    const data: Attempt = JSON.parse(read(key) ?? 'null')
    if (data && typeof data.key === 'string') return data
  } catch { /* No usable local receipt. */ }
}
function localTime(value: string): Date | null {
  const parts = /^(\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (!parts) return null
  const date = new Date(value)
  // A skipped local time during a daylight-saving change must not silently move.
  const checked = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
  return Number.isFinite(date.getTime()) && checked.every((n, i) => n === Number(parts[i + 1] ?? 0)) ? date : null
}
function asField(iso: string | undefined) {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
function status(job: Job) {
  if (job.status === 'queued') return job.phase === 'scheduled' ? '已预约' : '已排队'
  return { running: '正在执行', completed: '已完成', failed: '失败', cancelled: '已取消' }[job.status]
}

export function ArtifactSchedule({ notebookId, kind, providerId, sourceIds, inputs, disabled, onPending, onChanged, onOpenTaskCenter }: {
  notebookId: string; kind: ArtifactKind; providerId: string; sourceIds: string[]; inputs: GenerationInputs; disabled: boolean
  onPending: (pending: boolean) => void; onChanged: () => void; onOpenTaskCenter?: (jobId: string) => void
}) {
  const inputId = useId()
  const draftKey = 'artifact-schedule:last:' + JSON.stringify([notebookId, kind, providerId])
  const [value, setValue] = useState(() => asField(read(draftKey)))
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [receipt, setReceipt] = useState<{ signature: string; job: Job } | null>(null)
  const pending = useRef(false), live = useRef(false), readTicket = useRef(0)
  const [refetch, setRefetch] = useState(0)
  const date = localTime(value)
  const iso = date?.toISOString()
  // The scope is part of the signature: same scope reuses the same request,
  // a different scope is a different schedule instead of a silent reuse.
  const scope = [...sourceIds].sort()
  const signature = 'artifact-schedule:attempt:' + JSON.stringify([notebookId, kind, providerId, iso, scope])
  const prior = iso ? attemptFor(signature) : undefined
  const job = receipt?.signature === signature ? receipt.job : null
  const past = !!date && date.getTime() <= Date.now()
  const available = !!providerId && !!iso && sourceIds.length > 0 && (!past || !!prior)
  const locked = saving || disabled
  useEffect(() => { live.current = true; return () => { live.current = false; readTicket.current++ } }, [])
  useEffect(() => {
    const ticket = ++readTicket.current
    setError('')
    const known = attemptFor(signature)
    if (!open || !known?.jobId) return
    let active = true
    request<Job>('GET', `/api/jobs/${known.jobId}`).then(item => {
      if (active && ticket === readTicket.current && item.id === known.jobId && item.notebook_id === notebookId) {
        setReceipt({ signature, job: item })
      }
    }).catch(cause => { if (active && ticket === readTicket.current) setError(errorMessage(cause)) })
    return () => { active = false }
  }, [open, signature, notebookId, refetch])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (locked || pending.current || !providerId || !iso || !date || job) return
    const existing = attemptFor(signature)
    if (!existing && date.getTime() <= Date.now()) { setError('请选择未来的本地时间。'); return }
    const attempt = existing ?? { key: crypto.randomUUID() }
    write(signature, JSON.stringify(attempt))
    write(draftKey, iso)
    pending.current = true; readTicket.current++; setSaving(true); onPending(true); setError('')
    try {
      const item = await request<Job>('POST', `/api/notebooks/${notebookId}/artifacts/schedule`, {
        ...artifactRequest(kind, providerId, scope), not_before: iso, idempotency_key: attempt.key,
      })
      if (!item.id || item.notebook_id !== notebookId) throw new Error('收到的任务回执与当前笔记本不符。')
      write(signature, JSON.stringify({ key: attempt.key, jobId: item.id }))
      if (live.current) {
        setReceipt({ signature, job: item })
        try { onChanged() } catch { setError('预约已受理，工作区列表暂未刷新。') }
      }
    } catch (cause) {
      if (live.current) setError(errorMessage(cause))
    } finally {
      pending.current = false
      if (live.current) { setSaving(false); onPending(false) }
    }
  }

  return <div className="artifact-schedule">
    <button type="button" className="text-button" aria-expanded={open} aria-controls={inputId} disabled={locked}
      onClick={() => { setOpen(flag => !flag); setError('') }}><CalendarClock size={14} />预约生成</button>
    {open && <form id={inputId} className="artifact-schedule-form" role="group" aria-label="预约生成设置" onSubmit={submit}>
      <label>本地执行时间<input type="datetime-local" step="1" required value={value} disabled={locked}
        onChange={e => { setValue(e.target.value); setError('') }} /></label>
      <StudioSourcePicker inputs={inputs} disabled={locked} />
      <p className="schedule-hint">{Intl.DateTimeFormat().resolvedOptions().timeZone} · 预约使用上面勾选的 {sourceIds.length} 份来源；应用重新打开后会处理已到期的预约。</p>
      {value && !date && <p className="schedule-error" role="alert">请选择有效的本地日期和时间。</p>}
      {past && !prior && <p className="schedule-error" role="alert">请选择未来的本地时间。</p>}
      <button type="submit" className="button secondary" disabled={locked || !available || !!job}>{saving ? '正在提交…' : '确认预约'}</button>
      {error && <p className="schedule-error" role="alert">{error}
        {prior && !job && ' 可按原时间再次确认，沿用上次的请求编号。'}</p>}
      {job && <section className="artifact-schedule-receipt" aria-label="预约回执" data-job-id={job.id}>
        <strong role="status">{artifactNames[kind]} · {status(job)}</strong>
        <time dateTime={job.not_before ?? iso}>{new Date(job.not_before ?? iso!).toLocaleString('zh-CN', { hour12: false })}</time>
        <small>任务编号 {job.id}</small>
        {job.error && <p className="schedule-error">{job.error}</p>}
        <div>{onOpenTaskCenter && <button type="button" className="text-button" onClick={() => onOpenTaskCenter(job.id)}>在任务中心查看</button>}
          <button type="button" className="text-button" onClick={() => { setError(''); setRefetch(n => n + 1) }}>刷新回执</button></div>
      </section>}
    </form>}
  </div>
}
