import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpen, Check, ChevronUp, MessageSquarePlus } from 'lucide-react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { RichMarkdown } from './RichMarkdown'
import { ContextCoverage, type WithContextPlan } from './ContextCoverage'
import { StudioSourceCitation } from './StudioSourceCitation'
import { ChapterActivities } from './learning-overviews/ChapterActivities'
import { OverviewGeneration, type OverviewGenerationInput } from './learning-overviews/OverviewGeneration'
import type { OverviewActivityItem, OverviewActivityKind, OverviewActivityLink, OverviewActivityTarget } from './learning-overviews/contracts'
import type { LearningOverviewDetail as Overview, Provider, SavedCitationResolution, Source, SourceCitation } from './types'
import './learning-overviews/studio.css'

type LearningOverviewDetail = WithContextPlan<Overview>
type ProgressChange =
  | { action: 'visit'; chapter_id: string }
  | { action: 'complete'; chapter_id: string; completed: boolean }
  | (OverviewActivityLink & { action: 'attach' | 'detach' })
type Activity = { instance: number; chapterId: string; kind: OverviewActivityKind; artifactId?: string; createdId?: string }

function sameLink(a: OverviewActivityLink, b: OverviewActivityLink) {
  return a.chapter_id === b.chapter_id && a.kind === b.kind && a.artifact_id === b.artifact_id
}

// A lost acknowledgement can leave a successful write on the server. Check its
// actual effect before offering to repeat it with the newly read version.
function applied(detail: LearningOverviewDetail, change: ProgressChange) {
  const progress = detail.progress
  if (change.action === 'visit') return progress.current_chapter_id === change.chapter_id
  if (change.action === 'complete') return progress.completed_chapter_ids.includes(change.chapter_id) === change.completed
  return progress.activities.some(link => sameLink(link, change)) === (change.action === 'attach')
}

export function LearningOverviewStudio({ notebookId, initialOverviewId, providers, sources, activityItems, draftDisabled,
  onChanged, onAsk, renderEditor, renderSource, renderActivity }: {
  notebookId: string; initialOverviewId?: string; providers: Provider[]; sources: Source[]; activityItems: OverviewActivityItem[]
  draftDisabled: boolean; onChanged: () => void; onAsk: (question: string) => void
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderSource: (citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void) => ReactNode
  renderActivity: (target: OverviewActivityTarget) => ReactNode
}) {
  const base = `/api/notebooks/${notebookId}/learning-overviews`
  const task = useStudioTask(notebookId)
  const [detail, setDetail] = useState<LearningOverviewDetail | null>(null)
  const latest = useRef<LearningOverviewDetail | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(Boolean(initialOverviewId))
  const [generating, setGenerating] = useState(false)
  const [pending, setPending] = useState(0)
  const [retry, setRetry] = useState(0)
  const [active, setActive] = useState<Activity | null>(null)
  const nextInstance = useRef(0)
  const activityPanel = useRef<HTMLElement>(null)
  const [activityLocked, setActivityLocked] = useState(false)
  const [unattached, setUnattached] = useState<OverviewActivityLink[]>([])
  const [citationIndex, setCitationIndex] = useState<number | null>(null)
  const [reader, setReader] = useState<{ citation: SourceCitation; resolution: SavedCitationResolution } | null>(null)
  const creating = useRef(false)
  const alive = useRef(false)
  const queue = useRef(Promise.resolve())
  const created = useRef(new Set<string>())
  const busy = generating || pending > 0 || loading
  const chapter = detail && (detail.chapters.find(item => item.id === detail.progress.current_chapter_id) ?? detail.chapters[0])
  const completed = !!chapter && !!detail?.progress.completed_chapter_ids.includes(chapter.id)
  const citation = chapter && citationIndex !== null ? chapter.citations[citationIndex] : undefined

  function accept(data: LearningOverviewDetail) {
    const previous = latest.current
    if (previous?.progress.current_chapter_id !== data.progress.current_chapter_id) {
      setActive(null); setActivityLocked(false); setCitationIndex(null); setReader(null)
    } else {
      setActive(item => {
        if (!item) return null
        const id = item.createdId ?? item.artifactId
        if (!id) return item
        const viewed = { chapter_id: item.chapterId, kind: item.kind, artifact_id: id }
        const wasLinked = previous?.progress.activities.some(link => sameLink(link, viewed))
        return wasLinked && !data.progress.activities.some(link => sameLink(link, viewed)) ? null : item
      })
    }
    latest.current = data; setDetail(data)
    setUnattached(items => items.filter(item => !data.progress.activities.some(link => sameLink(link, item))))
  }
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => { activityPanel.current?.scrollIntoView({ block: 'nearest' }) }, [active?.instance])
  useEffect(() => { if (!active) setActivityLocked(false) }, [active])
  useEffect(() => {
    if (!initialOverviewId) return
    let current = true
    setLoading(true); setError('')
    request<LearningOverviewDetail>('GET', `${base}/${initialOverviewId}`)
      .then(data => { if (current) accept(data) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [base, initialOverviewId, retry])

  async function generate(input: OverviewGenerationInput) {
    if (creating.current) return
    creating.current = true; setGenerating(true); setError('')
    try {
      const data = await task.run<LearningOverviewDetail>(base, input)
      if (alive.current) { accept(data); onChanged() }
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { creating.current = false; if (alive.current) setGenerating(false) }
  }

  function progress(change: ProgressChange) {
    if (!alive.current) return
    setPending(count => count + 1)
    queue.current = queue.current.then(async () => {
      const before = latest.current
      if (!alive.current || !before) return
      if (applied(before, change)) {
        if (change.action === 'attach') setUnattached(items => items.filter(link => !sameLink(link, change)))
        return
      }
      setError('')
      const path = `${base}/${before.id}`
      // Detach removes the chapter's slot for this kind. Keep its old artifact
      // ID locally so a concurrent replacement is never removed on retry.
      const payload = change.action === 'detach'
        ? { action: 'detach', chapter_id: change.chapter_id, kind: change.kind }
        : change
      try {
        const data = await request<LearningOverviewDetail>('PATCH', `${path}/progress`, { ...payload, base_version: before.progress.version })
        if (alive.current) { accept(data); onChanged() }
      } catch (cause) {
        if (!alive.current) return
        try {
          const current = await request<LearningOverviewDetail>('GET', path)
          if (!alive.current) return
          accept(current)
          if (applied(current, change)) { onChanged(); return }
        } catch { /* Keep the original write error; the user can retry. */ }
        if (alive.current) setError(errorMessage(cause))
      }
    }).finally(() => { if (alive.current) setPending(count => count - 1) })
  }
  function attachCreated(link: OverviewActivityLink, instance: number) {
    const receipt = `${instance}:${link.kind}:${link.artifact_id}`
    if (!alive.current || created.current.has(receipt)) return
    created.current.add(receipt)
    setActive(item => item?.instance === instance ? { ...item, createdId: link.artifact_id } : item)
    setUnattached(items => items.some(item => sameLink(item, link)) ? items : [...items, link])
    progress({ ...link, action: 'attach' })
  }
  function closeActivity() { setActive(null); setActivityLocked(false) }
  if (reader) return renderSource(reader.citation, reader.resolution, () => setReader(null))
  return renderEditor(<div className="modal-body lo-studio">
    {task.controls}
    {error && <div role="alert" className="lo-error"><p>{error}</p>
      {!detail && initialOverviewId && <button type="button" className="text-button" disabled={loading} onClick={() => setRetry(n => n + 1)}>重试</button>}
    </div>}
    {!busy && unattached.map(link => <div className="lo-unattached" role="status" key={link.artifact_id}>
      <span>作品已创建，尚未加入原章节。</span><button type="button" className="text-button"
        onClick={() => progress({ ...link, action: 'attach' })}>重新加入章节</button>
    </div>)}
    {loading && <p role="status">正在读取学习概览…</p>}
    {!detail && !initialOverviewId && <OverviewGeneration sources={sources} providers={providers} busy={generating} onGenerate={generate} />}
    {detail && chapter && <><header className="lo-heading"><div><h3>{detail.title}</h3>
      <p>已完成 {detail.completed_count} / {detail.chapter_count} 章</p></div>
      <progress aria-label="学习进度" value={detail.completed_count} max={detail.chapter_count} />
    </header>
    <ContextCoverage plan={detail.context_plan} />
    <div className="lo-layout">
      <section className="lo-index" aria-label="章节目录"><h4><BookOpen size={14} />章节目录</h4>
        {detail.chapters.map((item, i) => {
          const done = detail.progress.completed_chapter_ids.includes(item.id)
          return <button type="button" key={item.id} aria-label={`打开章节 ${item.title}`}
            aria-current={chapter.id === item.id ? 'step' : undefined} disabled={busy || activityLocked}
            onClick={() => { if (chapter.id !== item.id) progress({ action: 'visit', chapter_id: item.id }) }}>
            <span>{i + 1}</span><strong>{item.title}</strong>{done && <Check size={14} aria-label="已完成" />}
          </button>
        })}
      </section>
      <section className="lo-chapter" aria-label="章节内容" key={chapter.id}>
        <header><h3>{chapter.title}</h3><button type="button" className="button secondary" aria-pressed={completed}
          disabled={busy || activityLocked} onClick={() => progress({ action: 'complete', chapter_id: chapter.id, completed: !completed })}>
          <Check size={14} />{completed ? '撤销本章完成' : '标记本章完成'}</button></header>
        <RichMarkdown citations={chapter.citations} citationTitle={item => item.source_title}
          onCitation={item => setCitationIndex(chapter.citations.findIndex(entry => entry.label === item.label))}>{chapter.body}</RichMarkdown>
        <div className="lo-references">{chapter.citations.map((item, i) => <button type="button" key={i}
          aria-label={`核对引用 ${item.label} ${item.source_title}`} aria-pressed={citationIndex === i} disabled={activityLocked}
          onClick={() => setCitationIndex(i)}>[{item.label}] {item.source_title}{item.page != null && ` · 第 ${item.page} 页`}</button>)}</div>
        {citation && citationIndex !== null && <fieldset disabled={activityLocked} className="lo-evidence-fields"><StudioSourceCitation citation={citation} title="章节引用快照" className="lo-citation"
          path={`${base}/${detail.id}/chapters/${chapter.id}/citations/${citationIndex + 1}/resolve`} versionLabel="查看生成本章时的解析段落"
          onOpen={(item, resolution) => { if (!activityLocked) setReader({ citation: item, resolution }) }} /></fieldset>}
        {chapter.question && <aside className="lo-question"><p>{chapter.question}</p><button type="button" className="text-button"
          disabled={busy || draftDisabled || activityLocked} onClick={() => onAsk(chapter.question!)}>
          <MessageSquarePlus size={14} />在对话中追问</button><small>追加到现有草稿，沿用对话已选的资料。</small></aside>}
        <ChapterActivities recommended={chapter.recommended} linked={detail.progress.activities.filter(item => item.chapter_id === chapter.id)}
          items={activityItems} busy={busy || activityLocked} active={active ? { kind: active.kind, artifactId: active.createdId ?? active.artifactId } : undefined}
          onAttach={(kind, id) => progress({ action: 'attach', chapter_id: chapter.id, kind, artifact_id: id })}
          onDetach={(kind, id) => { if (active?.kind === kind && (active.createdId ?? active.artifactId) === id) closeActivity()
            progress({ action: 'detach', chapter_id: chapter.id, kind, artifact_id: id }) }}
          onOpen={(kind, id) => {
            if (active?.kind === kind && (active.createdId ?? active.artifactId) === id) {
              activityPanel.current?.scrollIntoView({ block: 'nearest' }); return
            }
            setActivityLocked(false)
            setActive({ instance: ++nextInstance.current, chapterId: chapter.id, kind, artifactId: id })
          }} />
        {active?.chapterId === chapter.id && <section ref={activityPanel} className="lo-activity" aria-label="当前学习活动" key={active.instance}>
          <header><h4>当前学习活动</h4><button type="button" className="text-button" disabled={busy || activityLocked}
            onClick={closeActivity}><ChevronUp size={14} />收起学习活动</button></header>
          {renderActivity({
            kind: active.kind, artifactId: active.artifactId, title: chapter.title,
            sourceIds: [...new Set(chapter.citations.flatMap(item => item.source_id && sources.some(source => source.id === item.source_id) ? [item.source_id] : []))],
            onCreated: id => attachCreated({ chapter_id: chapter.id, kind: active.kind, artifact_id: id }, active.instance),
            onLockChange: setActivityLocked, onReturn: closeActivity,
          })}
        </section>}
      </section>
    </div></>}
  </div>, (busy && !task.running) || activityLocked)
}
