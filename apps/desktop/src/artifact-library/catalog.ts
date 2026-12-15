import type { Job, Workspace } from '../types'

type SourceSummary = {
  kind: string; id: string; count: number; title: string | null
  warning: 'changed' | 'snapshot' | 'unavailable' | null
}

export type CatalogSupplement = {
  notebook_id: string
  reports: { id: string; question: string; status: string; stop_reason: string; searches_used: number; updated_at: string }[]
  podcasts: { id: string; title: string; status: string; updated_at: string; timeline_id: string | null }[]
  sources: SourceSummary[]
}

// Return the original editor's ID. Task links to a particular publication
// carry its revision too. They must never open the latest revision by accident.
type TaskTarget =
  | { type: 'artifact'; notebookId: string; artifactId: string; revisionId?: string }
  | { type: 'research-job'; jobId: string }
  | { type: 'podcast'; episodeId?: string; timelineId?: string }

export type StudioTarget = TaskTarget
  | { type: 'learning-overview'; notebookId: string; overviewId: string }
  | { type: 'data-table'; notebookId: string; tableId: string }
  | { type: 'mind-map'; notebookId: string; mapId: string }
  | { type: 'quiz'; notebookId: string; quizId: string }
  | { type: 'short-video' | 'cinematic-video'; notebookId: string; videoId: string }
  | { type: 'infographic'; notebookId: string; infographicId: string }
  | { type: 'visual-answer'; notebookId: string; answerId: string }
  | { type: 'study' | 'slides'; deckId: string; videoId?: string }

export type TaskLink = { notebookId: string; target: StudioTarget; label: string }

export function taskLink(job: Job): TaskLink | null {
  const { notebook_id: notebookId, result } = job
  if (!notebookId) return null
  if (job.kind === 'research_report') {
    return { notebookId, label: '查看研究记录', target: { type: 'research-job', jobId: job.id } }
  }
  if (job.status !== 'completed' || !result) return null
  if (job.kind === 'artifact_generate' && result.artifact_id && result.revision_id) {
    return { notebookId, label: '打开生成版本', target: {
      type: 'artifact', notebookId, artifactId: result.artifact_id, revisionId: result.revision_id,
    } }
  }
  if (job.kind === 'podcast_speech' && (result.episode_id || result.timeline_id)) {
    return { notebookId, label: '打开播客', target: {
      type: 'podcast', episodeId: result.episode_id, timelineId: result.timeline_id,
    } }
  }
  // A generated deck travels through the job ticket like any other Studio
  // result; its own result_ref names the deck this job published.
  if (job.kind === 'learning_deck' && result.result_ref?.kind === 'learning_deck' && result.result_ref.id) {
    return { notebookId, label: '打开卡组', target: { type: 'study', deckId: result.result_ref.id } }
  }
  return null
}

export const groups = ['全部', '研究', '学习', '媒体'] as const
export type Group = typeof groups[number]
export type Entry = {
  id: string; title: string; group: Exclude<Group, '全部'>; label: string; status: string
  updated: string; target: StudioTarget; source?: string; warning?: string
}

const sourceWarnings = {
  unavailable: '部分来源已移出或不可用，请查看保存的快照。',
  changed: '来源已变化，成果保留了生成时的内容。',
  snapshot: '旧快照缺少来源版本，请打开后核对。',
}
const reportStates: Record<string, string> = {
  running: '研究中', completed: '研究完成', failed: '研究失败', interrupted: '研究中断', queued: '排队中',
}
const podcastStates: Record<string, string> = {
  draft: '已保存提纲', outlined: '已生成提纲', needs_correction: '台词待修正', needs_review: '台词待确认', voiced: '已合成音频',
}

// Several media APIs include more summary fields than the older workspace
// client required. Keep absent values unknown for old workspaces.
type MediaSummary = { updated_at?: string; created_at?: string; scene_count?: number; card_count?: number; outcome?: string }

export function catalog(workspace: Workspace): Entry[] {
  const notebookId = workspace.notebook.id
  const supplement = workspace.artifact_catalog?.notebook_id === notebookId ? workspace.artifact_catalog : undefined
  const sources = new Map(supplement?.sources.map(item => [item.kind + ':' + item.id, item]))
  const entries: Entry[] = []
  function add(entry: Entry) {
    const source = sources.get(entry.target.type + ':' + entry.id)
    if (source?.title) entry.source = source.count > 1 ? `${source.title} 等 ${source.count} 份资料` : source.title
    if (source?.warning) entry.warning = sourceWarnings[source.warning]
    entries.push(entry)
  }
  for (const item of workspace.artifacts ?? []) {
    if (item.notebook_id !== notebookId) continue
    add({
      id: item.id, title: item.title, group: item.kind === 'study_guide' ? '学习' : '研究',
      label: { study_guide: '学习指南', faq: '常见问题', report: '研究报告' }[item.kind],
      status: `第 ${item.revision_number} 版 · ${item.section_count} 节 · ${item.evidence_count} 条证据`,
      updated: item.updated_at, target: { type: 'artifact', notebookId, artifactId: item.id, revisionId: item.current_revision_id ?? undefined },
    })
  }
  for (const item of supplement?.reports ?? []) {
    const status = item.stop_reason === 'cancelled' ? '已取消' : reportStates[item.status] ?? '状态未知'
    add({ id: item.id, title: item.question, label: '深度研究', group: '研究',
      status: `${status} · 检索 ${item.searches_used} 次`, updated: item.updated_at,
      target: { type: 'research-job', jobId: item.id } })
  }
  for (const item of supplement?.podcasts ?? []) {
    add({ id: item.id, title: item.title, label: '播客', group: '媒体',
      status: podcastStates[item.status] ?? '已保存', updated: item.updated_at,
      target: { type: 'podcast', episodeId: item.id } })
  }
  for (const item of workspace.learning_overviews ?? []) {
    add({ id: item.id, title: item.title, label: '学习概览', group: '学习',
      status: `已完成 ${item.completed_count} / ${item.chapter_count} 章`, updated: item.updated_at,
      target: { type: 'learning-overview', notebookId, overviewId: item.id } })
  }
  for (const item of workspace.data_tables ?? []) {
    if (item.notebook_id !== notebookId) continue
    add({ id: item.id, title: item.title, label: '数据表', group: '研究',
      status: `${item.row_count} 行 · ${item.column_count} 列 · 第 ${item.revision_number} 版`, updated: item.updated_at,
      target: { type: 'data-table', notebookId, tableId: item.id } })
  }
  for (const item of workspace.mind_maps ?? []) {
    if (item.notebook_id !== notebookId) continue
    add({ id: item.id, title: item.title, label: '思维导图', group: '学习',
      status: `${item.node_count} 个节点 · 第 ${item.revision} 版`, updated: item.updated_at,
      target: { type: 'mind-map', notebookId, mapId: item.id } })
  }
  for (const item of workspace.quizzes ?? []) {
    if (item.notebook_id !== notebookId) continue
    add({ id: item.id, title: item.title, label: '测验', group: '学习',
      status: `第 ${item.revision} 版 · ${item.question_count} 题`, updated: item.updated_at,
      target: { type: 'quiz', notebookId, quizId: item.id } })
  }
  for (const item of workspace.decks ?? []) {
    add({ id: item.id, title: item.title, label: '学习卡片', group: '学习',
      status: `第 ${item.position} 张 · 共 ${item.card_count} 张`, updated: item.updated_at,
      target: { type: 'study', deckId: item.id } })
  }
  for (const item of workspace.slides ?? []) {
    add({ id: item.id, title: item.title, label: '幻灯片', group: '媒体',
      status: `${item.page_count} 页${item.video_id ? ' · 有叙述视频' : ''}`, updated: item.updated_at,
      target: { type: 'slides', deckId: item.id } })
  }
  for (const type of ['short-video', 'cinematic-video'] as const) {
    for (const item of (type === 'short-video' ? workspace.short_videos : workspace.cinematic_videos) ?? []) {
      const { scene_count, updated_at } = item as MediaSummary
      add({ id: item.id, title: item.title, label: type === 'short-video' ? '短视频' : '电影式视频', group: '媒体',
        status: scene_count ? `${scene_count} 个场景` : '已保存', updated: updated_at ?? '',
        target: { type, notebookId, videoId: item.id } })
    }
  }
  for (const item of workspace.infographics ?? []) {
    const { card_count, updated_at } = item as MediaSummary
    add({ id: item.id, title: item.title, label: '信息图', group: '媒体',
      status: card_count ? `${card_count} 张图卡` : '已保存', updated: updated_at ?? '',
      target: { type: 'infographic', notebookId, infographicId: item.id } })
  }
  for (const item of workspace.visual_answers ?? []) {
    const { outcome, created_at } = item as MediaSummary
    add({ id: item.id, title: item.question, label: '视觉回答', group: '研究',
      status: outcome === 'insufficient' ? '证据不足' : '已保存', updated: created_at ?? '',
      source: item.source_title, target: { type: 'visual-answer', notebookId, answerId: item.id } })
  }
  return entries.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id))
}

export function filterCatalog(entries: Entry[], group: Group, query: string) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter(entry => {
    if (group !== '全部' && entry.group !== group) return false
    const text = [entry.title, entry.label, entry.source, entry.status].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  })
}
