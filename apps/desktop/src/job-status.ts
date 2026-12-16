import type { Job } from './types'

export const isPendingJob = (job: Pick<Job, 'status'>) => job.status === 'queued' || job.status === 'running'
const names: Record<string, string> = {
  embed: '语义索引', insight: '资料洞见', refresh: '网页刷新', classify: '自动标签',
  podcast_speech: '播客合成', podcast_outline: '播客提纲', notebook_digest: '资料清单', artifact_generate: '作品生成', research_report: '深入研究',
  learning_overview: '学习概览', mind_map: '思维导图', quiz: '测验', infographic: '信息图', learning_deck: '学习卡组',
  video: '讲解视频', short_video: '短视频', cinematic_video: '电影式视频', visual_answer: '视觉问答', style_review: '风格盲评',
}
export const jobName = (job: Pick<Job, 'kind'>) => names[job.kind] ?? '资料处理'
const statusOrder: Record<Job['status'], number> = { queued: 0, running: 1, completed: 2, failed: 2, cancelled: 2 }
const phaseOrder: Record<Job['phase'], number> = { legacy: 0, extract: 0, queued: 1, scheduled: 1, prepare: 2, planning: 2, retrieval: 3, fetch: 3, provider: 3, answering: 4, synthesis: 4, publish: 4, blind_review: 4, done: 5 }
const activePhase: Record<Job['phase'], string> = {
  legacy: '处理中', queued: '等待中', scheduled: '已计划', extract: '解析文件', prepare: '准备资料', planning: '规划检索', retrieval: '检索资料', fetch: '获取网页', provider: '等待模型', answering: '生成回答', synthesis: '汇总回答', publish: '正在保存', blind_review: '风格盲评', done: '已完成',
}

export function jobStatus(job: Pick<Job, 'phase' | 'status'>) {
  if (job.status === 'queued' && job.phase === 'extract') return '等待或解析文件'
  return job.status === 'running' ? (activePhase[job.phase] ?? '处理中') : ({ queued: '等待中', completed: '已完成', failed: '失败', cancelled: '已取消' })[job.status]
}

type Receipt = Pick<Job, 'id' | 'status' | 'created_at' | 'retry_of' | 'phase' | 'progress' | 'updated_at'>
export function advanceJob<T extends Receipt>(current: T | undefined, next: T | undefined): T | undefined {
  if (!current || !next) return current ?? next
  if (current.id !== next.id) return next.retry_of === current.id || next.created_at > current.created_at ? next : current
  if (current.status === 'failed' && next.status === 'cancelled') return next
  const delta = statusOrder[next.status] - statusOrder[current.status]
    || (phaseOrder[next.phase] ?? 0) - (phaseOrder[current.phase] ?? 0)
    || next.progress.done - current.progress.done
    || next.progress.total - current.progress.total
  // A delayed read cannot overwrite a newer phase or undo cancellation.
  return delta > 0 ? next : current
}
