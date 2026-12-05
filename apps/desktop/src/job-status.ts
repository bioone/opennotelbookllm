import type { Job } from './types'

export const isPendingJob = (job: Job) => job.status === 'queued' || job.status === 'running'
const names: Record<string, string> = { embed: '语义索引', insight: '资料洞见', refresh: '网页刷新' }
export const jobName = (job: Job) => names[job.kind] ?? '资料处理'
const statusOrder: Record<Job['status'], number> = { queued: 0, running: 1, completed: 2, failed: 2, cancelled: 2 }
const phaseOrder: Record<Job['phase'], number> = { legacy: 0, queued: 0, prepare: 1, fetch: 2, provider: 2, publish: 3, done: 4 }
const activePhase: Record<Job['phase'], string> = {
  legacy: '处理中', queued: '等待中', prepare: '准备资料', fetch: '获取网页', provider: '等待模型', publish: '正在保存', done: '已完成',
}

export function jobStatus(job: Job) {
  return job.status === 'running' ? activePhase[job.phase] : ({ queued: '等待中', completed: '已完成', failed: '失败', cancelled: '已取消' })[job.status]
}

export function advanceJob(current: Job | undefined, next: Job | undefined): Job | undefined {
  if (!current || !next) return current ?? next
  if (current.id !== next.id) return next.retry_of === current.id || next.created_at > current.created_at ? next : current
  const delta = statusOrder[next.status] - statusOrder[current.status]
    || phaseOrder[next.phase] - phaseOrder[current.phase]
    || next.progress.done - current.progress.done
  // A delayed read cannot overwrite a newer phase or undo cancellation.
  return delta > 0 ? next : current
}
