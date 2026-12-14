import { request } from '../api'
import { jobName } from '../job-status'
import type { Job } from '../types'
import type { StudioTarget, TaskLink } from './catalog'

const collections = {
  learning_overview: 'learning-overviews', mind_map: 'mind-maps', quiz: 'quizzes', infographic: 'infographics',
  short_video: 'short-videos', cinematic_video: 'cinematic-videos', visual_answer: 'visual-answers', video: 'videos',
  podcast_outline: 'podcasts',
} as const
type StudioKind = keyof typeof collections
export const isStudioKind = (kind: string): kind is StudioKind => Object.hasOwn(collections, kind)

// Only result IDs cross the jobs boundary. Use the same domain read as the
// original editor and compare the version before handing it anything.
type ResultIdentity = {
  id: string; notebook_id?: string; deck_id?: string; revision?: number; final_sha256?: string
}
function targetOf(kind: StudioKind, notebookId: string, { id, deck_id }: ResultIdentity): StudioTarget {
  switch (kind) {
    case 'learning_overview': return { type: 'learning-overview', notebookId, overviewId: id }
    case 'mind_map': return { type: 'mind-map', notebookId, mapId: id }
    case 'quiz': return { type: 'quiz', notebookId, quizId: id }
    case 'infographic': return { type: 'infographic', notebookId, infographicId: id }
    case 'short_video': return { type: 'short-video', notebookId, videoId: id }
    case 'cinematic_video': return { type: 'cinematic-video', notebookId, videoId: id }
    case 'visual_answer': return { type: 'visual-answer', notebookId, answerId: id }
    case 'podcast_outline': return { type: 'podcast', episodeId: id }
    case 'video':
      if (!deck_id) throw new Error('找不到讲解视频对应的幻灯片。')
      return { type: 'slides', deckId: deck_id, videoId: id }
  }
}

export async function studioResult<T = unknown>(job: Job) {
  const { notebook_id: notebookId, kind } = job
  const ref = job.result?.result_ref
  if (job.status !== 'completed' || !notebookId || !isStudioKind(kind) || !ref?.id || ref.kind !== kind) {
    throw new Error('没有可核对的任务成果编号。')
  }
  const base = kind === 'video' ? '/api/videos' : `/api/notebooks/${notebookId}/${collections[kind]}`
  const detail = kind === 'podcast_outline'
    ? (await request<Array<T & ResultIdentity>>('GET', base)).find(episode => episode.id === ref.id)
    : await request<T & ResultIdentity>('GET', `${base}/${ref.id}`)
  if (!detail || detail.id !== ref.id || (detail.notebook_id != null && detail.notebook_id !== notebookId)) {
    throw new Error('成果与任务记录不匹配。')
  }
  const version = kind === 'video' ? detail.final_sha256 : detail.revision
  const changed = ref.revision_id != null && String(version) !== ref.revision_id
  const link: TaskLink = { notebookId, label: `打开${jobName(job)}`, target: targetOf(kind, notebookId, detail) }
  return { detail, link, changed }
}

// The scheduled document service stores its exact revision on the original
// receipt. Reading the current head would silently open a newer edit.
export async function documentResult<T>(job: Job) {
  const id = job.result?.artifact_id
  const revision = job.result?.revision_id
  if (!id || !revision) throw new Error('作品任务缺少修订信息。')
  const detail = await request<T & { artifact: { id: string; notebook_id: string }; revision: { id: string } }>(
    'GET', '/api/artifacts/' + id + '/revisions/' + revision,
  )
  if (detail.artifact.id !== id || detail.revision.id !== revision || detail.artifact.notebook_id !== job.notebook_id) {
    throw new Error('作品修订与任务不匹配。')
  }
  return { detail, changed: false }
}
