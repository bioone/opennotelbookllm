import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Archive, ArrowUp, BookOpen, BookMarked, Check, CheckCircle2, ChevronDown, ChevronRight,
  Circle, Copy, Download, FileText, FolderOpen, Globe, Layers, Link2, ListChecks, Loader2,
  MessageSquare, Monitor, Moon, Notebook as NotebookIcon, Pencil, Plus, Radio, Search, Settings2, Sparkles,
  Sun, Trash2, Upload, X, AlertCircle, RotateCw, KeyRound, Save,
} from 'lucide-react'
import { PdfViewer, type PageAnchor } from './PdfViewer'
import { PodcastStudio } from './PodcastStudio'
import { RichMarkdown } from './RichMarkdown'
import { errorMessage, nativeBridge, request } from './api'
import { captureEvidenceReturn, restoreEvidenceReturn, type EvidenceReturn } from './evidence-return'
import { EgressBlockedNotice, EgressPolicyPanel, onOpenEgressSettings } from './egress-policy'
import { advanceJob, isPendingJob, jobName, jobStatus } from './job-status'
import { SourceChat } from './SourceChat'
import { LivePreview, canStopTurn } from './LiveChat'
import { useNotebookTurn } from './useNotebookTurn'
import { SourceInsights } from './SourceInsights'
import { LibraryInsights } from './LibraryInsights'
import { LibraryNote, type SearchNoteTarget, type SearchTarget } from './LibrarySearch'
import { LibraryResearch } from './LibraryResearch'
import { NotebookSearch } from './NotebookSearch'
import { ImportReceipts, ImportSettingsForm, ImportWizard, useImportActivity } from './SourceImports'
import { SourceLibrary, SourceLibraryForm, sourceKind, type LibraryAction } from './SourceLibrary'
import { TemplateManager, templateProvider } from './TemplateManager'
import { TaskCenter } from './TaskCenter'
import { TableSheet, type SheetCell } from './TableSheet'
import { SlideEditor } from './SlideEditor'
import { StudySession } from './StudySession'
import { ArtifactEditor } from './ArtifactEditor'
import type { Citation, CitationLocator, ContextPlan, EmbeddingMode, ImportSettings, InsightCitation, Job, Message, Note, NoteCitation, Notebook, Provider, Runtime, SearchHit, Session, Source, SourceCitation, SourceContextLevel, SourceDetail, SourceExcerptCitation, SourceInsight, Transformation, Workspace, NoteDetail } from './types'
import { INSUFFICIENT_MARKER } from './types'

type ModalState =
  | { type: 'notebook'; notebook?: Notebook }
  | { type: 'import' }
  | { type: 'import-history' }
  | { type: 'workspace-backup' }
  | { type: 'library-form'; action: 'edit' | 'link'; source: Source }
  | { type: 'web-refresh'; source: Source }
  | { type: 'source-snapshot'; citation: SourceCitation; returnTo?: EvidenceReturn }
  | { type: 'provider' }
  | { type: 'note'; note?: Note; initial?: string; title?: string; kind?: Note['kind']; originMessageId?: string }
  | { type: 'note-origin'; noteId: string }
  | { type: 'saved-citation'; noteId: string; label: number; citation: Citation }
  | { type: 'search-note'; target: SearchNoteTarget }
  | { type: 'note-citation'; citation: NoteCitation }
  | { type: 'insight-citation'; citation: InsightCitation; notebookId: string }
  | { type: 'source'; sourceId: string; citation?: SourceCitation; chunkId?: string; insight?: { id: string; notebookId?: string }; libraryResult?: boolean; returnTo?: EvidenceReturn; anchorPhrase?: string; anchorOccurrence?: number; anchorPage?: number }
  | { type: 'search' }
  | { type: 'template' }
  | { type: 'session-rename'; session: Session }
  | { type: 'podcast' }
  | { type: 'task-center' }
  | { type: 'artifact'; artifactId?: string }
  | { type: 'slides' }
  | { type: 'study'; deckId?: string }
  | { type: 'confirm'; title: string; description: string; confirmLabel?: string; danger?: boolean; action: () => Promise<void> }
  | null
type Toast = { message: string; error?: boolean }
const formatDate = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(new Date(value))

const noteKind = { manual: '我的笔记', answer: '对话摘录', transformation: '分析成果' }
const citationTitle = (citation: Citation | SourceExcerptCitation) => citation.kind === 'note' ? citation.note_title : citation.kind === 'insight' ? citation.insight_title : citation.source_title
const citationTag = (citation: Citation) => citation.kind === 'note' ? '笔记' : citation.kind === 'insight' ? '洞见' : citation.page === null ? '' : `第 ${citation.page} 页`
const contextLabel: Record<SourceContextLevel, string> = { excluded: '排除', insights: '仅洞见', full: '全文' }
type SourceContext = Record<string, SourceContextLevel>

function syncSourceContext(sources: Source[], current: SourceContext = {}): SourceContext {
  // Keep choices for temporarily absent IDs until the notebook is reopened.
  // A late refresh or a relink of the same source must not reset an exclusion.
  const updated = Object.fromEntries(sources.map(source => {
    const level = current[source.id] ?? (source.insight_count > 0 ? 'insights' : 'full')
    // Losing the last insight must never silently include raw text.
    return [source.id, level === 'insights' && !source.insight_count ? 'excluded' : level]
  }))
  return { ...current, ...updated }
}

function nextContext(source: Source, current: SourceContextLevel): SourceContextLevel {
  if (current === 'full') return 'excluded'
  return current === 'excluded' && source.insight_count > 0 ? 'insights' : 'full'
}


function Spinner({ label }: { label?: string }) {
  return <span className="loading-inline"><Loader2 size={16} className="spin" />{label}</span>
}
function ErrorBox({ children }: { children: ReactNode }) {
  return <div className="error-box" role="alert"><AlertCircle size={17} /><span>{children}</span></div>
}
function SourceGlyph({ kind, size = 17 }: { kind: Source['kind']; size?: number }) {
  return kind === 'web' ? <Globe size={size} /> : <FileText size={size} />
}
function Modal({ title, subtitle, children, onClose, wide = false, locked = false, restoreFocus = true }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; wide?: boolean; locked?: boolean; restoreFocus?: boolean }) {
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const focusTimer = setTimeout(() => panel.current?.querySelector<HTMLElement>('input, textarea, select, button')?.focus(), 40)
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !locked) onClose()
      if (event.key !== 'Tab') return
      const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]') ?? [])
        .filter(node => !node.closest('[hidden]'))
      if (!nodes?.length) return
      const first = nodes[0], last = nodes[nodes.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', keydown)
    // An evidence view that returns to a conversation places the caret itself, so
    // its own focus restore must not scroll the recorded answer away again.
    return () => { clearTimeout(focusTimer); document.removeEventListener('keydown', keydown); if (restoreFocus) previous?.focus() }
  }, [onClose, locked, restoreFocus])
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !locked) onClose() }}>
    <div ref={panel} className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="modal-heading"><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" aria-label="关闭窗口" disabled={locked} onClick={onClose}><X size={19} /></button></header>
      {children}
    </div>
  </div>
}

function Markdown<C extends Citation | SourceExcerptCitation = Citation>({ children, citations = [], onCitation }: { children: string; citations?: C[]; onCitation?: (c: C) => void }) {
  return <RichMarkdown citations={citations} onCitation={onCitation} citationTitle={citationTitle}>{children}</RichMarkdown>
}

type ThemeMode = 'system' | 'light' | 'dark'
const nextTheme = (mode: ThemeMode): ThemeMode => mode === 'system' ? 'dark' : mode === 'dark' ? 'light' : 'system'
const themeLabel: Record<ThemeMode, string> = { system: '外观：跟随系统', light: '外观：浅色模式', dark: '外观：深色模式' }

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem('on-theme')
      return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system'
    } catch { return 'system' }
  })
  useEffect(() => {
    try { localStorage.setItem('on-theme', theme) } catch { /* ignore */ }
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const effective = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme
      document.documentElement.dataset.theme = effective
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])
  const [notebooks, setNotebooks] = useState<Notebook[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [library, setLibrary] = useState<{ kind: 'sources'; target?: string } | { kind: 'search' } | null>(null)
  const [libraryRevision, setLibraryRevision] = useState(0)
  const activeRef = useRef<string | null>(null)
  activeRef.current = activeId
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [sourceContext, setSourceContext] = useState<SourceContext>({})
  const [selectedNotes, setSelectedNotes] = useState<Set<string>>(new Set())
  const [providers, setProviders] = useState<Provider[]>([])
  const [providerId, setProviderId] = useState('')
  const [templates, setTemplates] = useState<Transformation[]>([])
  const [embeddingMode, setEmbeddingMode] = useState<EmbeddingMode>('ask')
  const [runtime, setRuntime] = useState<Runtime | null>(null)
  const [modal, setModal] = useState<ModalState>(null)
  const closeModal = useCallback(() => setModal(null), [])
  // T22-A: a refusal anywhere in the application can hand the user straight to
  // the switch that caused it, without threading a callback through every
  // conversation, reader and import dialog in between.
  useEffect(() => onOpenEgressSettings(() => setModal({ type: 'provider' })), [])
  const openLibraryNote = (target: SearchNoteTarget) => setModal({ type: 'search-note', target })
  const openLibrarySource = ({ sourceId, chunkId, insightId }: SearchTarget) => setModal({
    type: 'source', sourceId, chunkId, insight: insightId ? { id: insightId } : undefined, libraryResult: true,
  })
  const [toast, setToast] = useState<Toast | null>(null)
  const [booting, setBooting] = useState(true)
  const [fatal, setFatal] = useState('')
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [workspaceError, setWorkspaceError] = useState('')
  const [workspaceReload, setWorkspaceReload] = useState(0)
  const [showArchived, setShowArchived] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  // T06. Context plans of the turns this window actually watched, keyed by the
  // saved answer id. The core computes the plan per turn and does not store it,
  // so this is deliberately not rebuilt when a session is reopened.
  const [turnPlans, setTurnPlans] = useState<Record<string, ContextPlan>>({})
  const [chatLoading, setChatLoading] = useState(false)
  const [draft, setDraft] = useState('')
  const [chatMode, setChatMode] = useState<'retrieval' | 'context'>('context')
  const [chatError, setChatError] = useState('')
  const [transforming, setTransforming] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const threadEnd = useRef<HTMLDivElement>(null)
  const threadRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const sessionRequest = useRef(0)
  const sessionRef = useRef<string | null>(null)
  sessionRef.current = sessionId
  const notify = useCallback((message: string, error = false) => setToast({ message, error }), [])

  const refreshProviders = useCallback(async () => {
    const list = await request<Provider[]>('GET', '/api/providers')
    setProviders(list)
    setProviderId(current => list.some(p => p.id === current) ? current : list.find(p => p.is_default)?.id || list[0]?.id || '')
  }, [])

  const initialize = useCallback(async () => {
    setBooting(true); setFatal('')
    try {
      const [list, modelList, transformations, state, importSettings] = await Promise.all([
        request<Notebook[]>('GET', '/api/notebooks'),
        request<Provider[]>('GET', '/api/providers'),
        request<Transformation[]>('GET', '/api/transformations'),
        window.notebook ? window.notebook.runtime() : request<{ version: string }>('GET', '/api/health').then(h => ({ state: 'ready' as const, version: h.version, key_storage: 'memory' as const })),
        request<ImportSettings>('GET', '/api/source-import-settings'),
      ])
      if (state.state === 'error') throw new Error(state.error || '本机服务启动失败。')
      setNotebooks(list); setProviders(modelList); setTemplates(transformations); setRuntime(state)
      setEmbeddingMode(importSettings.default_embedding_option)
      setProviderId(modelList.find(p => p.is_default)?.id || modelList[0]?.id || '')
      setActiveId(current => list.some(n => n.id === current) ? current : list.find(n => !n.archived)?.id || null)
    } catch (error) { setFatal(errorMessage(error)) }
    finally { setBooting(false) }
  }, [])
  useEffect(() => { void initialize() }, [initialize])
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(null), toast.error ? 9000 : 4500); return () => clearTimeout(timer) }, [toast])

  const loadSession = useCallback(async (id: string | null) => {
    const ticket = ++sessionRequest.current
    setSessionId(id); setMessages([]); setTurnPlans({}); setChatError('')
    if (!id) { setChatLoading(false); return }
    setChatLoading(true)
    try {
      const data = await request<{ session: Session; messages: Message[] }>('GET', `/api/sessions/${id}`)
      if (ticket === sessionRequest.current) setMessages(data.messages)
    } catch (error) { if (ticket === sessionRequest.current) setChatError(errorMessage(error)) }
    finally { if (ticket === sessionRequest.current) setChatLoading(false) }
  }, [])

  const localWorkspaceChange = useRef(0)
  const refreshWorkspace = useCallback(async (id = activeRef.current) => {
    if (!id) return
    for (;;) {
      const revision = localWorkspaceChange.current
      const [data, list] = await Promise.all([request<Workspace>('GET', `/api/notebooks/${id}/workspace`), request<Notebook[]>('GET', '/api/notebooks')])
      // Re-read if this snapshot predates a receipt returned by a successful write.
      if (activeRef.current === id && revision !== localWorkspaceChange.current) continue
      setNotebooks(list)
      if (activeRef.current !== id) return
      setWorkspace(data)
      setSourceContext(current => syncSourceContext(data.sources, current))
      setSelectedNotes(current => new Set([...current].filter(noteId => data.notes.some(note => note.id === noteId))))
      return
    }
  }, [])

  const { turn: localPending, stop: stopChat, send: sendChat } = useNotebookTurn(library ? null : activeId, {
    onSession: setSessionId, onMessages: setMessages, onDraft: setDraft, onError: setChatError, refresh: refreshWorkspace,
    onPlan: (messageId, plan) => { if (plan) setTurnPlans(current => ({ ...current, [messageId]: plan })) },
  })

  const addInsightNote = useCallback((note: Note) => {
    if (activeRef.current !== note.notebook_id) return
    localWorkspaceChange.current++
    setWorkspace(current => {
      if (current?.notebook.id !== note.notebook_id || current.notes.some(item => item.id === note.id)) return current
      return { ...current, notebook: { ...current.notebook, note_count: current.notes.length + 1 }, notes: [note, ...current.notes] }
    })
  }, [])

  const recordJob = useCallback((job: Job) => {
    if (!job.notebook_id || activeRef.current !== job.notebook_id) return
    localWorkspaceChange.current++
    setWorkspace(current => {
      if (current?.notebook.id !== job.notebook_id) return current
      const known = current.jobs.find(item => item.id === job.id)
      const jobs = known ? current.jobs.map(item => item.id === job.id ? (advanceJob(item, job) ?? item) : item) : [job, ...current.jobs]
      return { ...current, jobs }
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    setWorkspace(null); setSourceContext({}); setSelectedNotes(new Set()); setDraft(''); setChatError(''); setWorkspaceError('')
    void loadSession(null)
    if (!activeId) return
    setWorkspaceLoading(true)
    request<Workspace>('GET', `/api/notebooks/${activeId}/workspace`).then(async data => {
      if (cancelled) return
      setWorkspace(data); setSourceContext(syncSourceContext(data.sources))
      await loadSession(data.sessions[0]?.id || null)
    }).catch(error => { if (!cancelled) setWorkspaceError(errorMessage(error)) }).finally(() => { if (!cancelled) setWorkspaceLoading(false) })
    return () => { cancelled = true }
  }, [activeId, loadSession, workspaceReload])

  function libraryChanged(message: string, warning = false) {
    localWorkspaceChange.current++
    setLibraryRevision(revision => revision + 1)
    notify(message, warning)
    // A successful write must not be offered for replay if only the refresh fails.
    void refreshWorkspace().catch(() => notify(`${message} 笔记本未刷新，请重新打开。`, true))
  }

  function libraryAction(action: LibraryAction, source: Source) {
    if (action === 'edit' || action === 'link') { setModal({ type: 'library-form', action, source }); return }
    const path = `/api/sources/${source.id}`
    if (action === 'delete') {
      setModal({ type: 'confirm', title: '从全局资料库删除？', confirmLabel: '确认全局删除', description: `“${source.title}”将从所有笔记本移除，原文、本地文件副本、索引、洞见和单资料对话将删除。不会删除你导入前的文件；笔记本对话中的引用快照保留。此操作无法撤销。`, action: async () => {
        const result = await request<{ cleanup_pending: boolean }>('DELETE', path)
        libraryChanged(result.cleanup_pending ? '资料已删除。本地文件副本未完全回收，重启时将重试。' : '资料已从全局资料库删除。', result.cleanup_pending)
      } })
    } else {
      setModal({ type: 'web-refresh', source })
    }
  }

  const pendingJobs = workspace?.jobs.filter(isPendingJob).map(job => job.id).sort().join(',') || ''
  useEffect(() => {
    if (!pendingJobs || !activeId) return
    const ids = pendingJobs.split(',')
    let stopped = false
    async function poll() {
      const reads = await Promise.allSettled(ids.map(id => request<Job>('GET', `/api/jobs/${id}`)))
      if (stopped) return
      let terminal = false
      for (const result of reads) {
        if (result.status !== 'fulfilled') continue
        recordJob(result.value)
        terminal ||= !isPendingJob(result.value)
      }
      if (terminal) void refreshWorkspace(activeId).catch(() => {})
      timer = setTimeout(poll, 900)
    }
    let timer = setTimeout(poll, 0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [pendingJobs, activeId, refreshWorkspace, recordJob])

  const webPublished = useCallback(() => {
    localWorkspaceChange.current++
    setLibraryRevision(revision => revision + 1)
    void refreshWorkspace().catch(() => {})
  }, [refreshWorkspace])
  const importsPublished = useCallback((count: number) => {
    localWorkspaceChange.current++
    setLibraryRevision(current => current + 1)
    notify(`已添加 ${count} 份资料。`)
    void refreshWorkspace().catch(() => notify('资料已添加，无法刷新工作区。请重新打开笔记本查看。', true))
  }, [notify, refreshWorkspace])
  const importActivity = useImportActivity(!booting && !fatal, modal?.type === 'import-history', importsPublished)
  const openImportedSource = (sourceId: string) => setModal({ type: 'source', sourceId })
  useEffect(() => { threadEnd.current?.scrollIntoView({ behavior: localPending ? 'instant' : 'smooth', block: 'end' }) }, [messages.length, localPending, chatLoading])
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !modal && !booting && !fatal) {
        event.preventDefault()
        if (activeRef.current && !library) setModal({ type: 'search' })
        else if (library?.kind !== 'search') setLibrary({ kind: 'search' })
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [library, modal, booting, fatal])

  const currentProvider = providers.find(p => p.id === providerId)
  const sources = workspace?.sources || []
  const selected = sources.filter(s => sourceContext[s.id] === 'insights' || sourceContext[s.id] === 'full')
  const fullSourceIds = sources.filter(s => sourceContext[s.id] === 'full').map(s => s.id)
  const hasSelection = selected.length > 0 || selectedNotes.size > 0
  const hasEvidence = sources.length > 0 || Boolean(workspace?.notes.length)
  const isSending = Boolean(localPending)
  const onCitation = (citation: Citation, message: Message) => {
    // T20-A: opening evidence from a conversation records the answer it came from,
    // so returning restores the reading position and the unsent question.
    const returnTo = captureEvidenceReturn(threadRef.current, message.id, sessionRef.current, draft) ?? undefined
    if (citation.kind === 'note') setModal({ type: 'note-citation', citation })
    else if (citation.kind === 'insight') {
      if (activeId) setModal({ type: 'insight-citation', citation, notebookId: activeId })
    } else if (citation.source_id && sources.some(source => source.id === citation.source_id)) {
      setModal({ type: 'source', sourceId: citation.source_id, citation, returnTo })
    } else setModal({ type: 'source-snapshot', citation, returnTo })
  }

  function returnFromEvidence(target?: EvidenceReturn) {
    // Restore before the inspector unmounts: the conversation keeps its layout
    // under an overlay, and a deferred restore would race the next frame.
    if (target) {
      const { draft: unsent } = restoreEvidenceReturn(target, threadRef.current, sessionRef.current)
      if (unsent !== null) { setDraft(unsent); composerRef.current?.focus() }
    }
    setModal(null)
  }

  function setAllSourceContext(level: SourceContextLevel) {
    const updates = Object.fromEntries(sources.map(source => [source.id, level === 'insights' && !source.insight_count ? 'excluded' : level]))
    setSourceContext(current => ({ ...current, ...updates }))
  }

  const openSearchHit = (item: SearchHit) => {
    if (item.kind === 'insight') {
      if (activeId) setModal({ type: 'source', sourceId: item.source_id, insight: { id: item.insight_id, notebookId: activeId } })
      return
    }
    if (item.kind !== 'note') { setModal({ type: 'source', sourceId: item.source_id, chunkId: item.id }); return }
    const note = workspace?.notes.find(n => n.id === item.note_id)
    if (note) setModal({ type: 'note', note })
    else notify('该笔记不在当前笔记本，请刷新后重试。', true)
  }

  function sendMessage(event?: FormEvent) {
    event?.preventDefault()
    const question = draft.trim(), notebookId = activeId
    if (!question || !notebookId || workspace?.notebook.id !== notebookId || isSending || !hasSelection || !providerId) return
    const context = Object.fromEntries(selected.map(s => [s.id, sourceContext[s.id]]))
    void sendChat(question, sessionId, { source_context: context, note_ids: [...selectedNotes], provider_id: providerId, mode: chatMode })
  }

  async function runTransformation(template: Transformation) {
    const notebookId = activeId
    if (!notebookId || !fullSourceIds.length) { notify('先将需要分析原文的资料设为「全文」。', true); return }
    if (!templateProvider(template, providers)) {
      if (template.provider_id) notify('模板的模型连接已删除，请在「管理分析模板」中更换。', true)
      else setModal({ type: 'provider' })
      return
    }
    setTransforming(template.id)
    try {
      const note = await request<Note>('POST', `/api/transformations/${template.id}/run`, { notebook_id: notebookId, source_ids: fullSourceIds })
      await refreshWorkspace(notebookId)
      if (activeRef.current === notebookId) setModal({ type: 'note', note })
      notify('分析已完成，并保存为笔记。')
    } catch (error) { notify(errorMessage(error), true) }
    finally { setTransforming(null) }
  }

  async function embedSource(source: Source) {
    if (!currentProvider?.embedding_model) { notify('请先在模型设置中填写向量模型，再建立语义索引。', true); setModal({ type: 'provider' }); return }
    try {
      const job = await request<Job>('POST', `/api/sources/${source.id}/embed`, { notebook_id: activeId, provider_id: providerId })
      recordJob(job)
      notify('语义索引任务已提交。')
    }
    catch (error) { notify(errorMessage(error), true) }
  }

  async function changeJob(job: Job, action: 'cancel' | 'retry') {
    try {
      const receipt = await request<Job>('POST', `/api/jobs/${job.id}/${action}`, {})
      recordJob(receipt)
      // Completion can win the race with cancellation; refresh the source's derived data.
      if (receipt.status === 'completed') void refreshWorkspace(job.notebook_id).catch(() => {})
    } catch (error) { notify(errorMessage(error), true) }
  }

  async function importNotebook() {
    try {
      const imported = await nativeBridge().importNotebook()
      if (!imported) return
      const [books, nextProviders] = await Promise.all([
        request<Notebook[]>('GET', '/api/notebooks'),
        request<Provider[]>('GET', '/api/providers'),
      ])
      setNotebooks(books)
      setProviders(nextProviders)
      setActiveId(imported.id)
      setShowArchived(imported.archived)
      setLibrary(null)
      const embedding = nextProviders.find(item => item.is_default) ?? nextProviders[0]
      const canIndex = Boolean(embedding?.embedding_model.trim() && embedding.kind !== 'anthropic')
      const keyReady = embedding?.kind === 'ollama' || embedding?.has_key === true
      if (imported.source_count > 0 && canIndex && keyReady) {
        setModal({
          type: 'confirm',
          title: '重建语义索引？',
          confirmLabel: '开始重建',
          danger: false,
          description: `「${imported.name}」已导入。备份不含向量。现在可以用「${embedding?.name}」的向量模型重建全库索引；资料、洞见和笔记会发送到该服务。`,
          action: async () => {
            await request('POST', '/api/search/index', {})
            setLibrary({ kind: 'search' })
            notify('已开始重建向量索引。进度可在全库搜索中查看。')
          },
        })
      } else if (imported.source_count > 0 && canIndex) {
        setModal({ type: 'provider' })
        notify(`「${imported.name}」已导入。默认连接还没有 API 密钥，填好后可在全库搜索中重建索引。`)
      } else {
        notify(imported.source_count > 0
          ? '笔记本已导入。备份不含向量和 API 密钥；配置向量模型后可在全库搜索中重建索引。'
          : '笔记本已导入。')
      }
    } catch (error) { notify(errorMessage(error), true) }
  }
  async function exportNotebook() {
    if (!activeId) return
    try { if (await nativeBridge().exportNotebook(activeId)) notify('笔记本已导出；模型密钥不会包含在文件中。') }
    catch (error) { notify(errorMessage(error), true) }
  }
  async function copyMessage(message: Message) {
    try { await navigator.clipboard.writeText(message.content); setCopiedId(message.id); setTimeout(() => setCopiedId(null), 1800) }
    catch { notify('未能访问剪贴板，请手动选择并复制文字。', true) }
  }
  function answerToNote(message: Message) {
    // Saving from a committed answer goes through the structured route, so the
    // original answer and its citations are stored as snapshots instead of being
    // flattened into a text appendix that could later be mistaken for evidence.
    setModal({ type: 'note', initial: message.content, title: '对话摘录', kind: 'answer', originMessageId: message.id })
  }

  const libraryTarget = library?.kind === 'sources' ? library.target : undefined
  async function refreshAfterNoteChange(notebookId: string) {
    setLibraryRevision(value => value + 1)
    if (activeRef.current === notebookId) await refreshWorkspace(notebookId)
  }
  function renderNote(notebookId: string, fields: { note?: Note; initial?: string; title?: string; kind?: Note['kind']; originMessageId?: string }) {
    return <NoteDialog notebookId={notebookId} note={fields.note} initial={fields.initial} initialTitle={fields.title} kind={fields.kind} originMessageId={fields.originMessageId} onClose={closeModal}
      onSaved={async () => { await refreshAfterNoteChange(notebookId); closeModal(); notify('笔记已保存。') }}
      onDelete={note => setModal({ type: 'confirm', title: '删除这条笔记？', description: `“${note.title}”将永久删除。`, action: async () => {
        await request('DELETE', `/api/notes/${note.id}`); await refreshAfterNoteChange(note.notebook_id); notify('笔记已删除。')
      } })} />
  }
  const visibleNotebooks = notebooks.filter(n => n.archived === showArchived)
  return <div className="app-shell">
    <aside className="sidebar" aria-label="笔记本导航">
      <div className="brand"><div className="brand-symbol"><BookOpen size={23} strokeWidth={1.6} /></div><div className="brand-text"><strong>Open Notebook</strong><span>你的个人研究空间</span></div></div>
      <button className="new-notebook" aria-label="新建笔记本" title="新建笔记本" onClick={() => setModal({ type: 'notebook' })} disabled={Boolean(fatal) || booting}><Plus size={17} /><span>新建笔记本</span></button>
      <button className={`sidebar-action library-nav ${library?.kind === 'sources' ? 'active' : ''}`} aria-label="打开全局资料库" aria-current={library?.kind === 'sources' ? 'page' : undefined} onClick={() => setLibrary({ kind: 'sources' })} disabled={Boolean(fatal) || booting}><FolderOpen size={17} /><span>全局资料库</span></button>
      <button className={`sidebar-action ${library?.kind === 'search' ? 'active' : ''}`} aria-label="全库搜索" title="全库搜索" aria-current={library?.kind === 'search' ? 'page' : undefined} onClick={() => setLibrary({ kind: 'search' })} disabled={Boolean(fatal) || booting}><Search size={17} /><span>全库搜索</span></button>
      <div className="nav-section-heading"><span>{showArchived ? '已归档' : '我的笔记本'}</span><span>{visibleNotebooks.length}</span></div>
      <nav className="notebook-nav">{visibleNotebooks.map(notebook => <button key={notebook.id} title={notebook.name} className={`notebook-nav-item ${!library && notebook.id === activeId ? 'active' : ''}`} onClick={() => { setActiveId(notebook.id); setLibrary(null) }} aria-current={!library && notebook.id === activeId ? 'page' : undefined}>
        <NotebookIcon size={17} /><span>{notebook.name}</span><small>{notebook.source_count}</small>
      </button>)}{!visibleNotebooks.length && !booting && <p className="sidebar-empty">{showArchived ? '还没有归档笔记本' : '从一个研究主题开始'}</p>}</nav>
      <div className="sidebar-bottom">
        <button className={`sidebar-action ${showArchived ? 'active' : ''}`} onClick={() => setShowArchived(v => !v)}><Archive size={17} /><span>{showArchived ? '返回我的笔记本' : '已归档'}</span></button>
        <button className="sidebar-action" onClick={() => void importNotebook()} disabled={Boolean(fatal) || booting}><Upload size={17} /><span>导入笔记本</span></button>
        <button className="sidebar-action" aria-label="工作区备份" title="工作区备份" onClick={() => setModal({ type: 'workspace-backup' })} disabled={booting}><Save size={17} /><span>工作区备份</span></button>
        <button className="sidebar-action" aria-label="管理分析模板" title="管理分析模板" onClick={() => setModal({ type: 'template' })} disabled={Boolean(fatal) || booting}><ListChecks size={17} /><span>管理分析模板</span></button>
        <button className="sidebar-action" aria-label="播客提纲" title="播客提纲" onClick={() => setModal({ type: 'podcast' })} disabled={Boolean(fatal) || booting || !activeId}><Radio size={17} /><span>播客提纲</span></button>
        <button className="sidebar-action" aria-label="模型与设置" title="模型与设置" onClick={() => setModal({ type: 'provider' })} disabled={Boolean(fatal) || booting}><Settings2 size={17} /><span>模型与设置</span>{providers.length > 0 && <span className="tiny-status" />}</button>
        <button className="sidebar-action" aria-label="导入记录" title="导入记录" onClick={() => setModal({ type: 'import-history' })} disabled={Boolean(fatal) || booting}><ListChecks size={17} /><span>导入记录</span>{importActivity.jobs.some(isPendingJob) && <span className="tiny-status" />}</button>
        <button className="sidebar-action" aria-label="任务中心" title="任务中心" onClick={() => setModal({ type: 'task-center' })} disabled={Boolean(fatal) || booting}><RotateCw size={17} /><span>任务中心</span></button>
        <div className="local-status"><span className={`status-dot ${fatal ? 'offline' : ''}`} /><span>{fatal ? '服务未连接' : '本机工作区'}</span><small>v{runtime?.version || '0.1.0'}</small><button type="button" className="icon-button mini theme-toggle" aria-label={themeLabel[theme]} title={`${themeLabel[theme]}（点击切换）`} onClick={() => setTheme(nextTheme)}>{theme === 'dark' ? <Moon size={13} /> : theme === 'light' ? <Sun size={13} /> : <Monitor size={13} />}</button></div>
      </div>
    </aside>

    <main className="main-area">
      {booting ? <div className="full-state"><div className="welcome-mark"><BookOpen size={38} /></div><Spinner label="正在打开你的研究空间…" /></div>
        : fatal ? <div className="full-state"><div className="welcome-mark error-mark"><AlertCircle size={36} /></div><h1>暂时无法连接工作区</h1><p>{fatal}</p><button className="button primary" onClick={() => void initialize()}><RotateCw size={16} />重新连接</button></div>
          : library?.kind === 'search' ? <LibraryResearch notebooks={notebooks} revision={libraryRevision} providers={providers} onOpenSource={openLibrarySource} onOpenNote={openLibraryNote} onSaved={webPublished} />
          : library?.kind === 'sources' ? <SourceLibrary notebooks={notebooks} target={notebooks.find(book => book.id === libraryTarget)} revision={libraryRevision}
            onImport={() => setModal({ type: 'import' })} onOpen={source => setModal({ type: 'source', sourceId: source.id })} onAction={libraryAction} />
          : !activeId ? <div className="full-state welcome-state"><div className="welcome-art"><div className="art-page back"><Layers size={22} /></div><div className="art-page front"><BookOpen size={35} /><span /><span /><span /></div><span className="art-star"><Sparkles size={22} /></span></div><p className="eyebrow">让资料成为知识</p><h1>为下一个好问题，<br />建立一本笔记。</h1><p>把文档、网页和想法放在一起。<br />带着来源提问，把发现留在自己的研究空间。</p><button className="button primary large" onClick={() => setModal({ type: 'notebook' })}><Plus size={18} />创建第一本笔记本</button><button className="text-button" onClick={() => void importNotebook()}><Upload size={15} />导入已有笔记本</button></div>
            : workspaceLoading ? <div className="full-state"><Spinner label="正在打开笔记本…" /></div>
              : workspaceError ? <div className="full-state"><ErrorBox>{workspaceError}</ErrorBox><button className="button secondary" onClick={() => setWorkspaceReload(value => value + 1)}>重新载入</button></div>
                : workspace?.notebook.id === activeId && <>
                  <header className="workspace-header"><div className="notebook-heading"><div className="breadcrumb"><BookMarked size={13} />我的研究空间<ChevronRight size={12} /><span>笔记本</span></div><button className="notebook-title-button" onClick={() => setModal({ type: 'notebook', notebook: workspace.notebook })}><h1>{workspace.notebook.name}</h1><Pencil size={14} /></button><p>{workspace.notebook.description || '收集资料，提出问题，留下自己的发现。'}</p></div><div className="header-actions"><button className="button secondary compact" onClick={() => setModal({ type: 'search' })}><Search size={15} /><span>搜索资料</span><kbd>⌘ K</kbd></button><button className="icon-button export-button" title="导出笔记本" aria-label="导出笔记本" onClick={() => void exportNotebook()}><Download size={18} /></button></div></header>
                  <div className="workspace-grid">
                    <section className="sources-pane pane" aria-label="资料">
                      <div className="pane-heading"><h2>资料<span className="count-badge">{sources.length}</span></h2><button className="icon-button small" aria-label="搜索资料" title="搜索资料" onClick={() => setModal({ type: 'search' })}><Search size={16} /></button></div>
                      <div className="pane-padding source-entry-actions"><button className="add-source-button" onClick={() => setModal({ type: 'import' })}><Plus size={17} />添加资料</button><button className="text-button" onClick={() => setLibrary({ kind: 'sources', target: activeId })}>添加已有资料</button></div>
                      {sources.length > 0 ? <><div className="source-selection">
                        <select className="source-context-menu" aria-label="批量设置资料上下文" value="" disabled={isSending} onChange={e => setAllSourceContext(e.target.value as SourceContextLevel)}>
                          <option value="" disabled>上下文 ▾</option><option value="insights">全部设为仅洞见</option><option value="full">全部设为全文</option><option value="excluded">排除所有资料</option>
                        </select><span>{selected.length} 已选</span>
                      </div><div className="source-list">{sources.map(source => {
                        const job = workspace.jobs.find(j => j.kind === 'embed' && j.source_id === source.id && (j.status === 'running' || j.status === 'queued'))
                        const level = sourceContext[source.id] ?? 'excluded'
                        return <div className={`source-card ${level !== 'excluded' ? 'selected' : ''}`} key={source.id}>
                          <button className={`source-context-level ${level}`} aria-label={`资料上下文：${source.title}（${contextLabel[level]}）`} title={`当前：${contextLabel[level]}；点击切换为${contextLabel[nextContext(source, level)]}`} disabled={isSending} onClick={() => setSourceContext(old => ({ ...old, [source.id]: nextContext(source, old[source.id] ?? 'excluded') }))}>{contextLabel[level]}</button>
                          <button className="source-open" onClick={() => setModal({ type: 'source', sourceId: source.id })}><span className={`file-type ${source.kind}`}><SourceGlyph kind={source.kind} /></span><span className="source-copy"><strong title={source.title}>{source.title}</strong><small>{sourceKind[source.kind]}<span>·</span>{source.chunk_count} 个片段</small></span></button>
                          <div className="source-actions"><button className="icon-button mini" aria-label={`为 ${source.title} 建立语义索引`} title={job ? '索引处理中' : '建立语义索引'} disabled={Boolean(job)} onClick={() => void embedSource(source)}>{job ? <Loader2 size={13} className="spin" /> : <Layers size={13} />}</button><button className="icon-button mini" aria-label={`移除资料 ${source.title}`} title="从笔记本移除" onClick={() => setModal({ type: 'confirm', title: '从笔记本移出资料？', confirmLabel: '确认移出', description: `“${source.title}”将从当前笔记本移除，其他笔记本里的关联会保留。`, action: async () => { await request('DELETE', `/api/notebooks/${activeId}/sources/${source.id}`); await refreshWorkspace(); notify('资料已从此笔记本移除。') } })}><X size={13} /></button></div>
                        </div>
                      })}</div></> : <div className="pane-empty source-empty"><div className="empty-icon"><FolderOpen size={27} strokeWidth={1.4} /></div><h3>你的研究，从资料开始</h3><p>添加 PDF、文字或网页，<br />让每一次提问都有据可循。</p><div className="file-formats"><span>PDF</span><span>TXT / MD</span><span>网页</span></div></div>}
                      <div className="source-footer"><CheckCircle2 size={14} /><span>{sources.length ? '仅洞见不发送原文；工作室分析使用全文资料' : '资料保存在当前设备'}</span></div>
                    </section>

                    <section className="chat-pane pane" aria-label="对话">
                      <div className="pane-heading chat-heading"><h2><MessageSquare size={16} />对话</h2><div className="chat-session-controls"><label className="session-select"><span className="sr-only">选择对话</span><select aria-label="选择对话" value={sessionId || ''} disabled={isSending} onChange={e => void loadSession(e.target.value || null)}><option value="">新的对话</option>{workspace.sessions.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}</select><ChevronDown size={12} /></label>{(() => {
                        const activeSession = sessionId ? workspace.sessions.find(s => s.id === sessionId) : undefined
                        return activeSession ? <>
                          <button className="icon-button small" aria-label="重命名对话" title="重命名对话" disabled={isSending} onClick={() => setModal({ type: 'session-rename', session: activeSession })}><Pencil size={14} /></button>
                          <button className="icon-button small" aria-label="删除当前对话" title="删除当前对话" disabled={isSending} onClick={() => setModal({ type: 'confirm', title: '删除这段对话？', description: `“${activeSession.title}”中的消息记录将删除，已保存为笔记的摘录保留。`, action: async () => { await request('DELETE', `/api/sessions/${activeSession.id}`); await loadSession(null); await refreshWorkspace(); notify('对话已删除。') } })}><Trash2 size={14} /></button>
                        </> : null
                      })()}<button className="icon-button small" aria-label="新建对话" title="新建对话" disabled={isSending} onClick={() => void loadSession(null)}><Plus size={17} /></button></div></div>
                      <div className="chat-thread" aria-live="polite" ref={threadRef}>
                        {chatLoading ? <div className="chat-loading"><Spinner label="载入对话…" /></div> : !messages.length && !localPending ? <div className="chat-welcome">
                          <div className="research-symbol"><Sparkles size={28} strokeWidth={1.4} /></div><p className="eyebrow">与资料一起思考</p><h2>{hasEvidence ? '从一个问题开始探索' : '让研究更进一步'}</h2>
                          <p>{hasEvidence ? `已选 ${selected.length} 份资料和 ${selectedNotes.size} 条笔记。提出问题，追溯证据。` : '先添加资料或新建笔记，\n再设置希望模型参考的上下文。'}</p>
                          {sources.length > 0 && <div className="question-suggestions"><button onClick={() => setDraft('请根据所选资料，总结主要观点，并为每个观点标明引用。')}><BookOpen size={15} /><span>这些资料的主要观点是什么？</span><ChevronRight size={14} /></button><button onClick={() => setDraft('请比较所选资料的共同点、分歧和证据，标明引用。')}><Layers size={15} /><span>它们有哪些共识与分歧？</span><ChevronRight size={14} /></button><button onClick={() => setDraft('请从所选资料中列出值得继续研究的问题，并区分资料支持的事实与推测。')}><ListChecks size={15} /><span>还有哪些问题值得继续研究？</span><ChevronRight size={14} /></button></div>}
                        </div> : <div className="messages">{messages.map(message => <article key={message.id} data-message-id={message.id} className={`message ${message.role}`}>
                          <div className="message-avatar">{message.role === 'assistant' ? <Sparkles size={15} /> : '我'}</div>
                          <div className="message-body"><div className="message-author">{message.role === 'assistant' ? '研究助手' : '你'}</div>
                            <Markdown citations={message.citations} onCitation={citation => onCitation(citation, message)}>{message.content}</Markdown>
                            <AnswerOutcomeNotice message={message} />
                            <ContextCoverageNotice plan={turnPlans[message.id]} />
                            {message.citations.length > 0 && <div className="citation-list">{message.citations.map(c => <button key={c.label} className="citation-chip" onClick={() => onCitation(c, message)} title={citationTitle(c)}><span>{c.label}</span>{citationTitle(c)}{citationTag(c) && <small>{citationTag(c)}</small>}</button>)}</div>}
                            {message.role === 'assistant' && <div className="message-actions"><button onClick={() => answerToNote(message)}><BookMarked size={13} />保存为笔记</button><button aria-label="复制回答" onClick={() => void copyMessage(message)}>{copiedId === message.id ? <Check size={13} /> : <Copy size={13} />}{copiedId === message.id ? '已复制' : '复制'}</button></div>}
                          </div></article>)}
                          {localPending && <><article className="message user"><div className="message-avatar">我</div><div className="message-body"><div className="message-author">你</div><p className="pending-question">{localPending.question}</p></div></article><article className="message assistant pending"><div className="message-avatar"><Sparkles size={15} /></div><div className="message-body"><div className="message-author">研究助手 · 未保存</div><LivePreview turn={localPending} /></div></article></>}
                        </div>}
                        <div ref={threadEnd} />
                      </div>
                      <div className="composer-area">{chatError && <ErrorBox>{chatError}</ErrorBox>}
                        <EgressBlockedNotice error={chatError} />
                        <form className="composer" onSubmit={sendMessage}><textarea ref={composerRef} aria-label="向资料提问" placeholder={!hasEvidence ? '添加资料或笔记后，开始你的第一问…' : !hasSelection ? '先设置需要参考的资料或笔记…' : '向选定的资料或笔记提问…'} value={draft} onChange={e => setDraft(e.target.value)} rows={3} disabled={isSending} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendMessage() } }} />
                          <div className="composer-toolbar"><span className="context-count"><span className="status-dot" />{selected.length} 份资料 · {selectedNotes.size} 条笔记</span>
                            <label className="mode-select"><span className="sr-only">回答方式</span><select value={chatMode} onChange={e => setChatMode(e.target.value as 'retrieval' | 'context')} disabled={isSending}><option value="context">直接使用上下文</option><option value="retrieval">检索所选范围</option></select><ChevronDown size={11} /></label>
                            {localPending && <button className="button secondary chat-stop" type="button" disabled={!canStopTurn(localPending)} onClick={stopChat}>停止回答</button>}
                            <button className="send-button" type="submit" aria-label="发送问题" title={!providerId ? '先配置对话模型' : !hasSelection ? '先选择资料或笔记' : '发送问题'} disabled={isSending || !draft.trim() || !hasSelection || !providerId}>{isSending ? <Loader2 size={18} className="spin" /> : <ArrowUp size={19} />}</button>
                          </div>
                        </form>
                        <div className="composer-meta">{providers.length > 0 ? <label className="model-select"><Circle size={7} fill="currentColor" /><span className="sr-only">对话模型</span><select aria-label="对话模型" value={providerId} onChange={e => setProviderId(e.target.value)} disabled={isSending}>{providers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.chat_model}</option>)}</select><ChevronDown size={11} /></label> : <button className="connect-model" onClick={() => setModal({ type: 'provider' })}><Settings2 size={13} />连接一个模型，开始对话</button>}<span>回答请以原始资料为准</span></div>
                      </div>
                    </section>

                    <section className="studio-pane pane" aria-label="工作室">
                      <div className="pane-heading"><h2>工作室</h2><span className="studio-badge">把发现留下来</span></div>
                      <div className="studio-scroll"><div className="studio-section-title"><span>从资料生成笔记</span><button className="text-button small-text" onClick={() => setModal({ type: 'template' })}>管理模板</button></div>
                        <div className="transformation-list">{templates.map((template, i) => {
                          const model = templateProvider(template, providers)
                          return <button className={`transformation-card tone-${i % 3}`} key={template.id} disabled={Boolean(transforming) || !fullSourceIds.length} onClick={() => void runTransformation(template)} title={model ? `使用 ${model.name} · ${model.chat_model}，结果保存为笔记` : '无可用模型'}>
                            <span className="transformation-icon">{transforming === template.id ? <Loader2 size={20} className="spin" /> : i % 3 === 0 ? <BookOpen size={20} /> : i % 3 === 1 ? <Layers size={20} /> : <ListChecks size={20} />}</span>
                            <span><strong>{template.title}</strong><small>{transforming === template.id ? '正在分析所选资料…' : template.description || '使用此分析模板'}</small></span><ChevronRight size={14} />
                          </button>
                        })}{!templates.length && <p className="muted small-text">创建一个模板，复用你的分析方法。</p>}</div>
                        <div className="studio-section-title"><span>结构化作品</span><button className="text-button small-text" disabled={!fullSourceIds.length} onClick={() => setModal({ type: 'artifact' })}><Plus size={14} />生成</button></div>
                        {workspace.artifacts?.length ? <div className="notes-list">{workspace.artifacts.map(artifact => <button className="note-card" key={artifact.id} onClick={() => setModal({ type: 'artifact', artifactId: artifact.id })}><div className="note-card-label"><FileText size={14} /><span>{artifact.kind === 'study_guide' ? '学习指南' : artifact.kind === 'faq' ? '常见问题' : '研究报告'}</span><small>第 {artifact.revision_number} 版</small></div><strong>{artifact.title}</strong><p>{artifact.section_count} 节 · {artifact.evidence_count} 条证据</p></button>)}</div> : <p className="muted small-text">把资料生成可逐节修订、可回溯版本的报告。</p>}
                        <div className="studio-section-title"><span>幻灯片</span><button className="text-button small-text" disabled={!sources.length} onClick={() => setModal({ type: 'slides' })}>从表格生成</button></div>
                        <div className="studio-section-title"><span>学习卡片</span><button className="text-button small-text" disabled={!sources.length} onClick={() => setModal({ type: 'study' })}>新建一组</button></div>
                        {workspace.decks?.length ? <div className="notes-list">{workspace.decks.map(deck => <button className="note-card" key={deck.id} onClick={() => setModal({ type: 'study', deckId: deck.id })}><div className="note-card-label"><ListChecks size={14} /><span>学习卡片</span><small>第 {deck.position} 张</small></div><strong>{deck.title}</strong><p>{deck.card_count} 张</p></button>)}</div> : <p className="muted small-text">保存三张带答案和引文的卡，关闭后仍停在原来的位置。</p>}
                        <div className="studio-section-title notes-title"><span>笔记<span>{workspace.notes.length}</span></span><button className="text-button small-text" onClick={() => setModal({ type: 'note' })}><Plus size={14} />新建</button></div>
                        {workspace.notes.length ? <div className="notes-list">{workspace.notes.map(note => <div className="note-entry" key={note.id}><button className="note-card" onClick={() => setModal({ type: 'note', note })}><div className="note-card-label"><FileText size={14} /><span>{noteKind[note.kind]}</span><small>{formatDate(note.updated_at)}</small></div><strong>{note.title || '未命名笔记'}</strong><p>{note.content.replace(/[#*_>`\[\]]/g, '').slice(0, 150)}</p></button>{note.has_origin && <button className="text-button small-text" aria-label={`查看 ${note.title} 的原答与引用`} onClick={() => setModal({ type: 'note-origin', noteId: note.id })}>原答与引用</button>}<label className="check-label note-context-toggle"><input type="checkbox" aria-label={`将笔记 ${note.title} 加入对话`} checked={selectedNotes.has(note.id)} disabled={isSending} onChange={event => { const checked = event.target.checked; setSelectedNotes(current => { const next = new Set(current); checked ? next.add(note.id) : next.delete(note.id); return next }) }} />加入对话</label></div>)}</div> : <div className="notes-empty"><Pencil size={23} strokeWidth={1.4} /><h3>好想法，值得记下来</h3><p>写一条笔记，或将对话中的<br />发现保存到这里。</p><button className="text-button" onClick={() => setModal({ type: 'note' })}><Plus size={14} />写下第一条笔记</button></div>}
                        {workspace.jobs.length > 0 && <div className="jobs-section">
                          <div className="studio-section-title"><span>最近任务</span><button className="text-button small-text" onClick={() => setModal({ type: 'task-center' })}>任务中心</button>{pendingJobs && <Loader2 size={13} className="spin" />}</div>
                          {workspace.jobs.map(job => <div className={`job-item ${job.status}`} key={job.id}>
                            {isPendingJob(job) ? <Loader2 size={13} className="spin" /> : job.status === 'completed' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                            <div><strong>{jobName(job)}</strong><small>{jobStatus(job)}{job.progress.total > 0 && ` · ${job.progress.done}/${job.progress.total}`}</small>
                              <p>{sources.find(source => source.id === job.source_id)?.title}</p>{job.error && <p>{job.error}</p>}
                              {job.retryable && !workspace.jobs.some(item => item.retry_of === job.id) && <button className="text-button" title="重试会重新调用模型" onClick={() => void changeJob(job, 'retry')}>重试{jobName(job)}</button>}
                            </div>
                            {isPendingJob(job) && <button className="icon-button mini" aria-label={`取消${jobName(job)}`} onClick={() => void changeJob(job, 'cancel')}><X size={12} /></button>}
                          </div>)}
                        </div>}
                      </div><div className="studio-footer"><BookMarked size={13} /><span>已保存的笔记保留在此工作区</span></div>
                    </section>
                  </div>
                </>}
    </main>

    {toast && <div className={`toast ${toast.error ? 'toast-error' : ''}`} role={toast.error ? 'alert' : 'status'}>{toast.error ? <AlertCircle size={17} /> : <CheckCircle2 size={17} />}<span>{toast.message}</span><button className="icon-button mini" aria-label="关闭提示" onClick={() => setToast(null)}><X size={14} /></button></div>}
    {modal?.type === 'task-center' && <Modal title="任务中心" subtitle="查看步骤回执、远程状态与断点恢复。" onClose={closeModal} wide>
      <div className="modal-body"><TaskCenter onClose={closeModal} onChanged={() => void refreshWorkspace()} /></div>
    </Modal>}
    {modal?.type === 'artifact' && activeId && <Modal title="结构化作品" subtitle="逐节修订、版本回溯与证据复核。" onClose={closeModal} wide>
      <div className="modal-body"><ArtifactEditor key={modal.artifactId ?? 'new'} notebookId={activeId} providers={providers} initialArtifactId={modal.artifactId} onClose={closeModal} onChanged={() => void refreshWorkspace()} /></div>
    </Modal>}
    {modal?.type === 'slides' && activeId && <Modal title="幻灯片" subtitle="单位、数值和引文是分开的对象。" onClose={closeModal} wide>
      <div className="modal-body"><SlideEditor notebookId={activeId} sources={workspace?.sources ?? []} /></div>
    </Modal>}
    {modal?.type === 'study' && activeId && <Modal title="学习卡片" subtitle="进度和熟练度会留下来，卡片定义和资料版本仍可核对。" onClose={closeModal} wide>
      <div className="modal-body"><StudySession key={modal.deckId ?? 'new'} notebookId={activeId} sources={workspace?.sources ?? []} deckId={modal.deckId} onChanged={() => void refreshWorkspace()} /></div>
    </Modal>}
    {modal?.type === 'notebook' && <NotebookDialog notebook={modal.notebook} onClose={closeModal} onSaved={async notebook => { setNotebooks(await request<Notebook[]>('GET', '/api/notebooks')); setActiveId(notebook.id); setShowArchived(notebook.archived); if (activeRef.current === notebook.id) await refreshWorkspace(notebook.id); closeModal() }} onDelete={async notebook => {
      let summary = `“${notebook.name}”的笔记和对话将删除。资料原文和其他笔记本中的关联保留。此操作无法撤销。`
      try {
        const preview = await request<{ note_count: number; session_count: number; exclusive_source_count: number; shared_source_count: number }>('GET', `/api/notebooks/${notebook.id}/delete-preview`)
        summary = `将删除“${notebook.name}”中的 ${preview.note_count} 条笔记与 ${preview.session_count} 段对话。关联的 ${preview.exclusive_source_count} 份独占资料将保留在全局资料库，${preview.shared_source_count} 份共享资料在其他笔记本中的关联不受影响。此操作无法撤销。`
      } catch { /* fallback summary */ }
      setModal({ type: 'confirm', title: '删除这本笔记本？', description: summary, action: async () => { await request('DELETE', `/api/notebooks/${notebook.id}`); const list = await request<Notebook[]>('GET', '/api/notebooks'); setNotebooks(list); setActiveId(list.find(n => !n.archived)?.id || null); notify('笔记本已删除。') } })
    }} />}
    {modal?.type === 'import' && <Modal title="添加研究资料" subtitle="添加文件、网页或文字，选择要关联的笔记本和处理选项。" onClose={closeModal}>
      <ImportWizard notebooks={notebooks} notebookId={library ? libraryTarget : activeId ?? undefined} templates={templates} providers={providers}
        mode={embeddingMode} activity={importActivity} onClose={closeModal} onOpen={openImportedSource} />
    </Modal>}
    {modal?.type === 'import-history' && <Modal title="导入记录" subtitle="查看逐项进度、错误和重试。重启后不会自动重发模型请求。" onClose={closeModal}>
      <div className="modal-body"><ImportReceipts activity={importActivity} onOpen={openImportedSource} /></div>
    </Modal>}
    {modal?.type === 'workspace-backup' && <WorkspaceBackupDialog canBackup={!fatal} onClose={closeModal} />}
    {modal?.type === 'library-form' && <LibraryDialog key={`${modal.action}:${modal.source.id}`} action={modal.action} source={modal.source}
      notebooks={notebooks} target={libraryTarget} onClose={closeModal} onSaved={() => libraryChanged(modal.action === 'link' ? '已添加到所选笔记本。' : '资料元数据已保存。')} />}
    {modal?.type === 'source-snapshot' && <Modal title={modal.citation.source_title} subtitle="资料引用快照" onClose={() => returnFromEvidence(modal.returnTo)} wide restoreFocus={!modal.returnTo}>
      <div className="modal-body"><SourceSnapshot citation={modal.citation} /><p className="form-hint">当前笔记本中没有这份原文；这里显示回答生成时的证据。</p>{modal.returnTo && <ReturnToMessage onReturn={() => returnFromEvidence(modal.returnTo)} />}</div>
    </Modal>}
    {modal?.type === 'provider' && <ProviderDialog providers={providers} runtime={runtime} onClose={closeModal} onSaved={refreshProviders}
      importSettings={<ImportSettingsForm mode={embeddingMode} onSaved={setEmbeddingMode} />} />}
    {modal?.type === 'note-citation' && <NoteCitationDialog citation={modal.citation} note={workspace?.notes.find(note => note.id === modal.citation.note_id)} onOpen={note => setModal({ type: 'note', note })} onClose={closeModal} />}
    {modal?.type === 'note-origin' && <NoteOriginDialog noteId={modal.noteId} onClose={closeModal}
      onOpenCitation={(label, citation) => setModal({ type: 'saved-citation', noteId: modal.noteId, label, citation })} />}
    {modal?.type === 'saved-citation' && <SavedCitationDialog key={`${modal.noteId}:${modal.label}`} notebookId={activeId || ''} noteId={modal.noteId} label={modal.label} citation={modal.citation} onClose={closeModal}
      onOpenCurrent={resolved => {
        // Only a server-verified result reaches here. Its own kind decides where
        // it opens: the resolve response always names the note the citation was
        // saved in, so that field alone cannot say what the citation points at.
        const citation = modal.citation
        if (citation.kind === 'note') {
          const target = workspace?.notes.find(item => item.id === citation.note_id)
          if (target) setModal({ type: 'note', note: target })
          return
        }
        if (citation.kind === 'insight') {
          if (activeId && citation.source_id && citation.insight_id) {
            setModal({ type: 'source', sourceId: citation.source_id, insight: { id: citation.insight_id, notebookId: activeId } })
          }
          return
        }
        // T08-B. When the server proved where the cited words sit on the page,
        // the reader is handed that phrase and occurrence and asks the anchor
        // endpoint itself: an in-page box is never taken from the client's guess.
        const locator: CitationLocator | undefined = resolved.locator
        setModal({
          type: 'source', sourceId: resolved.source_id, chunkId: resolved.chunk_id,
          citation: citation as SourceCitation,
          anchorPhrase: locator?.exact ? locator.phrase ?? undefined : undefined,
          anchorOccurrence: locator?.exact ? locator.occurrence ?? undefined : undefined,
          anchorPage: locator?.exact ? locator.page ?? undefined : undefined,
        })
      }} />}
    {modal?.type === 'insight-citation' && activeId === modal.notebookId && <InsightCitationDialog key={`${modal.citation.source_id}:${modal.citation.insight_id}:${modal.citation.content_hash}`} citation={modal.citation} notebookId={modal.notebookId} onClose={closeModal}
      onOpen={(sourceId, id) => setModal({ type: 'source', sourceId, insight: { id, notebookId: modal.notebookId } })} />}
    {modal?.type === 'source' && (!modal.insight?.notebookId || modal.insight.notebookId === activeId) && <SourceDialog key={`${modal.sourceId}:${modal.insight?.id ?? ''}`} sourceId={modal.sourceId} citation={modal.citation} chunkId={modal.chunkId} initialInsightId={modal.insight?.id} anchorPhrase={modal.anchorPhrase} anchorOccurrence={modal.anchorOccurrence} anchorPage={modal.anchorPage} returnTo={modal.returnTo} onClose={() => returnFromEvidence(modal.returnTo)}
      notebookId={modal.libraryResult ? undefined : modal.insight?.notebookId ?? (activeId && workspace?.notebook.id === activeId && sources.some(source => source.id === modal.sourceId) ? activeId : undefined)}
      providers={providers} templates={templates} insightJob={workspace?.jobs.find(job => job.kind === 'insight' && job.source_id === modal.sourceId)}
      onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={addInsightNote} />}
    {modal?.type === 'web-refresh' && <WebRefreshDialog key={modal.source.id} source={modal.source} onClose={closeModal} onPublished={webPublished} />}
    {modal?.type === 'note' && activeId && renderNote(activeId, modal)}
    {modal?.type === 'search-note' && <LibraryNote key={modal.target.id} target={modal.target} renderEditor={note => renderNote(note.notebook_id, { note })}
      renderLoading={error => <Modal title="正在打开笔记" subtitle="从所属笔记本读取原条目。" onClose={closeModal}>
        <div className="modal-body">{error ? <ErrorBox>{error}</ErrorBox> : <Spinner label="正在读取笔记…" />}</div>
      </Modal>} />}
    {modal?.type === 'search' && activeId && <Modal title="搜索当前笔记本" subtitle="默认搜索已选资料和本笔记本的笔记，不含洞见；搜索结果不会自动加入对话。" onClose={closeModal} wide>
      <NotebookSearch key={activeId} notebookId={activeId} selectedIds={selected.map(s => s.id)} onOpen={openSearchHit} />
    </Modal>}
    {modal?.type === 'template' && <TemplateDialog templates={templates} providers={providers} onClose={closeModal}
      onSaved={item => setTemplates(items => items.some(t => t.id === item.id) ? items.map(t => t.id === item.id ? item : t) : [...items, item])}
      onDeleted={id => setTemplates(items => items.filter(t => t.id !== id))} />}
    {modal?.type === 'session-rename' && <SessionRenameDialog session={modal.session} onClose={closeModal} onSaved={async () => { await refreshWorkspace(); closeModal(); notify('对话标题已更新。') }} />}
    {modal?.type === 'podcast' && activeId && <Modal title="播客提纲" subtitle="先生成可核对的讨论提纲，再合成或播放节目音频。" onClose={closeModal} wide>
      <PodcastStudio notebookId={activeId} notebookName={notebooks.find(book => book.id === activeId)?.name || '当前笔记本'} />
    </Modal>}
    {modal?.type === 'confirm' && <ConfirmDialog title={modal.title} description={modal.description} confirmLabel={modal.confirmLabel} danger={modal.danger} action={modal.action} onClose={closeModal} />}
  </div>
}

function NotebookDialog({ notebook, onClose, onSaved, onDelete }: { notebook?: Notebook; onClose: () => void; onSaved: (n: Notebook) => Promise<void>; onDelete: (n: Notebook) => void | Promise<void> }) {
  const [name, setName] = useState(notebook?.name || '')
  const [description, setDescription] = useState(notebook?.description || '')
  const [archived, setArchived] = useState(notebook?.archived || false)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!name.trim()) return; setBusy(true); setError('')
    try { const saved = await request<Notebook>(notebook ? 'PATCH' : 'POST', notebook ? `/api/notebooks/${notebook.id}` : '/api/notebooks', { name: name.trim(), description: description.trim(), ...(notebook ? { archived } : {}) }); await onSaved(saved) }
    catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <Modal title={notebook ? '笔记本设置' : '新的研究，从这里开始'} subtitle={notebook ? '给你的研究空间一个清晰的主题。' : '一个主题，一组资料，一本持续生长的笔记。'} onClose={onClose} locked={busy}><form className="modal-body form" onSubmit={submit}><label>笔记本名称<input autoFocus required maxLength={160} placeholder="例如：抗体设计文献研究" value={name} onChange={e => setName(e.target.value)} /></label><label>研究说明<span className="optional">选填</span><textarea rows={3} placeholder="你想探索什么？记录这次研究的目标。" value={description} onChange={e => setDescription(e.target.value)} /></label>{notebook && <label className="check-label"><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} />归档此笔记本</label>}{error && <ErrorBox>{error}</ErrorBox>}<div className="modal-actions">{notebook && <button type="button" className="text-button danger" disabled={busy} onClick={() => onDelete(notebook)}><Trash2 size={15} />删除笔记本</button>}<span className="flex-spacer" /><button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button><button className="button primary" disabled={busy || !name.trim()}>{busy ? <Spinner label="保存中" /> : notebook ? '保存设置' : '创建笔记本'}</button></div></form></Modal>
}

function LibraryDialog({ action, source, notebooks, target, onClose, onSaved }: {
  action: 'edit' | 'link'; source: Source; notebooks: Notebook[]; target?: string; onClose: () => void; onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const edit = action === 'edit'
  async function save(body: object) {
    setBusy(true); setError('')
    try {
      await request(edit ? 'PATCH' : 'POST', `/api/sources/${source.id}${edit ? '' : '/notebooks'}`, body)
      onSaved(); onClose()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  return <Modal title={edit ? '编辑元数据' : '添加到笔记本'} subtitle={edit ? '标题与主题的修改会反映到所有关联笔记本。' : source.title} onClose={onClose} locked={busy}>
    <SourceLibraryForm action={action} source={source} notebooks={notebooks} target={target} busy={busy} error={error} onCancel={onClose} onSubmit={save} />
  </Modal>
}

function WebRefreshDialog({ source, onClose, onPublished }: { source: Source; onClose: () => void; onPublished: () => void }) {
  const endpoint = `/api/sources/${source.id}/reprocess`
  const [job, setJob] = useState<Job | null>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [readAgain, setReadAgain] = useState(0)
  const pending = job && isPendingJob(job) ? job.id : undefined
  const published = job?.status === 'completed' && job.result?.changed ? job.id : undefined

  useEffect(() => {
    let stopped = false
    request<Job | null>('GET', endpoint).then(next => { if (!stopped) setJob(next) })
      .catch(cause => { if (!stopped) setError(errorMessage(cause)) })
    return () => { stopped = true }
  }, [endpoint, readAgain])

  useEffect(() => {
    if (!pending) return
    let stopped = false
    async function poll() {
      try {
        const next = await request<Job>('GET', `/api/jobs/${pending}`)
        if (stopped) return
        setJob(current => current && current.id === pending ? advanceJob(current, next) : current)
        if (!isPendingJob(next)) return
      } catch { /* Keep the receipt visible while the connection is unavailable. */ }
      if (!stopped) timer = setTimeout(poll, 850)
    }
    let timer = setTimeout(poll, 0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [pending])

  useEffect(() => { if (published) onPublished() }, [published, onPublished])

  async function act(path: string) {
    if (busy) return
    setBusy(true); setError('')
    try { setJob(await request<Job>('POST', path, {})) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  return <Modal title="重新获取网页正文？" subtitle={source.title} onClose={onClose} locked={busy}>
    <div className="modal-body form">
      <p>只访问已保存的链接，不会调用模型。若正文改变，将替换所有关联笔记本中的原文并移除旧索引和洞见；已保存的笔记与引用快照保持不变。</p>
      {job === undefined && !error && <Spinner label="正在读取上一次任务…" />}
      {job && <p role="status">{job.status === 'completed' ? job.result?.changed ? '网页正文已更新。' : '网页正文没有变化。' : jobStatus(job)}</p>}
      {job?.error && <ErrorBox>{job.error}</ErrorBox>}
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="modal-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>关闭</button>
        <span className="flex-spacer" />
        {job === undefined && error && <button className="button primary" onClick={() => { setError(''); setReadAgain(value => value + 1) }}>重新读取</button>}
        {pending && <button className="button secondary" disabled={busy} onClick={() => void act(`/api/jobs/${pending}/cancel`)}>取消网页刷新</button>}
        {job?.retryable && <button className="button primary" disabled={busy} onClick={() => void act(`/api/jobs/${job.id}/retry`)}>重试网页刷新</button>}
        {job !== undefined && !pending && <button className={`button ${job?.retryable ? 'secondary' : 'primary'}`} disabled={busy} onClick={() => void act(endpoint)}>{job ? '提交新的刷新' : '确认重新处理'}</button>}
      </div>
    </div>
  </Modal>
}

type ProviderForm = { id?: string; name: string; kind: Provider['kind']; base_url: string; chat_model: string; embedding_model: string; is_default: boolean; api_key: string; source_chat_context_tokens: number | null }
const emptyProvider = (): ProviderForm => ({ name: 'OpenAI 兼容服务', kind: 'openai', base_url: 'https://api.openai.com/v1', chat_model: '', embedding_model: '', is_default: true, api_key: '', source_chat_context_tokens: null })
function normalizedProviderUrl(value: string) {
  try { return new URL(value.trim()).href.replace(/\/+$/, '') } catch { return value.trim() }
}
function WorkspaceBackupDialog({ canBackup, onClose }: { canBackup: boolean; onClose: () => void }) {
  const [busy, setBusy] = useState<'backup' | 'restore' | null>(null)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  async function run(action: 'backup' | 'restore') {
    setBusy(action)
    setError('')
    setSaved(false)
    try {
      const bridge = nativeBridge()
      if (action === 'backup') setSaved(await bridge.backupWorkspace())
      else await bridge.restoreWorkspace()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(null) }
  }

  return <Modal title="工作区备份" subtitle="备份所有笔记本、资料原件和播客音频。" onClose={onClose} locked={Boolean(busy)}>
    <div className="modal-body form">
      <p className="form-hint">正在进行的导入、问答或后台任务完成后，即可备份工作区。</p>
      <p className="form-hint">恢复会替换当前工作区，并另存恢复前的工作区。换设备后可能需要重新输入模型密钥。</p>
      {error && <ErrorBox>{error}</ErrorBox>}
      {saved && <p role="status" className="success-message">工作区备份已保存。</p>}
      {busy && <div role="status"><Spinner label={busy === 'backup' ? '正在备份工作区…' : '正在恢复工作区…'} /></div>}
      <div className="modal-actions">
        <button className="button secondary" disabled={Boolean(busy)} onClick={() => void run('restore')}>恢复工作区</button>
        <button className="button primary" disabled={!canBackup || Boolean(busy)} onClick={() => void run('backup')}>备份整个工作区</button>
      </div>
    </div>
  </Modal>
}

function ProviderDialog({ providers, runtime, onClose, onSaved, importSettings }: { providers: Provider[]; runtime: Runtime | null; onClose: () => void; onSaved: () => Promise<void>; importSettings: ReactNode }) {
  const [form, setForm] = useState<ProviderForm>(() => providers[0] ? { ...providers[0], api_key: '' } : emptyProvider())
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState(''), [deleteConfirm, setDeleteConfirm] = useState(false)
  const existing = providers.find(p => p.id === form.id)
  const endpointChanged = existing && (existing.kind !== form.kind || normalizedProviderUrl(existing.base_url) !== normalizedProviderUrl(form.base_url))
  const keepsKey = existing?.has_key && !endpointChanged
  const field = <K extends keyof ProviderForm>(key: K, value: ProviderForm[K]) => setForm(old => ({ ...old, [key]: value }))
  const [catalog, setCatalog] = useState<{ chat_models: string[]; embedding_models: string[] }>({ chat_models: [], embedding_models: [] })
  function chooseKind(kind: Provider['kind']) {
    const preset = {
      openai: { name: 'OpenAI 兼容服务', base_url: 'https://api.openai.com/v1' },
      anthropic: { name: 'Anthropic', base_url: 'https://api.anthropic.com' },
      ollama: { name: '本地 Ollama', base_url: 'http://127.0.0.1:11434' },
      gemini: { name: 'Google Gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta' },
    }[kind]
    setCatalog({ chat_models: [], embedding_models: [] })
    setForm(old => ({ ...old, kind, ...preset, chat_model: '', embedding_model: '', api_key: '', source_chat_context_tokens: null }))
  }
  async function probe(action: 'test' | 'models') {
    setBusy(true); setError(''); setSuccess('')
    try {
      const body = { kind: form.kind, base_url: form.base_url.trim(), chat_model: form.chat_model.trim(), ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : keepsKey ? { id: form.id } : {}) }
      if (action === 'test') {
        const result = await request<{ message: string }>('POST', '/api/providers/test', body)
        setSuccess(result.message)
      } else {
        const found = await request<{ chat_models: string[]; embedding_models: string[] }>('POST', '/api/providers/models', body)
        setCatalog(found)
        setForm(old => ({ ...old, chat_model: old.chat_model || found.chat_models[0] || '', embedding_model: old.embedding_model || found.embedding_models[0] || '' }))
        setSuccess(`已发现 ${found.chat_models.length} 个对话模型和 ${found.embedding_models.length} 个向量模型。`)
      }
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(''); setSuccess('')
    try {
      const { api_key, ...config } = form
      const saved = await request<Provider>('POST', '/api/providers', { ...config, name: config.name.trim(), base_url: config.base_url.trim(), chat_model: config.chat_model.trim(), embedding_model: config.embedding_model.trim(), ...(api_key.trim() ? { api_key: api_key.trim() } : {}) })
      setForm({ ...saved, api_key: '' }); await onSaved(); setSuccess('配置已保存。发送问题或建立索引时，将使用此模型连接。')
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  async function remove() {
    if (!form.id) return
    if (!deleteConfirm) { setDeleteConfirm(true); return }
    setBusy(true); setError('')
    try { await request('DELETE', `/api/providers/${form.id}`); await onSaved(); setForm(emptyProvider()); setDeleteConfirm(false); setSuccess('模型配置已删除。') }
    catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <Modal title="模型与设置" subtitle="选择适合这次研究的模型，或连接你自己的本地服务。" onClose={onClose} wide locked={busy}><div className="provider-layout"><aside className="provider-list"><div className="section-eyebrow">已配置的连接</div>{providers.map(provider => <button key={provider.id} className={provider.id === form.id ? 'active' : ''} onClick={() => { setForm({ ...provider, api_key: '' }); setError(''); setSuccess(''); setDeleteConfirm(false) }} disabled={busy}><span className="provider-avatar">{provider.kind === 'ollama' ? 'O' : provider.kind === 'anthropic' ? 'A' : provider.kind === 'gemini' ? 'G' : 'AI'}</span><span><strong>{provider.name}</strong><small>{provider.is_default ? '默认连接' : provider.kind}</small></span></button>)}<button className="new-provider" onClick={() => { setForm({ ...emptyProvider(), is_default: !providers.length }); setError(''); setSuccess(''); setDeleteConfirm(false) }} disabled={busy}><Plus size={16} />添加连接</button></aside><form className="provider-form form" onSubmit={submit}><EgressPolicyPanel /><div className="form-two-columns"><label>连接名称<input required value={form.name} onChange={e => field('name', e.target.value)} placeholder="我的模型服务" /></label><label>服务类型<select value={form.kind} onChange={e => chooseKind(e.target.value as Provider['kind'])}><option value="openai">OpenAI 兼容</option><option value="gemini">Google Gemini</option><option value="anthropic">Anthropic</option><option value="ollama">Ollama</option></select></label></div><label>服务地址<input required type="url" value={form.base_url} onChange={e => field('base_url', e.target.value)} spellCheck={false} /></label><label>API 密钥<span className="optional">{keepsKey ? '已配置，留空保留' : endpointChanged && existing?.has_key ? '请为新服务填写密钥' : form.kind === 'ollama' ? '本地服务可留空' : ''}</span><input type="password" autoComplete="new-password" value={form.api_key} onChange={e => field('api_key', e.target.value)} placeholder={keepsKey ? '留空以保留现有密钥' : '输入服务提供商的 API 密钥'} /></label><div className="key-storage-note"><KeyRound size={14} /><span>{runtime?.key_storage === 'encrypted' ? '密钥由系统加密后保存在当前设备。' : '当前环境未启用系统加密，密钥只保留到应用退出。'}</span></div><div className="form-two-columns"><label>对话模型<input required list="chat-model-options" value={form.chat_model} onChange={e => field('chat_model', e.target.value)} placeholder="填写或从发现列表选择" spellCheck={false} /></label><label>向量模型<span className="optional">选填</span><input list="embed-model-options" value={form.embedding_model} onChange={e => field('embedding_model', e.target.value)} placeholder={form.kind === 'anthropic' ? '该服务不提供向量模型' : '用于语义检索的模型'} spellCheck={false} /></label></div><datalist id="chat-model-options">{catalog.chat_models.map(model => <option key={model} value={model} />)}</datalist><datalist id="embed-model-options">{catalog.embedding_models.map(model => <option key={model} value={model} />)}</datalist><p className="form-hint">向量模型用于语义索引。未配置时仍可使用文本检索；更换向量模型后需要重新建立索引。</p>
    <label>模型上下文窗口（token）<span className="optional">选填</span><input type="number" min={2048} max={1048576} step={1} value={form.source_chat_context_tokens ?? ''} placeholder={form.kind === 'ollama' ? '4096（默认）' : '8192（默认）'} onChange={e => field('source_chat_context_tokens', e.target.value === '' ? null : e.target.valueAsNumber)} /></label>
    <p className="form-hint">按模型实际窗口填写；同时控制笔记本对话与单资料对话的上下文预算。</p><label className="check-label"><input type="checkbox" checked={form.is_default} onChange={e => field('is_default', e.target.checked)} />作为默认模型连接</label><p className="form-hint privacy-hint">选择云端模型时，回答所需的资料片段会发送到对应的模型服务。</p>{error && <ErrorBox>{error}</ErrorBox>}{success && <p className="success-message"><CheckCircle2 size={15} />{success}</p>}<div className="modal-actions">{form.id && <button type="button" className="text-button danger" disabled={busy} onClick={() => void remove()}><Trash2 size={14} />{deleteConfirm ? '再次点击确认删除' : '删除连接'}</button>}<span className="flex-spacer" /><button type="button" className="button secondary" disabled={busy || !form.base_url.trim()} onClick={() => void probe('test')}>测试连接</button><button type="button" className="button secondary" disabled={busy || !form.base_url.trim()} onClick={() => void probe('models')}>发现模型</button><button className="button primary" disabled={busy}>{busy ? <Spinner label="保存中" /> : <><Save size={15} />保存配置</>}</button></div></form></div><CredentialDecrypt />{importSettings}</Modal>
}

function CredentialDecrypt() {
  const [passphrase, setPassphrase] = useState('')
  const [token, setToken] = useState('')
  const [plain, setPlain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true); setError(''); setPlain('')
    try {
      const result = await request<{ values: string[] }>('POST', '/api/credentials/decrypt', { passphrase, values: [token.trim()] })
      setPlain(result.values[0] || '')
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  return <form className="form import-settings" onSubmit={submit}>
    <p className="section-eyebrow">解密原版凭据</p>
    <label>口令<input type="password" autoComplete="new-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>
    <label>加密内容<textarea rows={3} value={token} onChange={event => setToken(event.target.value)} placeholder="pbkdf2v1:… 或旧版 Fernet 文本" /></label>
    <button className="button secondary" disabled={busy || !passphrase || !token.trim()}>{busy ? '正在解密…' : '解密'}</button>
    {error && <p role="alert">{error}</p>}
    {plain && <p role="status">已解密。请立即复制到模型密钥栏，应用不会保存这次结果。</p>}
    {plain && <textarea readOnly rows={2} value={plain} aria-label="解密结果" />}
  </form>
}

function SourceSnapshot({ citation }: { citation: SourceCitation }) {
  return <div className="citation-context"><div><Link2 size={15} /><strong>回答中的引用 [{citation.label}]</strong>{citation.page !== null && <span>第 {citation.page} 页</span>}</div><blockquote>{citation.content}</blockquote></div>
}

// T08. An answer with no citation must not read like any other answer. The
// system's own refusal is marked inside the saved text, so an already saved
// answer can be classified again after a restart; a reply the model left
// uncited is reported as the model's omission, never as the system's finding.
function AnswerOutcomeNotice({ message }: { message: Message }) {
  if (message.role !== 'assistant' || message.citations.length > 0) return null
  const insufficient = message.content.includes(INSUFFICIENT_MARKER)
  return <p className="answer-outcome" role="status" data-testid="answer-outcome"
    data-kind={insufficient ? 'insufficient_evidence' : 'model_omitted_citations'}>
    <AlertCircle size={14} />{insufficient
      ? '系统判定依据不足：本次检索没有找到与问题匹配的证据，这段回答没有可核查的依据。'
      : '本次回答没有给出引用，无法据此核对原文。'}
  </p>
}

// T06. What the turn actually read. The core measures the request in UTF-8 bytes
// with one byte counted as one token, so every number here is an estimate and
// says so; the section list is what makes a whole-document answer auditable. The
// plan is computed per turn and is not stored with the answer, so reopening a
// session shows nothing here — see docs/validation.md.
const COVERAGE_MODE: Record<ContextPlan['coverage']['mode'], string> = {
  complete: '整篇已送出',
  full_text: '全文上下文模式',
  ranked_with_tail: '按相关度选取，另补了来源结尾',
  ranked: '仅按相关度选取，未覆盖全部章节',
  unmapped: '没有可报告的章节结构',
}

function ContextCoverageNotice({ plan }: { plan?: ContextPlan }) {
  if (!plan) return null
  const { coverage, estimate } = plan
  const named = (row: ContextPlan['coverage']['sections'][number]) => row.page !== null
    ? `第 ${row.page} 页`
    : row.kind === 'note' || row.kind === 'insight' ? row.source_title : `第 ${row.first_ordinal + 1}–${row.last_ordinal + 1} 段`
  return <div className="context-coverage" role="status" data-testid="context-coverage"
    data-mode={coverage.mode} data-sections-covered={coverage.sections_covered}
    data-sections-total={coverage.sections_total} data-tail-covered={String(coverage.tail_covered)}
    data-swaps={coverage.coverage_swaps}>
    <BookOpen size={13} />
    <div>
      <p className="context-coverage-head">{COVERAGE_MODE[coverage.mode] ?? coverage.mode}<span>{coverage.sections_covered}/{coverage.sections_total} 节</span>{coverage.tails_total > 0 && coverage.tail_covered && <span>含来源结尾</span>}</p>
      <p className="context-coverage-sections">{coverage.sections.length
        ? `这次读过：${coverage.sections.map(named).join('、')}${coverage.sections_truncated ? '（列表已截断，上面的计数仍然完整）' : ''}`
        : '这次没有送出可报告的章节。'}</p>
      {coverage.coverage_swaps > 0 && <p className="form-hint">为读到来源结尾，换出了 {coverage.coverage_swaps} 条靠前的证据。</p>}
      <p className="form-hint">按字节估算：输入预算 {estimate.input_budget_tokens}，本轮约 {estimate.request_estimate_tokens}，余量约 {estimate.margin_estimate_tokens}。1 字节按 1 token 计，不是供应商 tokenizer 的精确 token 数。</p>
    </div>
  </div>
}

// T20-A. Evidence opened from a conversation can be closed back into it.
function ReturnToMessage({ onReturn }: { onReturn: () => void }) {
  return <div className="evidence-return">
    <button type="button" className="button secondary" onClick={onReturn}>返回原消息</button>
    <span className="form-hint">回到这条回答原来的阅读位置，未发送的草稿也会保留。</span>
  </div>
}

function SourceDialog({ sourceId, citation, chunkId, initialInsightId, anchorPhrase, anchorOccurrence, anchorPage, returnTo, onClose, notebookId, providers, templates, insightJob, onWorkspaceChange, onInsightJobChanged, onInsightNoteSaved }: {
  sourceId: string; citation?: SourceCitation; chunkId?: string; initialInsightId?: string
  anchorPhrase?: string; anchorOccurrence?: number; anchorPage?: number; onClose: () => void; notebookId?: string;
  returnTo?: EvidenceReturn; providers: Provider[]; templates: Transformation[]; insightJob?: Job; onWorkspaceChange: (notebookId: string) => Promise<void>; onInsightJobChanged: (job: Job) => void; onInsightNoteSaved: (note: Note) => void
}) {
  const [detail, setDetail] = useState<SourceDetail | null>(null), [error, setError] = useState(''), [view, setView] = useState<'chunks' | 'full' | 'pdf' | 'insights' | 'chat' | 'table'>(initialInsightId ? 'insights' : anchorPhrase ? 'pdf' : 'chunks')
  const [cells, setCells] = useState<SheetCell[]>([])
  const [chatOpened, setChatOpened] = useState(false)
  const [focusedInsight, setFocusedInsight] = useState(initialInsightId)
  // Per-sentence time jumping exists only for a caption track that really has
  // timings. A description must never offer it.
  const [activeCue, setActiveCue] = useState<number | null>(null)
  const cues = detail?.source.media_cues ?? []
  const jumpToCue = (index: number) => {
    setActiveCue(index)
    const cue = cues[index]
    if (!cue) return
    const container = document.querySelector('.source-full-text')
    if (!container) return
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (node.textContent?.includes(cue.text)) {
        ;(node.parentElement ?? container).scrollIntoView({ block: 'center' })
        return
      }
    }
  }
  const focusId = chunkId || citation?.chunk_id

  // The page the reader opens is the page the citation was resolved against,
  // then the citation's own page, then whatever the focused chunk carries.
  const initialPdfPage = anchorPage ?? citation?.page ?? detail?.chunks.find(c => c.id === focusId)?.page ?? 1
  // The anchor box comes from the server, never from the client's own guess, and
  // it is normalized so the highlight lands in the same place at any zoom.
  const [anchor, setAnchor] = useState<PageAnchor | null>(null)
  const [phrase, setPhrase] = useState(anchorPhrase ?? '')
  const [phraseInput, setPhraseInput] = useState(anchorPhrase ?? '')
  const [anchorError, setAnchorError] = useState('')
  const [occurrence, setOccurrence] = useState(anchorOccurrence ?? 0)
  useEffect(() => { setPhrase(anchorPhrase ?? ''); setPhraseInput(anchorPhrase ?? ''); setOccurrence(anchorOccurrence ?? 0) }, [anchorPhrase, anchorOccurrence])
  useEffect(() => {
    let current = true
    setAnchor(null)
    setAnchorError('')
    if (!phrase.trim() || view !== 'pdf') return
    const page = initialPdfPage
    request<PageAnchor>('GET', `/api/sources/${sourceId}/anchors?page=${page}&phrase=${encodeURIComponent(phrase)}&occurrence=${occurrence}`)
      .then(result => { if (current) setAnchor(result) })
      .catch(cause => { if (current) setAnchorError(errorMessage(cause)) })
    // A response that arrives after the reader moved on must not be drawn.
    return () => { current = false }
  }, [sourceId, phrase, occurrence, view, initialPdfPage])
  useEffect(() => { let cancel = false; request<SourceDetail>('GET', `/api/sources/${sourceId}`).then(data => { if (!cancel) setDetail(data) }).catch(e => { if (!cancel) setError(errorMessage(e)) }); request<{ cells: SheetCell[] }>('GET', `/api/sources/${sourceId}/cells`).then(data => { if (!cancel) setCells(data.cells) }).catch(() => { if (!cancel) setCells([]) }); return () => { cancel = true } }, [sourceId])
  useEffect(() => { if (detail && focusId && view === 'chunks') document.getElementById(`reader-${focusId}`)?.scrollIntoView({ block: 'center' }) }, [detail, focusId, view])
  return <Modal title={detail?.source.title || '查看资料'} subtitle={detail ? `${sourceKind[detail.source.kind]} · ${detail.chunks.length} 个片段 · ${view === 'pdf' ? 'PDF 原版页面' : '提取文本'}` : '正在读取资料…'} onClose={onClose} wide restoreFocus={!returnTo}><div className="source-reader">{error && <ErrorBox>{error}</ErrorBox>}{!detail && !error && <div className="reader-loading"><Spinner label="读取原文…" /></div>}{detail && <>
    {citation && <><SourceSnapshot citation={citation} />{returnTo && <ReturnToMessage onReturn={onClose} />}{!detail.chunks.some(c => c.id === citation.chunk_id && c.content_hash === citation.content_hash) && <p className="citation-warning">当前资料版本与引用快照不一致。以上保留的是回答生成时的证据。</p>}</>}
    {cues.length > 0 && <div className="media-cues" data-testid="media-cues">
      {cues.map((cue, index) => {
        const total = Math.floor(cue.start_ms / 1000)
        return <button key={`${cue.start_ms}-${index}`} data-testid="media-cue" className={activeCue === index ? 'active' : ''}
          onClick={() => jumpToCue(index)}>{`${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`}</button>
      })}
    </div>}
    {detail.source.media_kind === 'description' && <p className="form-hint" data-testid="media-no-jump">这条视频没有字幕轨，正文来自视频简介，因此不能逐句跳转。</p>}
    {view === 'pdf' && <form className="anchor-locator" onSubmit={event => { event.preventDefault(); setPhrase(phraseInput) }}>
      <label className="sr-only" htmlFor="anchor-phrase">页内定位短语</label>
      <input id="anchor-phrase" aria-label="页内定位短语" placeholder="输入短语以在页内定位" value={phraseInput} onChange={event => setPhraseInput(event.target.value)} />
      <label className="sr-only" htmlFor="anchor-occurrence">第几次出现</label>
      <input id="anchor-occurrence" aria-label="第几次出现" type="number" min={0} max={9999} value={occurrence} onChange={event => setOccurrence(Math.max(0, Number(event.target.value) || 0))} />
      <button className="button secondary" type="submit">定位</button>
      {anchorError && <span className="form-hint" data-testid="anchor-error">{anchorError}</span>}
    </form>}
    <div className="reader-toolbar"><span>{view === 'insights' ? '资料洞见' : view === 'chat' ? '单资料对话' : view === 'pdf' ? 'PDF 原版阅读' : '原文内容'}</span><div className="segmented">
      {detail.source.media_kind && <span className={`media-badge ${detail.source.media_kind}`} data-testid="media-kind">{detail.source.media_kind === 'caption' ? '视频字幕' : '视频简介'}</span>}
      {detail.source.kind === 'pdf' && <button aria-pressed={view === 'pdf'} className={view === 'pdf' ? 'active' : ''} onClick={() => setView('pdf')}>PDF 页面</button>}
      {cells.length > 0 && <button aria-pressed={view === 'table'} className={view === 'table' ? 'active' : ''} onClick={() => setView('table')}>表格</button>}
      <button aria-pressed={view === 'chunks'} className={view === 'chunks' ? 'active' : ''} onClick={() => setView('chunks')}>分段</button>
      <button aria-pressed={view === 'full'} className={view === 'full' ? 'active' : ''} onClick={() => setView('full')}>全文</button>
      <button aria-pressed={view === 'insights'} className={view === 'insights' ? 'active' : ''} onClick={() => setView('insights')}>洞见</button>
      {notebookId && <button aria-pressed={view === 'chat'} className={view === 'chat' ? 'active' : ''} onClick={() => { setChatOpened(true); setView('chat') }}>资料对话</button>}
    </div></div>
    {chatOpened && notebookId && <div className="reader-content" hidden={view !== 'chat'}><SourceChat key={`${notebookId}:${sourceId}`} notebookId={notebookId} sourceId={sourceId} providers={providers}
      renderAnswer={(turn, open) => <Markdown citations={turn.citations} onCitation={open}>{turn.answer}</Markdown>}
      hasLiveExcerpt={text => detail.content.startsWith(text)}
      openOriginal={item => { if (item.kind === 'insight' && item.insight_id) { setFocusedInsight(item.insight_id); setView('insights') } else { setView(detail.source.kind === 'pdf' ? 'pdf' : 'full') } }} /></div>}
    {view === 'chat' && notebookId ? null : view === 'pdf' && detail.source.kind === 'pdf' ? <div className="reader-content"><PdfViewer sourceId={sourceId} initialPage={initialPdfPage} anchor={anchor} /></div>
      : view === 'insights' && notebookId ? <SourceInsights key={`${notebookId}:${focusedInsight ?? ''}`} notebookId={notebookId} sourceId={sourceId} initialInsightId={focusedInsight} providers={providers} templates={templates} workspaceJob={insightJob} refreshWorkspace={onWorkspaceChange} onJobChanged={onInsightJobChanged} onNoteSaved={onInsightNoteSaved} renderMarkdown={text => <Markdown>{text}</Markdown>} />
      : view === 'insights' ? <LibraryInsights sourceId={sourceId} insightId={focusedInsight} renderMarkdown={text => <Markdown>{text}</Markdown>} />
      : view === 'table' ? <div className="reader-content"><TableSheet cells={cells} /></div>
      : <div className="reader-content">{view === 'full' ? <div className="source-full-text">{detail.content}</div> : detail.chunks.map(chunk => <section className={`reader-chunk ${chunk.id === focusId ? 'highlighted' : ''}`} id={`reader-${chunk.id}`} key={chunk.id}><div className="chunk-label"><span>{chunk.page !== null ? `第 ${chunk.page} 页` : '文本资料'}</span><small>片段 {chunk.ordinal + 1}</small></div><p>{chunk.content}</p></section>)}</div>}
  </>}{!detail && citation && <SourceSnapshot citation={citation} />}{!detail && returnTo && <ReturnToMessage onReturn={onClose} />}</div></Modal>
}

function NoteDialog({ notebookId, note, initial, initialTitle, kind, originMessageId, onClose, onSaved, onDelete }: { notebookId: string; note?: Note; initial?: string; initialTitle?: string; kind?: Note['kind']; originMessageId?: string; onClose: () => void; onSaved: () => Promise<void>; onDelete: (n: Note) => void }) {
  const [title, setTitle] = useState(note?.title || initialTitle || ''), [content, setContent] = useState(note?.content || initial || ''), [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  // One request ID per user save, so a double click or a retry replays instead of
  // creating a second note. An explicit "save again" opens a fresh dialog.
  const [requestId] = useState(() => crypto.randomUUID())
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!content.trim() || !title.trim()) return; setBusy(true); setError('')
    try {
      if (originMessageId && !note) {
        await request<Note>('POST', `/api/notebooks/${notebookId}/messages/${originMessageId}/save-as-note`, { title: title.trim(), content, request_id: requestId })
      } else {
        await request<Note>(note ? 'PATCH' : 'POST', note ? `/api/notes/${note.id}` : '/api/notes', { title: title.trim(), content, ...(note ? {} : { notebook_id: notebookId, kind: kind || 'manual' }) })
      }
      await onSaved()
    }
    catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <Modal title={note ? '编辑笔记' : '记录一个发现'} subtitle="把思考写下来，留给未来的自己。" onClose={onClose} wide locked={busy}><form className="modal-body form note-editor" onSubmit={submit}><label>标题<input required value={title} placeholder="笔记标题" onChange={e => setTitle(e.target.value)} /></label><div className="note-editor-toolbar"><span>正文<span className="optional">支持 Markdown</span></span><div className="segmented"><button type="button" className={!preview ? 'active' : ''} onClick={() => setPreview(false)}>编辑</button><button type="button" className={preview ? 'active' : ''} onClick={() => setPreview(true)}>预览</button></div></div>{preview ? <div className="note-preview">{content ? <Markdown>{content}</Markdown> : <p className="muted">写下内容后，在这里查看预览。</p>}</div> : <textarea className="note-textarea" aria-label="笔记正文" required value={content} onChange={e => setContent(e.target.value)} placeholder="一个观点、一段证据，或一个还没有答案的问题…" rows={13} />}{error && <ErrorBox>{error}</ErrorBox>}<div className="modal-actions">{note && <button type="button" className="text-button danger" onClick={() => onDelete(note)} disabled={busy}><Trash2 size={15} />删除笔记</button>}<span className="flex-spacer" /><button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button><button className="button primary" disabled={busy || !title.trim() || !content.trim()}>{busy ? <Spinner label="保存中" /> : <><Save size={15} />保存笔记</>}</button></div></form></Modal>
}

function NoteCitationDialog({ citation, note, onOpen, onClose }: { citation: NoteCitation; note?: Note; onOpen: (note: Note) => void; onClose: () => void }) {
  return <Modal title={citation.note_title} subtitle="笔记引用 · 回答生成时的快照" onClose={onClose} wide>
    <div className="modal-body">
      <div className="citation-context"><div><Link2 size={15} /><strong>回答中的引用 [{citation.label}]</strong><span>笔记</span></div><blockquote>{citation.content}</blockquote></div>
      <p className="form-hint">{note ? '这是回答生成时的证据。此后编辑笔记不会改变这段引用。' : '当前笔记不可用，仍可查看回答生成时保留的片段。'}</p>
      <div className="modal-actions"><span className="flex-spacer" />{note && <button className="button secondary" onClick={() => onOpen(note)}>打开当前笔记</button>}<button className="button primary" onClick={onClose}>完成</button></div>
    </div>
  </Modal>
}

// T08-B. Whether the current material may be opened is a server-side check. The
// client never decides it from its own state, and never caches the answer: every
// open replays the check, so a stale result cannot survive.
function SavedCitationDialog({ notebookId, noteId, label, citation, onOpenCurrent, onClose }: {
  notebookId: string; noteId: string; label: number; citation: Citation; onOpenCurrent: (resolved: any) => void; onClose: () => void
}) {
  const [resolution, setResolution] = useState<any | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setResolution(null)
    setError('')
    request<any>('GET', `/api/notebooks/${notebookId}/notes/${noteId}/citations/${label}/resolve`)
      .then(result => { if (current) setResolution(result) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
    // A response that arrives after the user moved to another citation or note
    // must be discarded rather than rendered against the new one.
    return () => { current = false }
  }, [notebookId, noteId, label])
  const canOpen = resolution?.open_current === true
  return <Modal title={`回答中的引用 [${label}]`} subtitle="保存笔记时保留的证据快照" onClose={onClose} wide>
    <div className="modal-body">
      <div className="citation-context"><div><Link2 size={15} /><strong>{citationTitle(citation)}</strong>{citationTag(citation) && <span>{citationTag(citation)}</span>}</div><blockquote>{citation.content}</blockquote></div>
      <p className="form-hint">
        {!resolution && !error && '正在核对当前资料…'}
        {error && `无法核对当前资料：${error}`}
        {resolution?.status === 'unavailable' && `当前资料不可访问：${resolution.reason}。仍可查看上方快照。`}
        {resolution?.status === 'snapshot_only' && `当前资料与回答时不同（${resolution.reason}），只提供快照。`}
        {resolution?.status === 'current_text_match' && (resolution.generation_proven
          ? '当前原文与回答时的引用逐字一致。'
          : '当前原文与回答时的引用逐字一致，但原会话已删除，无法证明当时的关联版本；这是另开的当前视图。')}
        {resolution?.status === 'verified_original' && (resolution.generation_proven
          ? '当前原文一致，且原件字节已核对。'
          : '当前原文一致且原件字节已核对，但原会话已删除，无法证明当时的关联版本；这是另开的当前视图。')}
      </p>
      {/* T08-B: when the server proved where the cited words sit on the page, say
          so before opening, so "打开" is not a promise of a page number only. */}
      {canOpen && resolution.locator?.exact === true && <p className="form-hint" data-testid="locator-note">
        {`打开后会定位到第 ${resolution.locator.page} 页的原句（短语“${resolution.locator.phrase}”，第 ${resolution.locator.occurrence + 1} 处）。`}
      </p>}
      <div className="modal-actions"><span className="flex-spacer" />
        {canOpen && <button className="button secondary" onClick={() => onOpenCurrent(resolution)}>
          {resolution.status === 'verified_original' ? '打开已核实原件' : '去当前段落'}
        </button>}
        <button className="button primary" onClick={onClose}>完成</button>
      </div>
    </div>
  </Modal>
}

// T08-A. A note saved from an answer keeps that answer and its citations as a
// separate read-only record, so an edited body never hides what was cited.
function NoteOriginDialog({ noteId, onOpenCitation, onClose }: {
  noteId: string; onOpenCitation: (label: number, citation: Citation) => void; onClose: () => void
}) {
  const [detail, setDetail] = useState<NoteDetail | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    request<NoteDetail>('GET', `/api/notes/${noteId}`)
      .then(result => { if (current) setDetail(result) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
    return () => { current = false }
  }, [noteId])
  const origin = detail?.origin
  return <Modal title={detail?.title || '笔记来源'} subtitle="保存自回答的原答与引用" onClose={onClose} wide>
    <div className="modal-body">
      {error && <ErrorBox>{error}</ErrorBox>}
      {!detail && !error && <Spinner label="读取来源…" />}
      {detail && !origin && <p className="form-hint">这条笔记是手写的，没有保存的回答来源。</p>}
      {origin && <>
        <div className="citation-context"><div><Link2 size={15} /><strong>原回答</strong></div><blockquote>{origin.original_answer}</blockquote></div>
        <p className="form-hint">{origin.body_matches_original
          ? '当前正文仍与原回答一致。'
          : '当前正文已被编辑；下面是原回答当时的引用，与当前正文分开。'}</p>
        {origin.snapshots.length === 0 && <p className="form-hint">原回答没有附带引用。</p>}
        {origin.snapshots.map(citation => <button className="citation-chip" key={citation.label} onClick={() => onOpenCitation(citation.label, citation)}>
          [{citation.label}] {citationTitle(citation)}
        </button>)}
      </>}
      <div className="modal-actions"><span className="flex-spacer" /><button className="button primary" onClick={onClose}>完成</button></div>
    </div>
  </Modal>
}

function InsightCitationDialog({ citation, notebookId, onOpen, onClose }: { citation: InsightCitation; notebookId: string; onOpen: (sourceId: string, insightId: string) => void; onClose: () => void }) {
  const { source_id: sourceId, insight_id: insightId } = citation
  const [status, setStatus] = useState<'loading' | 'live' | 'unavailable'>(sourceId && insightId ? 'loading' : 'unavailable')
  useEffect(() => {
    if (!sourceId || !insightId) return
    let current = true
    request<SourceInsight>('GET', `/api/notebooks/${notebookId}/sources/${sourceId}/insights/${insightId}`)
      .then(() => { if (current) setStatus('live') })
      .catch(() => { if (current) setStatus('unavailable') })
    return () => { current = false }
  }, [notebookId, sourceId, insightId])
  return <Modal title={citation.insight_title} subtitle={`${citation.source_title} · 洞见引用快照`} onClose={onClose} wide>
    <div className="modal-body">
      <div className="citation-context"><div><Link2 size={15} /><strong>回答中的引用 [{citation.label}]</strong><span>洞见</span></div><blockquote>{citation.content}</blockquote></div>
      <p className="form-hint">{status === 'loading' ? '正在检查当前洞见…' : status === 'live' ? '这里显示的是回答生成时的洞见。' : '当前洞见不可用，仍可查看回答生成时的快照。'}</p>
      <div className="modal-actions"><span className="flex-spacer" />{status === 'live' && sourceId && insightId && <button className="button secondary" onClick={() => onOpen(sourceId, insightId)}>打开当前洞见</button>}<button className="button primary" onClick={onClose}>完成</button></div>
    </div>
  </Modal>
}

function TemplateDialog({ templates, providers, onClose, onSaved, onDeleted }: {
  templates: Transformation[]; providers: Provider[]; onClose: () => void; onSaved: (item: Transformation) => void; onDeleted: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  return <Modal title="管理分析模板" subtitle="编辑可复用的分析指令，或用粘贴的文字试运行。" onClose={onClose} wide locked={busy}>
    <TemplateManager templates={templates} providers={providers} onSaved={onSaved} onDeleted={onDeleted} onBusy={setBusy} renderMarkdown={text => <Markdown>{text}</Markdown>} />
  </Modal>
}

function SessionRenameDialog({ session, onClose, onSaved }: { session: Session; onClose: () => void; onSaved: () => Promise<void> }) {
  const [title, setTitle] = useState(session.title)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!title.trim()) return
    setBusy(true); setError('')
    try {
      await request<Session>('PATCH', `/api/sessions/${session.id}`, { title: title.trim() })
      await onSaved()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  return <Modal title="重命名对话" subtitle="给这段研究对话起一个清晰的标题。" onClose={onClose} locked={busy}>
    <form className="modal-body form" onSubmit={submit}>
      <label>对话标题<input autoFocus required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="modal-actions"><span className="flex-spacer" /><button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button><button className="button primary" disabled={busy || !title.trim()}>{busy ? <Spinner label="保存中" /> : '保存标题'}</button></div>
    </form>
  </Modal>
}

function ConfirmDialog({ title, description, confirmLabel = '确认删除', danger = true, action, onClose }: { title: string; description: string; confirmLabel?: string; danger?: boolean; action: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function confirm() { setBusy(true); try { await action(); onClose() } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) } }
  return <Modal title={title} onClose={onClose} locked={busy}><div className="modal-body"><p className="confirm-description">{description}</p>{error && <ErrorBox>{error}</ErrorBox>}<div className="modal-actions"><span className="flex-spacer" /><button className="button secondary" disabled={busy} onClick={onClose}>取消</button><button className={danger ? 'button destructive' : 'button primary'} disabled={busy} onClick={() => void confirm()}>{busy ? <Spinner label="处理中" /> : confirmLabel}</button></div></div></Modal>
}
