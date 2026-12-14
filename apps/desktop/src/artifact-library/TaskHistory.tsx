import { useEffect, useState } from 'react'
import { errorMessage, request } from '../api'
import { EgressBlockedNotice } from '../egress-policy'
import type { Job, JobEvent, JobStep } from '../types'

const stateLabels = {
  pending: '等待', running: '执行中', completed: '已完成', failed: '失败',
  cancelled: '已取消', unknown_remote: '远程状态未知',
}
const kindLabels = {
  local_deterministic: '本地步骤', remote_idempotent: '可安全重试的远程步骤', remote_unknown: '远程步骤，重试前需核对',
}
const eventLabels: Record<string, string> = {
  job_scheduled: '已预约', job_queued: '已排队', job_started: '开始执行', job_claimed: '已接收任务',
  job_cancelled: '已取消', job_failed: '任务失败', job_interrupted: '执行中断', job_resumed: '恢复执行',
  job_completed: '任务完成', step_started: '步骤开始', step_completed: '步骤完成',
  step_failed: '步骤失败', step_reused: '复用已完成步骤',
}
type History = { steps: JobStep[]; events: JobEvent[] }

export function TaskHistory({ job }: { job: Job }) {
  const [detail, setDetail] = useState<History>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let live = true
    void request<History>('GET', `/api/jobs/${job.id}/steps`)
      .then(value => { if (live) { setDetail(value); setError('') } })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [job.id, job.updated_at, job.last_event_id, retry])

  return <>
    <h4>步骤回执</h4>
    {error && <p className="task-center-error" role="alert">{error}
      <button className="text-button" onClick={() => setRetry(value => value + 1)}>重新读取回执</button>
    </p>}
    <EgressBlockedNotice error={error} />
    <ul className="task-step-list">
      {!detail && !error && <li className="muted small-text">正在读取回执…</li>}
      {detail?.steps.length === 0 && <li className="muted small-text">该任务没有逐步回执。</li>}
      {detail?.steps.map(step => <li key={step.id} className={`task-step ${step.state}`}>
        <strong>{step.step_key === 'generate' ? '生成成果' : step.step_key}</strong>
        <small>{kindLabels[step.kind] ?? step.kind} · 第 {step.attempt} 次 · {stateLabels[step.state] ?? step.state}</small>
        {step.error && <p>{step.error}</p>}
        {step.external_request_key && <small>外部请求键：{step.external_request_key}</small>}
      </li>)}
    </ul>
    <h4>事件记录</h4>
    <ul className="task-event-list">
      {detail?.events.map(event => <li key={event.seq}><small title={event.kind}>
        #{event.seq} · {new Date(event.created_at).toLocaleTimeString('zh-CN')} · {eventLabels[event.kind] ?? event.kind}
        {event.step_key && event.step_key !== 'generate' && ` · ${event.step_key}`}
      </small></li>)}
    </ul>
  </>
}
