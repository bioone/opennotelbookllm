import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Archive, ArrowUp, BookOpen, BookMarked, Check, CheckCircle2, ChevronDown, ChevronRight,
  Circle, Copy, Download, FileText, FolderOpen, Globe, Layers, Link2, ListChecks, Loader2,
  MessageSquare, Notebook as NotebookIcon, Pencil, Plus, Search, Settings2, Sparkles,
  Trash2, Upload, X, AlertCircle, RotateCw, KeyRound, Save,
} from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { errorMessage, nativeBridge, request } from './api'
import { advanceJob, isPendingJob, jobName, jobStatus } from './job-status'
import { SourceChat } from './SourceChat'
import { SourceInsights } from './SourceInsights'
import { SourceLibrary, SourceLibraryForm, sourceKind, type LibraryAction } from './SourceLibrary'
import { TemplateManager, templateProvider } from './TemplateManager'
import type { Citation, InsightCitation, Job, Message, Note, NoteCitation, Notebook, Provider, Runtime, SearchHit, Session, Source, SourceCitation, SourceContextLevel, SourceDetail, SourceExcerptCitation, SourceInsight, Transformation, Workspace } from './types'

type ModalState =
  | { type: 'notebook'; notebook?: Notebook }
  | { type: 'import' }
  | { type: 'library-form'; action: 'edit' | 'link'; source: Source }
  | { type: 'web-refresh'; source: Source }
  | { type: 'source-snapshot'; citation: SourceCitation }
  | { type: 'provider' }
  | { type: 'note'; note?: Note; initial?: string; title?: string; kind?: Note['kind'] }
  | { type: 'note-citation'; citation: NoteCitation }
  | { type: 'insight-citation'; citation: InsightCitation; notebookId: string }
  | { type: 'source'; sourceId: string; citation?: SourceCitation; chunkId?: string; insight?: { id: string; notebookId: string } }
  | { type: 'search' }
  | { type: 'template' }
  | { type: 'confirm'; title: string; description: string; confirmLabel?: string; action: () => Promise<void> }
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
const searchFallback: Record<string, string> = {
  text_fallback_no_embedding_model: '尚未配置向量模型，本次使用文本检索。可以在模型设置中添加向量模型。',
  text_fallback_no_index: '所选资料尚未建立语义索引，本次使用文本检索。可通过资料旁的索引按钮开始处理。',
  text_fallback_embedding_error: '向量模型暂时无法连接，本次已使用文本检索。请检查模型服务后重试。',
  text_fallback_index_dimension_mismatch: '现有语义索引与当前模型不匹配，本次使用文本检索。请为资料重新建立索引。',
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
function Modal({ title, subtitle, children, onClose, wide = false, locked = false }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; wide?: boolean; locked?: boolean }) {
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
    return () => { clearTimeout(focusTimer); document.removeEventListener('keydown', keydown); previous?.focus() }
  }, [onClose, locked])
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !locked) onClose() }}>
    <div ref={panel} className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="modal-heading"><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" aria-label="关闭窗口" disabled={locked} onClick={onClose}><X size={19} /></button></header>
      {children}
    </div>
  </div>
}

function Markdown<C extends Citation | SourceExcerptCitation = Citation>({ children, citations = [], onCitation }: { children: string; citations?: C[]; onCitation?: (c: C) => void }) {
  const labels = new Set(citations.map(c => c.label))
  const markdown = children.split(/(```[\s\S]*?```|`[^`]*`)/g).map((part, i) => i % 2 ? part : part.replace(/\[(\d+)\](?!\()/g, (match, n: string) => labels.has(Number(n)) ? `[${n}](#citation-${n})` : match)).join('')
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    a: ({ href, children: linkChildren }) => {
      const citation = citations.find(c => href === `#citation-${c.label}`)
      if (citation) return <button className="inline-citation" onClick={() => onCitation?.(citation)} aria-label={`查看引用 ${citation.label}：${citationTitle(citation)}`}>{linkChildren}</button>
      return <a href={href} target="_blank" rel="noopener noreferrer">{linkChildren}</a>
    },
    img: ({ alt }) => <span className="image-placeholder">[图片：{alt || '未载入外部图片'}]</span>,
  }}>{markdown}</ReactMarkdown></div>
}

export default function App() {
  const [notebooks, setNotebooks] = useState<Notebook[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [library, setLibrary] = useState<{ target?: string } | null>(null)
  const [libraryRevision, setLibraryRevision] = useState(0)
  const activeRef = useRef<string | null>(null)
  activeRef.current = activeId
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [sourceContext, setSourceContext] = useState<SourceContext>({})
  const [selectedNotes, setSelectedNotes] = useState<Set<string>>(new Set())
  const [providers, setProviders] = useState<Provider[]>([])
  const [providerId, setProviderId] = useState('')
  const [templates, setTemplates] = useState<Transformation[]>([])
  const [runtime, setRuntime] = useState<Runtime | null>(null)
  const [modal, setModal] = useState<ModalState>(null)
  const closeModal = useCallback(() => setModal(null), [])
  const [toast, setToast] = useState<Toast | null>(null)
  const [booting, setBooting] = useState(true)
  const [fatal, setFatal] = useState('')
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [workspaceError, setWorkspaceError] = useState('')
  const [workspaceReload, setWorkspaceReload] = useState(0)
  const [showArchived, setShowArchived] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [chatLoading, setChatLoading] = useState(false)
  const [draft, setDraft] = useState('')
  const [chatMode, setChatMode] = useState<'retrieval' | 'context'>('context')
  const [pending, setPending] = useState<{ notebookId: string; question: string } | null>(null)
  const [chatError, setChatError] = useState('')
  const [transforming, setTransforming] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const threadEnd = useRef<HTMLDivElement>(null)
  const sessionRequest = useRef(0)
  const notify = useCallback((message: string, error = false) => setToast({ message, error }), [])

  const refreshProviders = useCallback(async () => {
    const list = await request<Provider[]>('GET', '/api/providers')
    setProviders(list)
    setProviderId(current => list.some(p => p.id === current) ? current : list.find(p => p.is_default)?.id || list[0]?.id || '')
  }, [])

  const initialize = useCallback(async () => {
    setBooting(true); setFatal('')
    try {
      const [list, modelList, transformations, state] = await Promise.all([
        request<Notebook[]>('GET', '/api/notebooks'),
        request<Provider[]>('GET', '/api/providers'),
        request<Transformation[]>('GET', '/api/transformations'),
        window.notebook ? window.notebook.runtime() : request<{ version: string }>('GET', '/api/health').then(h => ({ state: 'ready' as const, version: h.version, key_storage: 'memory' as const })),
      ])
      if (state.state === 'error') throw new Error(state.error || '本机服务启动失败。')
      setNotebooks(list); setProviders(modelList); setTemplates(transformations); setRuntime(state)
      setProviderId(modelList.find(p => p.is_default)?.id || modelList[0]?.id || '')
      setActiveId(current => list.some(n => n.id === current) ? current : list.find(n => !n.archived)?.id || null)
    } catch (error) { setFatal(errorMessage(error)) }
    finally { setBooting(false) }
  }, [])
  useEffect(() => { void initialize() }, [initialize])
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(null), toast.error ? 9000 : 4500); return () => clearTimeout(timer) }, [toast])

  const loadSession = useCallback(async (id: string | null) => {
    const ticket = ++sessionRequest.current
    setSessionId(id); setMessages([]); setChatError('')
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
  useEffect(() => { threadEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }) }, [messages.length, pending, chatLoading])
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && activeRef.current && !library) { event.preventDefault(); setModal({ type: 'search' }) }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [library])

  const currentProvider = providers.find(p => p.id === providerId)
  const sources = workspace?.sources || []
  const selected = sources.filter(s => sourceContext[s.id] === 'insights' || sourceContext[s.id] === 'full')
  const fullSourceIds = sources.filter(s => sourceContext[s.id] === 'full').map(s => s.id)
  const hasSelection = selected.length > 0 || selectedNotes.size > 0
  const hasEvidence = sources.length > 0 || Boolean(workspace?.notes.length)
  const isSending = Boolean(pending)
  const localPending = pending?.notebookId === activeId ? pending : null
  const onCitation = (citation: Citation) => {
    if (citation.kind === 'note') setModal({ type: 'note-citation', citation })
    else if (citation.kind === 'insight') {
      if (activeId) setModal({ type: 'insight-citation', citation, notebookId: activeId })
    } else if (citation.source_id && sources.some(source => source.id === citation.source_id)) {
      setModal({ type: 'source', sourceId: citation.source_id, citation })
    } else setModal({ type: 'source-snapshot', citation })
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

  async function sendMessage(event?: FormEvent) {
    event?.preventDefault()
    const question = draft.trim(), notebookId = activeId
    if (!question || !notebookId || workspace?.notebook.id !== notebookId || isSending || !hasSelection || !providerId) return
    const context = Object.fromEntries(selected.map(s => [s.id, sourceContext[s.id]]))
    const noteIds = [...selectedNotes], selectedProvider = providerId
    setPending({ notebookId, question }); setDraft(''); setChatError('')
    try {
      let targetSession = sessionId
      if (!targetSession) {
        const session = await request<Session>('POST', '/api/sessions', { notebook_id: notebookId, title: question.slice(0, 44) })
        targetSession = session.id
        if (activeRef.current === notebookId) setSessionId(session.id)
      }
      await request('POST', '/api/chat', { session_id: targetSession, message: question, source_context: context, note_ids: noteIds, provider_id: selectedProvider, mode: chatMode })
      const result = await request<{ session: Session; messages: Message[] }>('GET', `/api/sessions/${targetSession}`)
      if (activeRef.current === notebookId) setMessages(result.messages)
      await refreshWorkspace(notebookId)
    } catch (error) {
      if (activeRef.current === notebookId) { setChatError(errorMessage(error)); setDraft(question) }
      else notify(errorMessage(error), true)
    } finally { setPending(null) }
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
      setNotebooks(await request<Notebook[]>('GET', '/api/notebooks')); setActiveId(imported.id); setShowArchived(false); notify('笔记本已导入。')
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
    const references = message.citations.length ? `\n\n---\n\n### 证据引用\n\n${message.citations.map(c => `[${c.label}] ${citationTitle(c)}${citationTag(c) ? ` · ${citationTag(c)}` : ''}\n\n> ${c.content.replace(/\n/g, '\n> ')}`).join('\n\n')}` : ''
    setModal({ type: 'note', initial: message.content + references, title: '对话摘录', kind: 'answer' })
  }

  const visibleNotebooks = notebooks.filter(n => n.archived === showArchived)
  return <div className="app-shell">
    <aside className="sidebar" aria-label="笔记本导航">
      <div className="brand"><div className="brand-symbol"><BookOpen size={23} strokeWidth={1.6} /></div><div className="brand-text"><strong>Open Notebook</strong><span>你的个人研究空间</span></div></div>
      <button className="new-notebook" aria-label="新建笔记本" title="新建笔记本" onClick={() => setModal({ type: 'notebook' })} disabled={Boolean(fatal) || booting}><Plus size={17} /><span>新建笔记本</span></button>
      <button className={`sidebar-action library-nav ${library ? 'active' : ''}`} aria-label="打开全局资料库" aria-current={library ? 'page' : undefined} onClick={() => setLibrary({})} disabled={Boolean(fatal) || booting}><FolderOpen size={17} /><span>全局资料库</span></button>
      <div className="nav-section-heading"><span>{showArchived ? '已归档' : '我的笔记本'}</span><span>{visibleNotebooks.length}</span></div>
      <nav className="notebook-nav">{visibleNotebooks.map(notebook => <button key={notebook.id} title={notebook.name} className={`notebook-nav-item ${!library && notebook.id === activeId ? 'active' : ''}`} onClick={() => { setActiveId(notebook.id); setLibrary(null) }} aria-current={!library && notebook.id === activeId ? 'page' : undefined}>
        <NotebookIcon size={17} /><span>{notebook.name}</span><small>{notebook.source_count}</small>
      </button>)}{!visibleNotebooks.length && !booting && <p className="sidebar-empty">{showArchived ? '还没有归档笔记本' : '从一个研究主题开始'}</p>}</nav>
      <div className="sidebar-bottom">
        <button className={`sidebar-action ${showArchived ? 'active' : ''}`} onClick={() => setShowArchived(v => !v)}><Archive size={17} /><span>{showArchived ? '返回我的笔记本' : '已归档'}</span></button>
        <button className="sidebar-action" onClick={() => void importNotebook()} disabled={Boolean(fatal) || booting}><Upload size={17} /><span>导入笔记本</span></button>
        <button className="sidebar-action" aria-label="管理分析模板" title="管理分析模板" onClick={() => setModal({ type: 'template' })} disabled={Boolean(fatal) || booting}><ListChecks size={17} /><span>管理分析模板</span></button>
        <button className="sidebar-action" onClick={() => setModal({ type: 'provider' })} disabled={Boolean(fatal) || booting}><Settings2 size={17} /><span>模型与设置</span>{providers.length > 0 && <span className="tiny-status" />}</button>
        <div className="local-status"><span className={`status-dot ${fatal ? 'offline' : ''}`} /><span>{fatal ? '服务未连接' : '本机工作区'}</span><small>v{runtime?.version || '0.1.0'}</small></div>
      </div>
    </aside>

    <main className="main-area">
      {booting ? <div className="full-state"><div className="welcome-mark"><BookOpen size={38} /></div><Spinner label="正在打开你的研究空间…" /></div>
        : fatal ? <div className="full-state"><div className="welcome-mark error-mark"><AlertCircle size={36} /></div><h1>暂时无法连接工作区</h1><p>{fatal}</p><button className="button primary" onClick={() => void initialize()}><RotateCw size={16} />重新连接</button></div>
          : library ? <SourceLibrary notebooks={notebooks} target={notebooks.find(book => book.id === library.target)} revision={libraryRevision}
            onImport={() => setModal({ type: 'import' })} onOpen={source => setModal({ type: 'source', sourceId: source.id })} onAction={libraryAction} />
          : !activeId ? <div className="full-state welcome-state"><div className="welcome-art"><div className="art-page back"><Layers size={22} /></div><div className="art-page front"><BookOpen size={35} /><span /><span /><span /></div><span className="art-star"><Sparkles size={22} /></span></div><p className="eyebrow">让资料成为知识</p><h1>为下一个好问题，<br />建立一本笔记。</h1><p>把文档、网页和想法放在一起。<br />带着来源提问，把发现留在自己的研究空间。</p><button className="button primary large" onClick={() => setModal({ type: 'notebook' })}><Plus size={18} />创建第一本笔记本</button><button className="text-button" onClick={() => void importNotebook()}><Upload size={15} />导入已有笔记本</button></div>
            : workspaceLoading ? <div className="full-state"><Spinner label="正在打开笔记本…" /></div>
              : workspaceError ? <div className="full-state"><ErrorBox>{workspaceError}</ErrorBox><button className="button secondary" onClick={() => setWorkspaceReload(value => value + 1)}>重新载入</button></div>
                : workspace?.notebook.id === activeId && <>
                  <header className="workspace-header"><div className="notebook-heading"><div className="breadcrumb"><BookMarked size={13} />我的研究空间<ChevronRight size={12} /><span>笔记本</span></div><button className="notebook-title-button" onClick={() => setModal({ type: 'notebook', notebook: workspace.notebook })}><h1>{workspace.notebook.name}</h1><Pencil size={14} /></button><p>{workspace.notebook.description || '收集资料，提出问题，留下自己的发现。'}</p></div><div className="header-actions"><button className="button secondary compact" onClick={() => setModal({ type: 'search' })}><Search size={15} /><span>搜索资料</span><kbd>⌘ K</kbd></button><button className="icon-button export-button" title="导出笔记本" aria-label="导出笔记本" onClick={() => void exportNotebook()}><Download size={18} /></button></div></header>
                  <div className="workspace-grid">
                    <section className="sources-pane pane" aria-label="资料">
                      <div className="pane-heading"><h2>资料<span className="count-badge">{sources.length}</span></h2><button className="icon-button small" aria-label="搜索资料" title="搜索资料" onClick={() => setModal({ type: 'search' })}><Search size={16} /></button></div>
                      <div className="pane-padding source-entry-actions"><button className="add-source-button" onClick={() => setModal({ type: 'import' })}><Plus size={17} />添加资料</button><button className="text-button" onClick={() => setLibrary({ target: activeId })}>添加已有资料</button></div>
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
                      <div className="pane-heading chat-heading"><h2><MessageSquare size={16} />对话</h2><div className="chat-session-controls"><label className="session-select"><span className="sr-only">选择对话</span><select aria-label="选择对话" value={sessionId || ''} disabled={isSending} onChange={e => void loadSession(e.target.value || null)}><option value="">新的对话</option>{workspace.sessions.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}</select><ChevronDown size={12} /></label><button className="icon-button small" aria-label="新建对话" title="新建对话" disabled={isSending} onClick={() => void loadSession(null)}><Plus size={17} /></button></div></div>
                      <div className="chat-thread" aria-live="polite">
                        {chatLoading ? <div className="chat-loading"><Spinner label="载入对话…" /></div> : !messages.length && !localPending ? <div className="chat-welcome">
                          <div className="research-symbol"><Sparkles size={28} strokeWidth={1.4} /></div><p className="eyebrow">与资料一起思考</p><h2>{hasEvidence ? '从一个问题开始探索' : '让研究更进一步'}</h2>
                          <p>{hasEvidence ? `已选 ${selected.length} 份资料和 ${selectedNotes.size} 条笔记。提出问题，追溯证据。` : '先添加资料或新建笔记，\n再设置希望模型参考的上下文。'}</p>
                          {sources.length > 0 && <div className="question-suggestions"><button onClick={() => setDraft('请根据所选资料，总结主要观点，并为每个观点标明引用。')}><BookOpen size={15} /><span>这些资料的主要观点是什么？</span><ChevronRight size={14} /></button><button onClick={() => setDraft('请比较所选资料的共同点、分歧和证据，标明引用。')}><Layers size={15} /><span>它们有哪些共识与分歧？</span><ChevronRight size={14} /></button><button onClick={() => setDraft('请从所选资料中列出值得继续研究的问题，并区分资料支持的事实与推测。')}><ListChecks size={15} /><span>还有哪些问题值得继续研究？</span><ChevronRight size={14} /></button></div>}
                        </div> : <div className="messages">{messages.map(message => <article key={message.id} className={`message ${message.role}`}>
                          <div className="message-avatar">{message.role === 'assistant' ? <Sparkles size={15} /> : '我'}</div>
                          <div className="message-body"><div className="message-author">{message.role === 'assistant' ? '研究助手' : '你'}</div>
                            <Markdown citations={message.citations} onCitation={onCitation}>{message.content}</Markdown>
                            {message.citations.length > 0 && <div className="citation-list">{message.citations.map(c => <button key={c.label} className="citation-chip" onClick={() => onCitation(c)} title={citationTitle(c)}><span>{c.label}</span>{citationTitle(c)}{citationTag(c) && <small>{citationTag(c)}</small>}</button>)}</div>}
                            {message.role === 'assistant' && <div className="message-actions"><button onClick={() => answerToNote(message)}><BookMarked size={13} />保存为笔记</button><button aria-label="复制回答" onClick={() => void copyMessage(message)}>{copiedId === message.id ? <Check size={13} /> : <Copy size={13} />}{copiedId === message.id ? '已复制' : '复制'}</button></div>}
                          </div></article>)}
                          {localPending && <><article className="message user"><div className="message-avatar">我</div><div className="message-body"><div className="message-author">你</div><p className="pending-question">{localPending.question}</p></div></article><article className="message assistant pending"><div className="message-avatar"><Sparkles size={15} /></div><div className="message-body"><div className="message-author">研究助手</div><Spinner label="正在阅读资料并组织回答…" /><p className="muted small-text">使用 {currentProvider?.chat_model || '所选模型'}</p></div></article></>}
                        </div>}
                        <div ref={threadEnd} />
                      </div>
                      <div className="composer-area">{chatError && <ErrorBox>{chatError}</ErrorBox>}
                        <form className="composer" onSubmit={sendMessage}><textarea aria-label="向资料提问" placeholder={!hasEvidence ? '添加资料或笔记后，开始你的第一问…' : !hasSelection ? '先设置需要参考的资料或笔记…' : '向选定的资料或笔记提问…'} value={draft} onChange={e => setDraft(e.target.value)} rows={3} disabled={isSending} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendMessage() } }} />
                          <div className="composer-toolbar"><span className="context-count"><span className="status-dot" />{selected.length} 份资料 · {selectedNotes.size} 条笔记</span>
                            <label className="mode-select"><span className="sr-only">回答方式</span><select value={chatMode} onChange={e => setChatMode(e.target.value as 'retrieval' | 'context')} disabled={isSending}><option value="context">直接使用上下文</option><option value="retrieval">检索所选范围</option></select><ChevronDown size={11} /></label>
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
                        <div className="studio-section-title notes-title"><span>笔记<span>{workspace.notes.length}</span></span><button className="text-button small-text" onClick={() => setModal({ type: 'note' })}><Plus size={14} />新建</button></div>
                        {workspace.notes.length ? <div className="notes-list">{workspace.notes.map(note => <div className="note-entry" key={note.id}><button className="note-card" onClick={() => setModal({ type: 'note', note })}><div className="note-card-label"><FileText size={14} /><span>{noteKind[note.kind]}</span><small>{formatDate(note.updated_at)}</small></div><strong>{note.title || '未命名笔记'}</strong><p>{note.content.replace(/[#*_>`\[\]]/g, '').slice(0, 150)}</p></button><label className="check-label note-context-toggle"><input type="checkbox" aria-label={`将笔记 ${note.title} 加入对话`} checked={selectedNotes.has(note.id)} disabled={isSending} onChange={event => { const checked = event.target.checked; setSelectedNotes(current => { const next = new Set(current); checked ? next.add(note.id) : next.delete(note.id); return next }) }} />加入对话</label></div>)}</div> : <div className="notes-empty"><Pencil size={23} strokeWidth={1.4} /><h3>好想法，值得记下来</h3><p>写一条笔记，或将对话中的<br />发现保存到这里。</p><button className="text-button" onClick={() => setModal({ type: 'note' })}><Plus size={14} />写下第一条笔记</button></div>}
                        {workspace.jobs.length > 0 && <div className="jobs-section">
                          <div className="studio-section-title"><span>最近任务</span>{pendingJobs && <Loader2 size={13} className="spin" />}</div>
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
    {modal?.type === 'notebook' && <NotebookDialog notebook={modal.notebook} onClose={closeModal} onSaved={async notebook => { setNotebooks(await request<Notebook[]>('GET', '/api/notebooks')); setActiveId(notebook.id); setShowArchived(notebook.archived); if (activeRef.current === notebook.id) await refreshWorkspace(notebook.id); closeModal() }} onDelete={notebook => setModal({ type: 'confirm', title: '删除这本笔记本？', description: `“${notebook.name}”的笔记和对话将删除。资料原文和其他笔记本中的关联保留。此操作无法撤销。`, action: async () => { await request('DELETE', `/api/notebooks/${notebook.id}`); const list = await request<Notebook[]>('GET', '/api/notebooks'); setNotebooks(list); setActiveId(list.find(n => !n.archived)?.id || null); notify('笔记本已删除。') } })} />}
    {modal?.type === 'import' && (activeId || library) && <ImportDialog notebookId={library ? library.target : activeId ?? undefined} templates={templates} providers={providers}
      onClose={closeModal} onJobAccepted={recordJob}
      onImported={async count => {
        if (library) libraryChanged(`已添加 ${count} 份资料。`)
        else { await refreshWorkspace(activeId); notify(`已添加 ${count} 份资料。`) }
      }} />}
    {modal?.type === 'library-form' && <LibraryDialog key={`${modal.action}:${modal.source.id}`} action={modal.action} source={modal.source}
      notebooks={notebooks} target={library?.target} onClose={closeModal} onSaved={() => libraryChanged(modal.action === 'link' ? '已添加到所选笔记本。' : '资料元数据已保存。')} />}
    {modal?.type === 'source-snapshot' && <Modal title={modal.citation.source_title} subtitle="资料引用快照" onClose={closeModal} wide>
      <div className="modal-body"><SourceSnapshot citation={modal.citation} /><p className="form-hint">当前笔记本中没有这份原文；这里显示回答生成时的证据。</p></div>
    </Modal>}
    {modal?.type === 'provider' && <ProviderDialog providers={providers} runtime={runtime} onClose={closeModal} onSaved={refreshProviders} />}
    {modal?.type === 'note-citation' && <NoteCitationDialog citation={modal.citation} note={workspace?.notes.find(note => note.id === modal.citation.note_id)} onOpen={note => setModal({ type: 'note', note })} onClose={closeModal} />}
    {modal?.type === 'insight-citation' && activeId === modal.notebookId && <InsightCitationDialog key={`${modal.citation.source_id}:${modal.citation.insight_id}:${modal.citation.content_hash}`} citation={modal.citation} notebookId={modal.notebookId} onClose={closeModal}
      onOpen={(sourceId, id) => setModal({ type: 'source', sourceId, insight: { id, notebookId: modal.notebookId } })} />}
    {modal?.type === 'source' && (!modal.insight || modal.insight.notebookId === activeId) && <SourceDialog key={`${modal.sourceId}:${modal.insight?.id ?? ''}`} sourceId={modal.sourceId} citation={modal.citation} chunkId={modal.chunkId} initialInsightId={modal.insight?.id} onClose={closeModal}
      notebookId={modal.insight?.notebookId ?? (activeId && workspace?.notebook.id === activeId && sources.some(source => source.id === modal.sourceId) ? activeId : undefined)}
      providers={providers} templates={templates} insightJob={workspace?.jobs.find(job => job.kind === 'insight' && job.source_id === modal.sourceId)}
      onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={addInsightNote} />}
    {modal?.type === 'web-refresh' && <WebRefreshDialog key={modal.source.id} source={modal.source} onClose={closeModal} onPublished={webPublished} />}
    {modal?.type === 'note' && activeId && <NoteDialog notebookId={activeId} note={modal.note} initial={modal.initial} initialTitle={modal.title} kind={modal.kind} onClose={closeModal} onSaved={async () => { await refreshWorkspace(); closeModal(); notify('笔记已保存。') }} onDelete={note => setModal({ type: 'confirm', title: '删除这条笔记？', description: `“${note.title}”将永久删除。`, action: async () => { await request('DELETE', `/api/notes/${note.id}`); await refreshWorkspace(); notify('笔记已删除。') } })} />}
    {modal?.type === 'search' && activeId && <SearchDialog key={activeId} notebookId={activeId} selectedIds={selected.map(s => s.id)} onClose={closeModal} onOpen={openSearchHit} />}
    {modal?.type === 'template' && <TemplateDialog templates={templates} providers={providers} onClose={closeModal}
      onSaved={item => setTemplates(items => items.some(t => t.id === item.id) ? items.map(t => t.id === item.id ? item : t) : [...items, item])}
      onDeleted={id => setTemplates(items => items.filter(t => t.id !== id))} />}
    {modal?.type === 'confirm' && <ConfirmDialog title={modal.title} description={modal.description} confirmLabel={modal.confirmLabel} action={modal.action} onClose={closeModal} />}
  </div>
}

function NotebookDialog({ notebook, onClose, onSaved, onDelete }: { notebook?: Notebook; onClose: () => void; onSaved: (n: Notebook) => Promise<void>; onDelete: (n: Notebook) => void }) {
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

const MAX_IMPORT_TEMPLATES = 32
function ImportDialog({ notebookId, templates, providers, onClose, onImported, onJobAccepted }: {
  notebookId?: string; templates: Transformation[]; providers: Provider[]; onClose: () => void;
  onImported: (count: number) => Promise<void>; onJobAccepted: (job: Job) => void
}) {
  const [tab, setTab] = useState<'file' | 'text' | 'web'>('file'), [title, setTitle] = useState(''), [content, setContent] = useState(''), [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [result, setResult] = useState(''), [warnings, setWarnings] = useState<string[]>([])
  const [selection, setSelection] = useState(() => new Set(templates.filter(t => t.apply_default && templateProvider(t, providers)).map(t => t.id)))
  const choices = [...templates].sort((a, b) => Number(b.apply_default) - Number(a.apply_default))
  const selectedIds = notebookId ? choices.filter(t => selection.has(t.id) && templateProvider(t, providers)).map(t => t.id) : []
  const overLimit = selectedIds.length > MAX_IMPORT_TEMPLATES

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    if (busy || overLimit) return
    setBusy(true); setError(''); setResult(''); setWarnings([])
    try {
      let imported: Source[]
      let importWarnings: string[] = []
      const errors: string[] = []
      if (tab === 'file') {
        const data = await nativeBridge().importFiles(notebookId)
        imported = data.imported
        errors.push(...data.errors.map(e => `${e.name}：${e.error}`))
        importWarnings = data.warnings?.map(item => `${item.name}：${item.error}`) ?? []
      } else {
        imported = [await request<Source>('POST', '/api/sources', { notebook_id: notebookId, title: title.trim() || (tab === 'web' ? url.trim() : '未命名文本'), kind: tab, ...(tab === 'web' ? { url: url.trim() } : { content }) })]
      }
      if (imported.length) {
        setResult(`已添加 ${imported.length} 份资料。`)
        // Import and queue acceptance are separate receipts. Refresh is never a
        // prerequisite for enqueuing or reporting either successful write.
        if (notebookId && selectedIds.length) {
          const unique = new Map(imported.map(source => [source.id, source]))
          for (const source of unique.values()) {
            try {
              onJobAccepted(await request<Job>('POST', `/api/notebooks/${notebookId}/sources/${source.id}/insights`, { transformation_ids: selectedIds }))
            } catch (cause) {
              errors.push(`${source.title}已导入，但未能启动洞见任务：${errorMessage(cause)}`)
            }
          }
        }
        try { await onImported(imported.length) }
        catch (cause) { errors.push(`资料已添加，无法刷新工作区：${errorMessage(cause)}`) }
      }
      setWarnings(importWarnings); setError(errors.join('\n'))
      if (imported.length && !errors.length && !importWarnings.length) onClose()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <Modal title="添加研究资料" subtitle={notebookId ? '将文档、网页与文字收集到这本笔记本。' : '先保存到资料库，稍后可添加到任意笔记本。'} onClose={onClose} locked={busy}><div className="import-tabs" role="tablist" aria-label="资料类型">{([{ id: 'file', label: '上传文件', icon: Upload }, { id: 'text', label: '粘贴文字', icon: FileText }, { id: 'web', label: '网页链接', icon: Globe }] as const).map(item => <button key={item.id} role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'active' : ''} disabled={busy} onClick={() => { setTab(item.id); setError('') }}><item.icon size={16} />{item.label}</button>)}</div><form className="modal-body form" onSubmit={submit}>
    {notebookId && templates.length > 0 && <fieldset className="import-transformations" disabled={busy}>
      <legend>添加后生成洞见（可选）</legend>
      <p>所选模板会分别将每份新导入资料的原文发给下方对应的模型。取消勾选即可只导入，不发送原文。</p>
      <div className="import-transformation-choices">{choices.map(template => {
        const provider = templateProvider(template, providers)
        return <label className="check-label" key={template.id}>
          <input type="checkbox" aria-label={template.title} disabled={!provider} checked={Boolean(provider) && selection.has(template.id)}
            onChange={e => { const checked = e.target.checked; setSelection(current => {
              const next = new Set(current); checked ? next.add(template.id) : next.delete(template.id); return next
            }) }} />
          <span>{template.title} <small>· {provider ? `${provider.name} / ${provider.chat_model}` : '无可用模型'}</small></span>
        </label>
      })}</div>
      {overLimit && <ErrorBox>每份资料最多选择 {MAX_IMPORT_TEMPLATES} 个模板。</ErrorBox>}
    </fieldset>}
    {tab === 'file' ? <><button type="button" className="file-drop-area" onClick={() => void submit()} disabled={busy || overLimit}><div className="empty-icon"><Upload size={26} /></div><strong>{busy ? '正在读取与整理文件…' : '选择要添加的文件'}</strong><span>支持 PDF、TXT、Markdown，可一次选择多个文件</span><span className="button secondary small-text">{selectedIds.length ? '浏览文件并生成洞见' : '浏览文件'}</span></button><p className="form-hint">PDF 保留提取文本的页码。扫描件需要先进行 OCR；当前版本不会识别扫描图像。</p></> : <><label>资料标题<span className="optional">选填</span><input value={title} onChange={e => setTitle(e.target.value)} placeholder="给资料取一个便于查找的名字" disabled={busy} /></label>{tab === 'text' ? <label>文字内容<textarea required rows={9} placeholder="在这里粘贴文章、阅读摘录或研究材料…" value={content} onChange={e => setContent(e.target.value)} disabled={busy} /></label> : <><label>网页地址<div className="input-with-icon"><Link2 size={16} /><input required type="url" placeholder="https://…" value={url} onChange={e => setUrl(e.target.value)} disabled={busy} /></div></label><p className="form-hint">适用于公开网页。需要登录或依赖网页脚本的内容，建议复制文字后导入。</p></>}</>}
    {result && <p className="success-message"><CheckCircle2 size={15} />{result}</p>}{warnings.length > 0 && <div className="warning-box"><strong>文字已导入，原文件备份未完全保存</strong>{warnings.map((warning, index) => <p key={index}>{warning}</p>)}<p>阅读与检索可以继续使用已提取的内容。</p></div>}{error && <ErrorBox>{error}</ErrorBox>}<div className="modal-actions"><span className="flex-spacer" /><button type="button" className="button secondary" disabled={busy} onClick={onClose}>关闭</button>{tab !== 'file' && <button className="button primary" disabled={busy || overLimit || (tab === 'text' ? !content.trim() : !url.trim())}>{busy ? <Spinner label="正在添加" /> : selectedIds.length ? '添加资料并生成洞见' : '添加资料'}</button>}</div></form></Modal>
}

type ProviderForm = { id?: string; name: string; kind: Provider['kind']; base_url: string; chat_model: string; embedding_model: string; is_default: boolean; api_key: string; source_chat_context_tokens: number | null }
const emptyProvider = (): ProviderForm => ({ name: 'OpenAI 兼容服务', kind: 'openai', base_url: 'https://api.openai.com/v1', chat_model: '', embedding_model: '', is_default: true, api_key: '', source_chat_context_tokens: null })
function ProviderDialog({ providers, runtime, onClose, onSaved }: { providers: Provider[]; runtime: Runtime | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const [form, setForm] = useState<ProviderForm>(() => providers[0] ? { ...providers[0], api_key: '' } : emptyProvider())
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState(''), [deleteConfirm, setDeleteConfirm] = useState(false)
  const existing = providers.find(p => p.id === form.id)
  const field = <K extends keyof ProviderForm>(key: K, value: ProviderForm[K]) => setForm(old => ({ ...old, [key]: value }))
  function chooseKind(kind: Provider['kind']) {
    setForm(old => ({ ...old, kind, name: kind === 'openai' ? 'OpenAI 兼容服务' : kind === 'anthropic' ? 'Anthropic' : '本地 Ollama', base_url: kind === 'openai' ? 'https://api.openai.com/v1' : kind === 'anthropic' ? 'https://api.anthropic.com' : 'http://127.0.0.1:11434', chat_model: '', embedding_model: '', api_key: '', source_chat_context_tokens: null }))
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
  return <Modal title="模型与设置" subtitle="选择适合这次研究的模型，或连接你自己的本地服务。" onClose={onClose} wide locked={busy}><div className="provider-layout"><aside className="provider-list"><div className="section-eyebrow">已配置的连接</div>{providers.map(provider => <button key={provider.id} className={provider.id === form.id ? 'active' : ''} onClick={() => { setForm({ ...provider, api_key: '' }); setError(''); setSuccess(''); setDeleteConfirm(false) }} disabled={busy}><span className="provider-avatar">{provider.kind === 'ollama' ? 'O' : provider.kind === 'anthropic' ? 'A' : 'AI'}</span><span><strong>{provider.name}</strong><small>{provider.is_default ? '默认连接' : provider.kind}</small></span></button>)}<button className="new-provider" onClick={() => { setForm({ ...emptyProvider(), is_default: !providers.length }); setError(''); setSuccess(''); setDeleteConfirm(false) }} disabled={busy}><Plus size={16} />添加连接</button></aside><form className="provider-form form" onSubmit={submit}><div className="form-two-columns"><label>连接名称<input required value={form.name} onChange={e => field('name', e.target.value)} placeholder="我的模型服务" /></label><label>服务类型<select value={form.kind} onChange={e => chooseKind(e.target.value as Provider['kind'])}><option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic</option><option value="ollama">Ollama</option></select></label></div><label>服务地址<input required type="url" value={form.base_url} onChange={e => field('base_url', e.target.value)} spellCheck={false} /></label><label>API 密钥<span className="optional">{existing?.has_key ? '已配置，留空保留' : form.kind === 'ollama' ? '本地服务可留空' : ''}</span><input type="password" autoComplete="new-password" value={form.api_key} onChange={e => field('api_key', e.target.value)} placeholder={existing?.has_key ? '留空以保留现有密钥' : '输入服务提供商的 API 密钥'} /></label><div className="key-storage-note"><KeyRound size={14} /><span>{runtime?.key_storage === 'encrypted' ? '密钥由系统加密后保存在当前设备。' : '当前环境未启用系统加密，密钥只保留到应用退出。'}</span></div><div className="form-two-columns"><label>对话模型<input required value={form.chat_model} onChange={e => field('chat_model', e.target.value)} placeholder="填写准确的模型名称" spellCheck={false} /></label><label>向量模型<span className="optional">选填</span><input value={form.embedding_model} onChange={e => field('embedding_model', e.target.value)} placeholder={form.kind === 'anthropic' ? '该服务不提供向量模型' : '用于语义检索的模型'} spellCheck={false} /></label></div><p className="form-hint">向量模型用于语义索引。未配置时仍可使用文本检索；更换向量模型后需要重新建立索引。</p>
    <label>单资料对话模型窗口（token）<span className="optional">选填</span><input type="number" min={2048} max={1048576} step={1} value={form.source_chat_context_tokens ?? ''} placeholder={form.kind === 'ollama' ? '4096（默认）' : '8192（默认）'} onChange={e => field('source_chat_context_tokens', e.target.value === '' ? null : e.target.valueAsNumber)} /></label>
    <p className="form-hint">按模型实际窗口填写；仅影响单资料对话。较长原文会截断并提示。</p><label className="check-label"><input type="checkbox" checked={form.is_default} onChange={e => field('is_default', e.target.checked)} />作为默认模型连接</label><p className="form-hint privacy-hint">选择云端模型时，回答所需的资料片段会发送到对应的模型服务。</p>{error && <ErrorBox>{error}</ErrorBox>}{success && <p className="success-message"><CheckCircle2 size={15} />{success}</p>}<div className="modal-actions">{form.id && <button type="button" className="text-button danger" disabled={busy} onClick={() => void remove()}><Trash2 size={14} />{deleteConfirm ? '再次点击确认删除' : '删除连接'}</button>}<span className="flex-spacer" /><button className="button primary" disabled={busy}>{busy ? <Spinner label="保存中" /> : <><Save size={15} />保存配置</>}</button></div></form></div></Modal>
}

function SourceSnapshot({ citation }: { citation: SourceCitation }) {
  return <div className="citation-context"><div><Link2 size={15} /><strong>回答中的引用 [{citation.label}]</strong>{citation.page !== null && <span>第 {citation.page} 页</span>}</div><blockquote>{citation.content}</blockquote></div>
}

function SourceDialog({ sourceId, citation, chunkId, initialInsightId, onClose, notebookId, providers, templates, insightJob, onWorkspaceChange, onInsightJobChanged, onInsightNoteSaved }: {
  sourceId: string; citation?: SourceCitation; chunkId?: string; initialInsightId?: string; onClose: () => void; notebookId?: string;
  providers: Provider[]; templates: Transformation[]; insightJob?: Job; onWorkspaceChange: (notebookId: string) => Promise<void>; onInsightJobChanged: (job: Job) => void; onInsightNoteSaved: (note: Note) => void
}) {
  const [detail, setDetail] = useState<SourceDetail | null>(null), [error, setError] = useState(''), [view, setView] = useState<'chunks' | 'full' | 'insights' | 'chat'>(initialInsightId ? 'insights' : 'chunks')
  const [chatOpened, setChatOpened] = useState(false)
  const [focusedInsight, setFocusedInsight] = useState(initialInsightId)
  const focusId = chunkId || citation?.chunk_id
  useEffect(() => { let cancel = false; request<SourceDetail>('GET', `/api/sources/${sourceId}`).then(data => { if (!cancel) setDetail(data) }).catch(e => { if (!cancel) setError(errorMessage(e)) }); return () => { cancel = true } }, [sourceId])
  useEffect(() => { if (detail && focusId && view === 'chunks') document.getElementById(`reader-${focusId}`)?.scrollIntoView({ block: 'center' }) }, [detail, focusId, view])
  return <Modal title={detail?.source.title || '查看资料'} subtitle={detail ? `${sourceKind[detail.source.kind]} · ${detail.chunks.length} 个片段 · 提取文本` : '正在读取资料…'} onClose={onClose} wide><div className="source-reader">{error && <ErrorBox>{error}</ErrorBox>}{!detail && !error && <div className="reader-loading"><Spinner label="读取原文…" /></div>}{detail && <>
    {citation && <><SourceSnapshot citation={citation} />{!detail.chunks.some(c => c.id === citation.chunk_id && c.content_hash === citation.content_hash) && <p className="citation-warning">当前资料版本与引用快照不一致。以上保留的是回答生成时的证据。</p>}</>}
    <div className="reader-toolbar"><span>{view === 'insights' ? '资料洞见' : view === 'chat' ? '单资料对话' : '原文内容'}</span><div className="segmented">
      <button aria-pressed={view === 'chunks'} className={view === 'chunks' ? 'active' : ''} onClick={() => setView('chunks')}>分段</button>
      <button aria-pressed={view === 'full'} className={view === 'full' ? 'active' : ''} onClick={() => setView('full')}>全文</button>
      {notebookId && <button aria-pressed={view === 'insights'} className={view === 'insights' ? 'active' : ''} onClick={() => setView('insights')}>洞见</button>}
      {notebookId && <button aria-pressed={view === 'chat'} className={view === 'chat' ? 'active' : ''} onClick={() => { setChatOpened(true); setView('chat') }}>资料对话</button>}
    </div></div>
    {chatOpened && notebookId && <div className="reader-content" hidden={view !== 'chat'}><SourceChat key={`${notebookId}:${sourceId}`} notebookId={notebookId} sourceId={sourceId} providers={providers}
      renderAnswer={(turn, open) => <Markdown citations={turn.citations} onCitation={open}>{turn.answer}</Markdown>}
      hasLiveExcerpt={text => detail.content.startsWith(text)}
      openOriginal={item => { if (item.kind === 'insight' && item.insight_id) { setFocusedInsight(item.insight_id); setView('insights') } else { setView('full') } }} /></div>}
    {view === 'chat' && notebookId ? null : view === 'insights' && notebookId ? <SourceInsights key={`${notebookId}:${focusedInsight ?? ''}`} notebookId={notebookId} sourceId={sourceId} initialInsightId={focusedInsight} providers={providers} templates={templates} workspaceJob={insightJob} refreshWorkspace={onWorkspaceChange} onJobChanged={onInsightJobChanged} onNoteSaved={onInsightNoteSaved} renderMarkdown={text => <Markdown>{text}</Markdown>} />
      : <div className="reader-content">{view === 'full' ? <div className="source-full-text">{detail.content}</div> : detail.chunks.map(chunk => <section className={`reader-chunk ${chunk.id === focusId ? 'highlighted' : ''}`} id={`reader-${chunk.id}`} key={chunk.id}><div className="chunk-label"><span>{chunk.page !== null ? `第 ${chunk.page} 页` : '文本资料'}</span><small>片段 {chunk.ordinal + 1}</small></div><p>{chunk.content}</p></section>)}</div>}
  </>}{!detail && citation && <SourceSnapshot citation={citation} />}</div></Modal>
}

function NoteDialog({ notebookId, note, initial, initialTitle, kind, onClose, onSaved, onDelete }: { notebookId: string; note?: Note; initial?: string; initialTitle?: string; kind?: Note['kind']; onClose: () => void; onSaved: () => Promise<void>; onDelete: (n: Note) => void }) {
  const [title, setTitle] = useState(note?.title || initialTitle || ''), [content, setContent] = useState(note?.content || initial || ''), [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!content.trim() || !title.trim()) return; setBusy(true); setError('')
    try { await request<Note>(note ? 'PATCH' : 'POST', note ? `/api/notes/${note.id}` : '/api/notes', { title: title.trim(), content, ...(note ? {} : { notebook_id: notebookId, kind: kind || 'manual' }) }); await onSaved() }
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

function SearchDialog({ notebookId, selectedIds, onClose, onOpen }: { notebookId: string; selectedIds: string[]; onClose: () => void; onOpen: (item: SearchHit) => void }) {
  const [query, setQuery] = useState(''), [mode, setMode] = useState<'text' | 'hybrid'>('hybrid')
  const [onlySelected, setOnlySelected] = useState(true), [includeNotes, setIncludeNotes] = useState(true)
  const [includeInsights, setIncludeInsights] = useState(false)
  const [results, setResults] = useState<SearchHit[] | null>(null), [actualMode, setActualMode] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  function clearResults() { setError(''); setActualMode(''); setResults(null) }
  async function search(event: FormEvent) {
    event.preventDefault(); if (!query.trim() || busy) return
    setBusy(true); clearResults()
    try {
      const data = await request<{ results: SearchHit[]; mode: string }>('POST', '/api/search', {
        notebook_id: notebookId, query: query.trim(), mode, include_notes: includeNotes, limit: 20,
        ...(includeInsights ? { include_insights: true } : {}),
        ...(onlySelected ? { source_ids: selectedIds } : {}),
      })
      setResults(data.results); setActualMode(data.mode)
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <Modal title="搜索当前笔记本" subtitle="默认搜索已选资料和本笔记本的笔记，不含洞见；搜索结果不会自动加入对话。" onClose={onClose} wide>
    <div className="modal-body search-dialog">
      <form onSubmit={search}>
        <div className="search-input-row"><Search size={19} /><input autoFocus aria-label="搜索关键词" value={query} onChange={e => setQuery(e.target.value)} placeholder="输入关键词、术语或一个问题…" /><button className="button primary" disabled={busy || !query.trim()}>{busy ? <Spinner /> : '搜索'}</button></div>
        <div className="search-options">
          <label className="check-label"><input type="checkbox" disabled={busy} checked={onlySelected} onChange={e => { setOnlySelected(e.target.checked); clearResults() }} />仅搜索已选资料（{selectedIds.length}）</label>
          <label className="check-label"><input type="checkbox" disabled={busy} checked={includeNotes} onChange={e => { setIncludeNotes(e.target.checked); clearResults() }} />包含笔记</label>
          <label className="check-label"><input type="checkbox" disabled={busy} checked={includeInsights} onChange={e => { setIncludeInsights(e.target.checked); if (e.target.checked) setMode('text'); clearResults() }} />包含洞见（仅文本）</label>
          <label><span className="sr-only">检索方式</span><select disabled={busy} value={mode} onChange={e => { const next = e.target.value as 'text' | 'hybrid'; setMode(next); if (next === 'hybrid') setIncludeInsights(false); clearResults() }}><option value="hybrid">混合检索</option><option value="text">文本检索</option></select></label>
        </div>
        {includeInsights && <p className="form-hint">洞见随资料筛选范围检索，不参与混合检索或对话。</p>}
      </form>
      {error && <ErrorBox>{error}</ErrorBox>}
      {actualMode && searchFallback[actualMode] && <p className="search-fallback">{searchFallback[actualMode]}</p>}
      {actualMode && <p className="search-summary">找到 {results?.length || 0} 条结果<span>{actualMode === 'hybrid' ? '混合检索' : '文本检索'}{includeNotes && actualMode === 'hybrid' && ' · 笔记使用文本匹配'}</span></p>}
      <div className="search-results">{results === null ? <div className="search-empty"><Search size={27} strokeWidth={1.4} /><p>从一个关键词开始，找到原文中的证据。</p></div>
        : !results.length ? <div className="search-empty"><FolderOpen size={27} strokeWidth={1.4} /><h3>没有找到相关结果</h3><p>试试不同的关键词，或扩大本笔记本内的搜索范围。</p></div>
          : results.map(item => <button className="search-result" key={item.id} onClick={() => onOpen(item)}>
            <div><FileText size={15} /><strong>{item.kind === 'insight' ? item.insight_title : item.kind === 'note' ? item.note_title : item.source_title}</strong>
              <span>{item.kind === 'insight' ? '洞见' : item.kind === 'note' ? '笔记' : `资料片段${item.page !== null ? ` · 第 ${item.page} 页` : ''}`}</span></div>
            {item.kind === 'insight' && <div>来源：{item.source_title}</div>}
            <p>{item.content}</p><small>{item.kind === 'insight' ? '打开原洞见' : item.kind === 'note' ? '打开笔记' : '查看原文'}<ChevronRight size={12} /></small>
          </button>)}</div>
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

function ConfirmDialog({ title, description, confirmLabel = '确认删除', action, onClose }: { title: string; description: string; confirmLabel?: string; action: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function confirm() { setBusy(true); try { await action(); onClose() } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) } }
  return <Modal title={title} onClose={onClose} locked={busy}><div className="modal-body"><p className="confirm-description">{description}</p>{error && <ErrorBox>{error}</ErrorBox>}<div className="modal-actions"><span className="flex-spacer" /><button className="button secondary" disabled={busy} onClick={onClose}>取消</button><button className="button destructive" disabled={busy} onClick={() => void confirm()}>{busy ? <Spinner label="处理中" /> : confirmLabel}</button></div></div></Modal>
}
