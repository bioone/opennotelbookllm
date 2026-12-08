import { useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, Clock, Loader2, PauseCircle, RotateCw, X } from 'lucide-react'
import { request, errorMessage } from './api'
import { EgressBlockedNotice } from './egress-policy'
import { isPendingJob, jobName, jobStatus } from './job-status'
import type { Job, JobEvent, JobStep, TaskCenterResponse } from './types'

const stepStateLabel: Record<string, string> = {
  pending: '等待', running: '执行中', completed: '已完成', failed: '失败',
  cancelled: '已取消', unknown_remote: '远程状态未知',
}
const stepKindLabel: Record<string, string> = {
  local_deterministic: '本地确定性步骤', remote_idempotent: '可幂等重放的远程步骤', remote_unknown: '状态未知的远程步骤',
}
const remoteStateLabel: Record<string, string> = {
  none: '无远程副作用', unknown: '存在状态未知的远程操作',
}

export function TaskCenter({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [steps, setSteps] = useState<JobStep[]>([])
  const [events, setEvents] = useState<JobEvent[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function refresh() {
    const data = await request<TaskCenterResponse>('GET', '/api/jobs/center')
    setJobs(data.jobs)
    setSelected(current => current && data.jobs.some(job => job.id === current) ? current : data.jobs[0]?.id ?? null)
  }

  useEffect(() => {
    void refresh().catch(e => setError(errorMessage(e)))
    const timer = setInterval(() => { void refresh().catch(() => {}) }, 3000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!selected) { setSteps([]); setEvents([]); return }
    let cancelled = false
    void request<{ steps: JobStep[]; events: JobEvent[] }>('GET', `/api/jobs/${selected}/steps`)
      .then(detail => { if (!cancelled) { setSteps(detail.steps); setEvents(detail.events) } })
      .catch(e => { if (!cancelled) setError(errorMessage(e)) })
    return () => { cancelled = true }
  }, [selected, jobs])

  const current = jobs.find(job => job.id === selected)

  async function resume(confirmUnknown: boolean) {
    if (!current) return
    setBusy(true)
    setError('')
    try {
      const receipt = await request<Job>('POST', `/api/jobs/${current.id}/resume`, confirmUnknown ? { confirm_unknown_remote: true } : {})
      setSelected(receipt.id)
      await refresh()
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  async function cancel(job: Job) {
    setBusy(true)
    setError('')
    try {
      await request('POST', `/api/jobs/${job.id}/cancel`, {})
      await refresh()
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  return <div className="task-center">
    <div className="task-center-head">
      <strong>任务中心</strong>
      <button className="icon-button mini" aria-label="关闭任务中心" onClick={onClose}><X size={14} /></button>
    </div>
    {error && <p className="task-center-error" role="alert"><AlertCircle size={13} />{error}</p>}
    <EgressBlockedNotice error={error} />
    <div className="task-center-body">
      <ul className="task-center-list">
        {jobs.length === 0 && <li className="muted small-text">暂无任务记录。</li>}
        {jobs.map(job => <li key={job.id}>
          <button className={`task-center-item ${job.id === selected ? 'active' : ''}`} onClick={() => setSelected(job.id)}>
            {isPendingJob(job) ? <Loader2 size={13} className="spin" /> : job.status === 'completed' ? <CheckCircle2 size={13} /> : job.remote_state === 'unknown' ? <PauseCircle size={13} /> : <AlertCircle size={13} />}
            <span><strong>{jobName(job)}</strong><small>{jobStatus(job)}{job.not_before ? ` · 计划于 ${new Date(job.not_before).toLocaleString('zh-CN')}` : ''}</small></span>
          </button>
        </li>)}
      </ul>
      {current && <div className="task-center-detail">
        <p><strong>{jobName(current)}</strong> · {jobStatus(current)}{current.progress.total > 0 && ` · ${current.progress.done}/${current.progress.total}`}</p>
        <p className="small-text">{remoteStateLabel[current.remote_state] ?? current.remote_state}{current.not_before && <> · <Clock size={11} /> {new Date(current.not_before).toLocaleString('zh-CN')}</>}</p>
        {current.error && <p className="task-center-error">{current.error}</p>}
        <EgressBlockedNotice error={current.error} />
        <div className="task-center-actions">
          {current.status === 'failed' && current.resumable && current.remote_state !== 'unknown' &&
            <button className="button secondary" disabled={busy} onClick={() => void resume(false)}><RotateCw size={13} />恢复执行（复用已完成步骤）</button>}
          {current.status === 'failed' && current.remote_state === 'unknown' &&
            <button className="button secondary" disabled={busy} title="上次中断时存在状态未知的远程收费操作，确认已核对后再恢复" onClick={() => void resume(true)}><PauseCircle size={13} />已核对远程状态，确认恢复</button>}
          {isPendingJob(current) && <button className="button secondary" disabled={busy} onClick={() => void cancel(current)}>取消任务</button>}
        </div>
        <h4>步骤回执</h4>
        <ul className="task-step-list">
          {steps.length === 0 && <li className="muted small-text">该任务没有逐步回执。</li>}
          {steps.map(step => <li key={step.id} className={`task-step ${step.state}`}>
            <strong>{step.step_key}</strong>
            <small>{stepKindLabel[step.kind] ?? step.kind} · 第 {step.attempt} 次 · {stepStateLabel[step.state] ?? step.state}</small>
            {step.error && <p>{step.error}</p>}
            {step.external_request_key && <small>外部请求键：{step.external_request_key}</small>}
          </li>)}
        </ul>
        <h4>事件记录</h4>
        <ul className="task-event-list">
          {events.map(event => <li key={event.seq}><small>#{event.seq} {event.kind}{event.step_key ? ` · ${event.step_key}` : ''}</small></li>)}
        </ul>
      </div>}
    </div>
  </div>
}
