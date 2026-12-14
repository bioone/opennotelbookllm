import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, Clock, Loader2, PauseCircle, RotateCw, X } from 'lucide-react'
import { request, errorMessage } from './api'
import { EgressBlockedNotice } from './egress-policy'
import { isPendingJob, jobName, jobStatus } from './job-status'
import type { Job, TaskCenterResponse } from './types'
import { taskLink, type TaskLink } from './artifact-library/catalog'
import { isStudioKind } from './artifact-library/task-results'
import { TaskResultButton } from './artifact-library/TaskResultButton'
import { TaskHistory } from './artifact-library/TaskHistory'
import { TaskUsage } from './TaskUsage'

const remoteStateLabel: Record<string, string> = {
  none: '没有待核对的远程操作', unknown: '部分远程操作的结果未知，请先核对服务商记录。',
}

export function TaskCenter({ onClose, onChanged, initialJobId, onOpenResult }: {
  onClose: () => void
  onChanged: () => void
  initialJobId?: string
  onOpenResult: (link: TaskLink) => void
}) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [selected, setSelected] = useState<string | null>(initialJobId ?? null)
  const [listError, setListError] = useState('')
  const [actionError, setActionError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  const reading = useRef<{ epoch: number; work: Promise<void> } | null>(null)

  const refresh = useCallback(() => {
    const cycle = epoch.current
    if (reading.current?.epoch === cycle) return reading.current.work
    const work = (async () => {
      try {
        const { jobs: recent } = await request<TaskCenterResponse>('GET', '/api/jobs/center')
        let next = recent
        let pinnedError = ''
        if (initialJobId && !recent.some(job => job.id === initialJobId)) {
          try {
            const pinned = await request<Job>('GET', `/api/jobs/${initialJobId}`)
            if (pinned.id !== initialJobId) throw new Error('任务回执不匹配。')
            next = [pinned, ...recent]
          } catch (cause) { pinnedError = `无法打开通知对应的任务。${errorMessage(cause)}` }
        }
        if (cycle !== epoch.current) return
        setJobs(next)
        setSelected(current => current && (current === initialJobId || next.some(job => job.id === current))
          ? current : initialJobId ?? next[0]?.id ?? null)
        setLoaded(true)
        setListError(pinnedError)
      } catch (cause) {
        if (cycle === epoch.current) setListError(errorMessage(cause))
      }
    })().finally(() => {
      if (reading.current?.epoch === cycle) reading.current = null
    })
    reading.current = { epoch: cycle, work }
    return work
  }, [initialJobId])

  useEffect(() => {
    const cycle = ++epoch.current
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      await refresh()
      if (cycle === epoch.current) timer = setTimeout(() => void poll(), 3000)
    }
    void poll()
    return () => {
      epoch.current++
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [refresh])

  const current = jobs.find(job => job.id === selected)
  const resultLink = current && taskLink(current)
  const error = actionError || listError
  const canResume = current?.kind === 'notebook_digest' && current.status === 'failed' && current.resumable

  async function runAction(action: () => Promise<void>) {
    const cycle = epoch.current
    setBusy(true)
    setActionError('')
    try {
      await action()
      await reading.current?.work
      if (cycle === epoch.current) await refresh()
      onChanged()
    } catch (cause) {
      if (cycle === epoch.current) setActionError(errorMessage(cause))
    } finally {
      if (cycle === epoch.current) setBusy(false)
    }
  }

  function resume(confirmUnknown: boolean) {
    if (!current || !canResume) return
    const cycle = epoch.current
    void runAction(async () => {
      const receipt = await request<Job>('POST', `/api/jobs/${current.id}/resume`, confirmUnknown ? { confirm_unknown_remote: true } : {})
      if (cycle !== epoch.current) return
      setJobs(previous => [receipt, ...previous.filter(job => job.id !== receipt.id)])
      setSelected(receipt.id)
    })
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
        {jobs.length === 0 && !listError && <li className="muted small-text">{loaded ? '暂无任务记录。' : '正在读取任务记录…'}</li>}
        {jobs.map(job => <li key={job.id} data-job-id={job.id}>
          <button className={`task-center-item ${job.id === selected ? 'active' : ''}`} aria-pressed={job.id === selected}
            onClick={() => { setSelected(job.id); setActionError('') }}>
            {isPendingJob(job) ? <Loader2 size={13} className="spin" /> : job.status === 'completed' ? <CheckCircle2 size={13} /> : job.remote_state === 'unknown' ? <PauseCircle size={13} /> : <AlertCircle size={13} />}
            <span><strong>{jobName(job)}</strong><small>{jobStatus(job)}{job.not_before ? ` · 计划于 ${new Date(job.not_before).toLocaleString('zh-CN')}` : ''}</small>
              {!job.not_before && <small>{new Date(job.created_at).toLocaleString('zh-CN')} · {job.id.slice(0, 8)}</small>}
            </span>
          </button>
        </li>)}
      </ul>
      {current && <div key={current.id} className="task-center-detail" role="region" aria-label="任务详情" data-job-id={current.id}>
        <p><strong>{jobName(current)}</strong> · {jobStatus(current)}{current.progress.total > 0 && ` · ${current.progress.done}/${current.progress.total}`}</p>
        <p className="small-text">{remoteStateLabel[current.remote_state] ?? current.remote_state}{current.not_before && <> · <Clock size={11} /> {new Date(current.not_before).toLocaleString('zh-CN')}</>}</p>
        {current.error && <p className="task-center-error">{current.error}</p>}
        <EgressBlockedNotice error={current.error} />
        <div className="task-center-actions">
          {isStudioKind(current.kind) && current.status === 'completed' && current.result?.result_ref &&
            <TaskResultButton key={current.id} job={current} onOpen={onOpenResult} />}
          {resultLink && <button type="button" className="button primary" disabled={busy}
            onClick={() => onOpenResult(resultLink)}>{resultLink.label}</button>}
          {canResume && current.remote_state !== 'unknown' &&
            <button className="button secondary" disabled={busy} onClick={() => resume(false)}><RotateCw size={13} />恢复执行（复用已完成步骤）</button>}
          {canResume && current.remote_state === 'unknown' &&
            <button className="button secondary" disabled={busy} title="上次中断时存在状态未知的远程收费操作，确认已核对后再恢复" onClick={() => resume(true)}><PauseCircle size={13} />已核对远程状态，确认恢复</button>}
          {isPendingJob(current) && <button className="button secondary" disabled={busy}
            onClick={() => void runAction(async () => { await request('POST', `/api/jobs/${current.id}/cancel`, {}) })}>取消任务</button>}
        </div>
        {current.notebook_id && (isStudioKind(current.kind) || ['research_report', 'artifact_generate', 'podcast_speech'].includes(current.kind)) &&
          <TaskUsage job={current} />}
        <TaskHistory job={current} />
      </div>}
    </div>
  </div>
}
