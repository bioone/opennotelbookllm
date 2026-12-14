import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { errorMessage, request } from './api'
import { isPendingJob, jobName, jobStatus } from './job-status'
import { isStudioKind, studioResult, documentResult } from './artifact-library/task-results'
import type { Job } from './types'
import './studio-task.css'

type Receipt = { job_id: string; notebook_id: string; kind: string }
const listeners = new Set<(job: Job) => void>()
export function onStudioJob(listener: (job: Job) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const wait = () => new Promise<void>(resolve => setTimeout(resolve, 700))

export function useStudioTask(notebookId: string) {
  const active = useRef<string | null>(null)
  const [running, setRunning] = useState(false)
  const [job, setJob] = useState<Job>()
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  // A closed editor detaches from the job. Only the explicit cancel action
  // may interrupt it; Task Center can still retrieve its receipt and result.
  useEffect(() => () => { active.current = null }, [notebookId])

  async function run<T>(path: string, body: unknown, method: 'POST' | 'PATCH' = 'POST'): Promise<T> {
    if (active.current) throw new Error('当前操作已提交。')
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('任务参数无效。')
    const id = crypto.randomUUID()
    active.current = id
    setJob(undefined)
    setRunning(true)
    setStopping(false)
    setError('')
    try {
      // Never replay a mutation after a read failure. The same operation may
      // have reached a paid provider before its acknowledgement arrived.
      const receipt = await request<Receipt>(method, path, {
        ...body, background: true, client_request_id: id,
      })
      if (!receipt.job_id) throw new Error('未收到任务编号，请先在任务中心核对结果。')
      if (receipt.notebook_id !== notebookId || (!isStudioKind(receipt.kind) && receipt.kind !== 'artifact_generate')) throw new Error('任务回执与当前笔记本不一致。')
      let misses = 0
      let reportedAt: string | undefined
      for (;;) {
        let current: Job
        try {
          current = await request<Job>('GET', `/api/jobs/${receipt.job_id}`)
          misses = 0
        } catch (cause) {
          if (active.current !== id || ++misses >= 3) {
            throw new Error(`任务已提交，请到任务中心查看进度。${errorMessage(cause)}`)
          }
          await wait()
          continue
        }
        if (current.id !== receipt.job_id || current.notebook_id !== notebookId || current.kind !== receipt.kind) {
          throw new Error('任务回执与当前笔记本不一致。')
        }
        if (current.updated_at !== reportedAt || !isPendingJob(current)) {
          for (const notify of listeners) notify(current)
          reportedAt = current.updated_at
        }
        if (active.current !== id) throw new Error('已离开编辑器，可在任务中心查看结果。')
        setJob(current)
        if (!isPendingJob(current)) {
          if (current.status === 'cancelled') throw new Error('任务已取消。')
          if (current.status !== 'completed') throw new Error(current.error || '生成失败，请在任务中心查看详情。')
          let result
          try {
            result = current.kind === 'artifact_generate'
              ? await documentResult<T>(current)
              : await studioResult<T>(current)
          }
          catch (cause) { throw new Error(`任务已完成，请从任务中心重新打开。${errorMessage(cause)}`) }
          if (result.changed) throw new Error('任务已完成，成果已有更新。请从任务中心核对版本。')
          return result.detail
        }
        await wait()
      }
    } finally {
      if (active.current === id) {
        active.current = null
        setRunning(false)
      }
    }
  }

  async function cancel() {
    const id = active.current
    if (!job || !id || stopping || !isPendingJob(job)) return
    setStopping(true)
    setError('')
    try {
      await request('POST', `/api/jobs/${job.id}/cancel`, {})
    } catch (cause) {
      if (active.current === id) { setStopping(false); setError(errorMessage(cause)) }
    }
  }

  const controls = running && <div className="studio-task">
    <span role="status"><Loader2 className="spin" size={14} aria-hidden="true" />
      {job ? `${jobName(job)} · ${jobStatus(job)}` : '正在提交任务…'}
      {job && ` · ${job.id.slice(0, 8)}`}
      {job && job.progress.total > 0 && ` · ${job.progress.done}/${job.progress.total}`}
    </span>
    {job && isPendingJob(job) && <button type="button" className="text-button" disabled={stopping}
      onClick={() => void cancel()}>{stopping ? '正在取消…' : '取消任务'}</button>}
    <small>关闭窗口后，可在任务中心查看进度和成果。</small>
    {error && <span role="alert">{error}</span>}
  </div>

  return { run, running, controls }
}
