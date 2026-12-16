import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Archive, ArrowUp, Bell, BookOpen, BookMarked, CheckCircle2, ChevronDown, ChevronRight,
  Circle, Copy, Download, FileText, FolderOpen, Globe, GraduationCap, Layers, Link2, ListChecks, Loader2,
  MessageSquare, Monitor, Moon, Notebook as NotebookIcon, Pencil, Plus, Radio, Search, Settings2, Sparkles,
  Sun, Trash2, Upload, X, AlertCircle, RotateCw, KeyRound, Save,
} from 'lucide-react'
import { BrandSymbol } from './BrandSymbol'
import { ErrorBox, Modal, Spinner } from './Modal'
import { NoteDialog, type NoteDraft } from './NoteDialog'
import { PdfViewer, type PageAnchor } from './PdfViewer'
import { PodcastStudio } from './PodcastStudio'
import { Markdown, citationTag, citationTitle } from './CitationMarkdown'
import { MessageRow } from './MessageRow'
import { errorMessage, nativeBridge, request } from './api'
import { captureEvidenceReturn, restoreEvidenceReturn, type EvidenceReturn } from './evidence-return'
import { EgressBlockedNotice, EgressPolicyPanel, onOpenEgressSettings } from './egress-policy'
import { advanceJob, isPendingJob, jobName, jobStatus } from './job-status'
import { SourceChat } from './SourceChat'
import { EpubReader, chunkChapterQuote, indexEpub, savedChapterQuote, type ChapterQuote } from './EpubReader'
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
import { onStudioJob } from './useStudioTask'
import { ArtifactLibrary } from './ArtifactLibrary'
import { WorkspaceHome } from './WorkspaceHome'
import { ResearchJobDialog } from './DeepResearch'
import { JobNotifications } from './JobNotifications'
import { SourceGuide } from './SourceGuide'
import { notificationArtifact, useJobNotifications } from './useJobNotifications'
import { TableSheet, type SheetCell } from './TableSheet'
import { DataTableEditor } from './DataTableEditor'
import { ComparisonStudio } from './ComparisonStudio'
import { MindMapStudio } from './MindMapStudio'
import { QuizStudio } from './QuizStudio'
import { LearningOverviewStudio } from './LearningOverviewStudio'
import { LearningGoals } from './LearningGoals'
import { LearningMemory } from './LearningMemory'
import { ShortVideoStudio } from './ShortVideoStudio'
import { CinematicVideoStudio } from './CinematicVideoStudio'
import { InfographicStudio } from './InfographicStudio'
import { VisualAnswerStudio } from './VisualAnswerStudio'
import { EmbeddedActivity, overviewActivityItems } from './learning-overviews/EmbeddedActivity'
import { VersionPassage } from './VersionPassage'
import { selectionPrefill, selectionCharRange, SelectionActions, type ReadingSelection, type SelectionAction } from './SelectionActions'
import { SlideEditor } from './SlideEditor'
import { StudySession } from './StudySession'
import { ArtifactEditor } from './ArtifactEditor'
import { DigestPanel, OutboundTools } from './OutboundTools'
import { InteractivePreview } from './InteractivePreview'
import { PortableCopyDialog } from './PortableCopyDialog'
import { ConnectorsDialog } from './ConnectorsDialog'
import type { CellCitation, Citation, ContextPlan, EmbeddingMode, ImportSettings, InsightCitation, Job, JobNotification, Message, Note, NoteCitation, Notebook, Provider, Runtime, SavedCitation, SavedCitationResolution, SearchHit, Session, Source, SourceCitation, SourceContextLevel, SourceDetail, SourceExcerptCitation, SourceInsight, Transformation, Workspace, NoteDetail } from './types'
import { committedAnswer } from './AnswerOutcomeNotice'
import { ChatPreferences, sameChatSettings } from './ChatPreferences'
import type { ChatSettings, EpubChapter } from './types'

import {
  NotebookDialog, LibraryDialog, WebRefreshDialog, WorkspaceBackupDialog, ProviderDialog,
  SourceSnapshot, ReturnToMessage, CellSnapshotDialog, ManagedSourceImage, SourceDialog,
  NoteCitationDialog, SavedCitationDialog, NoteOriginDialog, InsightCitationDialog, TemplateDialog,
  SessionRenameDialog, ConfirmDialog,
} from './AppDialogs'
import { studioCitationLabels, type CellPreview, type SourceReaderFrame, type SourceStudio } from './AppDialogs'

type CitationScope = { notebookId: string; sessionId: string }
// The shape a source reader is opened with. It is a named type so a note modal
// can remember the reader it came from and return there after saving.
type SourceReturn = {
  type: 'source'
  sourceId: string; citation?: SourceCitation; chunkId?: string; insight?: { id: string; notebookId?: string }
  libraryResult?: boolean; returnTo?: EvidenceReturn; scope?: CitationScope
  anchorPhrase?: string; anchorOccurrence?: number; anchorPage?: number
  epubChapter?: EpubChapter; chapterStart?: number; chapterVersionId?: string
  savedExcerpt?: SourceExcerptCitation; savedReturn?: { notebookId: string; noteId: string; citation: SavedCitation }
  // Set when the artifact editor opened this reader. Closing it returns to
  // that editor instead of dropping to the notebook, so there is one path
  // from an artifact unit to its evidence and back.
  artifactReturn?: Extract<ModalState, { type: 'artifact' }>
}
type NoteModal = { type: 'note'; returnToSource?: SourceReturn } & NoteDraft
type ModalState =
  | { type: 'notebook'; notebook?: Notebook }
  | { type: 'import' }
  | { type: 'import-history' }
  | { type: 'workspace-backup' }
  | { type: 'library-form'; action: 'edit' | 'link'; source: Source }
  | { type: 'web-refresh'; source: Source }
  | { type: 'message-citation'; scope: CitationScope; messageId: string; citation: SourceCitation; returnTo?: EvidenceReturn; resolution?: SavedCitationResolution; error?: string }
  | { type: 'provider' }
  | NoteModal
  | { type: 'note-origin'; noteId: string }
  | { type: 'saved-citation'; noteId: string; label: number; citation: SavedCitation }
  | { type: 'search-note'; target: SearchNoteTarget }
  | { type: 'note-citation'; citation: NoteCitation }
  | { type: 'insight-citation'; citation: InsightCitation; notebookId: string }
  | SourceReturn
  | { type: 'search' }
  | { type: 'template' }
  | { type: 'session-rename'; session: Session }
  | { type: 'podcast'; episodeId?: string; timelineId?: string }
  | { type: 'research-job'; jobId: string }
  | { type: 'task-center'; jobId?: string; fromNotification?: boolean }
  | { type: 'job-notifications' }
  | { type: 'connectors' }
  | { type: 'outbound-tools' }
  | { type: 'digest'; notebookId: string }
  | { type: 'artifact'; artifactId?: string; notebookId?: string; revisionId?: string; notificationId?: string }
  | { type: 'portable-copy'; notebookId?: string }
  | { type: 'slides'; deckId?: string; videoId?: string }
  | { type: 'data-table'; notebookId: string; tableId?: string }
  | { type: 'interactive-artifact'; notebookId: string; artifactId: string }
  | { type: 'comparison'; notebookId: string }
  | { type: 'mind-map'; notebookId: string; mapId?: string }
  | { type: 'quiz'; notebookId: string; quizId?: string }
  | { type: 'learning-overview'; notebookId: string; overviewId?: string; chapterId?: string }
  | { type: 'learning-memory'; notebookId: string }
  | { type: 'short-video'; notebookId: string; videoId?: string; deck?: { id: string; sourceId: string; pages: { id: string; position: number }[] } }
  | { type: 'cinematic-video'; notebookId: string; videoId?: string }
  | { type: 'infographic'; notebookId: string; infographicId?: string }
  | { type: 'visual-answer'; notebookId: string; source?: SourceDetail; answerId?: string; page?: number }
  | { type: 'study'; deckId?: string }
  | { type: 'confirm'; title: string; description: string; confirmLabel?: string; danger?: boolean; action: () => Promise<void> }
  | null
type Toast = { message: string; error?: boolean }
const formatDate = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(new Date(value))

const noteKind = { manual: '我的笔记', answer: '对话摘录', transformation: '分析成果' }
// R3-T19: the nine seeded templates are collapsed behind a disclosure and
// named by what they help the reader do; user-created templates keep their
// own title and stay in the visible list.
const builtInTemplateNames = new Set([
  '摘要', '学习指南', '跨资料比较',
  'Analyze Paper', 'Key Insights', 'Dense Summary', 'Reflection Questions', 'Table of Contents', 'Simple Summary',
])
const templateUseLabels: Record<string, string> = {
  '摘要': '资料要点速览',
  '学习指南': '复习与自测指南',
  '跨资料比较': '多份资料对照',
  'Analyze Paper': '论文结构与局限',
  'Key Insights': '可复用要点',
  'Dense Summary': '浓缩事实与限制',
  'Reflection Questions': '追问与下一步',
  'Table of Contents': '按原文梳理结构',
  'Simple Summary': '简短概括',
}
function isBuiltInTemplate(template: Transformation) {
  return template.id.startsWith('builtin-') || builtInTemplateNames.has(template.name) || builtInTemplateNames.has(template.title)
}
function templateUseLabel(template: Transformation) {
  return templateUseLabels[template.title] ?? template.title
}
const contextLabel: Record<SourceContextLevel, string> = { excluded: '排除', insights: '仅洞见', full: '全文' }
type SourceContext = Record<string, SourceContextLevel>
const inlineSourceReader: SourceReaderFrame = (title, subtitle, content) => <section aria-label={title}>
  <header className="modal-heading"><div><h3>{title}</h3><p>{subtitle}</p></div></header>
  {content}
</section>

function resolvedSource(citation: SourceCitation, result: SavedCitationResolution): Extract<ModalState, { type: 'source' }> | null {
  if (!result.open_current || !result.source_id || result.source_id !== citation.source_id ||
      !result.chunk_id || result.chunk_id !== citation.chunk_id) return null
  const locator = result.verified_original && result.locator?.exact ? result.locator : undefined
  return { type: 'source', sourceId: result.source_id, chunkId: result.chunk_id, citation,
    anchorPhrase: locator?.phrase ?? undefined, anchorOccurrence: locator?.occurrence ?? undefined,
    anchorPage: locator?.page ?? undefined, epubChapter: result.epub_chapter,
    chapterStart: result.source_start_char, chapterVersionId: result.current_version_id }
}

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


function SourceGlyph({ kind, size = 17 }: { kind: Source['kind']; size?: number }) {
  return kind === 'web' ? <Globe size={size} /> : <FileText size={size} />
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
  const notebooksRef = useRef(notebooks)
  notebooksRef.current = notebooks
  const [activeId, setActiveId] = useState<string | null>(null)
  const [library, setLibrary] = useState<{ kind: 'sources'; target?: string } | { kind: 'search' } | null>(null)
  const [libraryRevision, setLibraryRevision] = useState(0)
  const activeRef = useRef<string | null>(null)
  activeRef.current = activeId
  const visibleNotebookRef = useRef<string | null>(null)
  visibleNotebookRef.current = library ? null : activeId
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
  const notifications = useJobNotifications(!booting && !fatal)
  const notificationsRef = useRef(notifications.data.notifications)
  notificationsRef.current = notifications.data.notifications
  const { markRead } = notifications
  const [desktopJobId, setDesktopJobId] = useState<string | null>(null)
  const notificationStatusId = useId()
  const artifactModalRef = useRef<Extract<ModalState, { type: 'artifact' }> | null>(null)
  artifactModalRef.current = modal?.type === 'artifact' ? modal : null
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [workspaceError, setWorkspaceError] = useState('')
  const [workspaceReload, setWorkspaceReload] = useState(0)
  // Remember which artifact the reader opened last so the workspace can offer
  // "继续上次阅读" before the template list.
  useEffect(() => {
    if (modal?.type !== 'artifact' || !modal.artifactId) return
    const notebookId = modal.notebookId ?? activeId
    if (!notebookId) return
    try { localStorage.setItem(`on-last-reading:${notebookId}`, modal.artifactId) } catch { /* ignore */ }
  }, [modal, activeId])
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
  const preferenceWrites = useRef(new Set<string>())
  const [savingPreferences, setSavingPreferences] = useState<ReadonlySet<string>>(() => new Set())
  const [chatError, setChatError] = useState('')
  const [transforming, setTransforming] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const threadEnd = useRef<HTMLDivElement>(null)
  const threadRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const focusDraftIn = useRef<string | null>(null)
  // R3-T30: the element that had focus before the current modal opened. A
  // dialog with an autoFocus field moves focus before Modal can remember its
  // trigger, so the trigger is remembered here on the last focus outside a
  // dialog and restored after the modal closes if nothing else claimed focus.
  const lastOutsideFocus = useRef<HTMLElement | null>(null)
  const sessionRequest = useRef(0)
  const sessionRef = useRef<string | null>(null)
  sessionRef.current = sessionId
  const notify = useCallback((message: string, error = false) => setToast({ message, error }), [])
  const showNotifications = useCallback(() => setModal({ type: 'job-notifications' }), [])

  const openNotification = useCallback((notification: JobNotification) => {
    const target = notificationArtifact(notification)
    if (!target) {
      setModal({ type: 'task-center', jobId: notification.job_id, fromNotification: true })
      return
    }
    const notebook = notebooksRef.current.find(item => item.id === target.notebookId)
    if (notebook) {
      setShowArchived(notebook.archived)
      setLibrary(null)
      setActiveId(target.notebookId)
    }
    setModal({ type: 'artifact', ...target, notificationId: notification.job_id })
  }, [])

  const openedArtifactRevision = useCallback((artifactId: string, revisionId: string) => {
    const current = artifactModalRef.current
    const notebook = current?.notebookId ?? activeRef.current
    if (!current || !notebook || (current.artifactId && current.artifactId !== artifactId)) return
    if (current.notificationId && current.revisionId === revisionId) {
      if (!notificationsRef.current.find(item => item.job_id === current.notificationId)?.read_at) markRead(current.notificationId)
      return
    }
    for (const notification of notificationsRef.current) {
      const target = notificationArtifact(notification)
      if (notification.read_at === null && target?.notebookId === notebook
        && target.artifactId === artifactId && target.revisionId === revisionId) markRead(notification.job_id)
    }
  }, [markRead])

  useEffect(() => window.notebook?.onDesktopNotificationOpen?.(setDesktopJobId), [])
  useEffect(() => {
    if (!desktopJobId || booting || fatal) return
    let current = true
    async function open() {
      try {
        const known = notificationsRef.current.find(item => item.job_id === desktopJobId)
        if (known) { openNotification(known); return }
        const job = await request<Job>('GET', `/api/jobs/${desktopJobId}`)
        if (!current || job.id !== desktopJobId) return
        if (job.status === 'queued' || job.status === 'running') {
          setModal({ type: 'task-center', jobId: job.id, fromNotification: true })
          return
        }
        openNotification({
          job_id: job.id, kind: job.kind, status: job.status, notebook_id: job.notebook_id,
          updated_at: job.updated_at, read_at: null, error: job.error,
          result: job.result?.artifact_id && job.result.revision_id
            ? { artifact_id: job.result.artifact_id, revision_id: job.result.revision_id } : null,
        })
      } catch (error) {
        if (current) { showNotifications(); notify(errorMessage(error), true) }
      } finally { if (current) setDesktopJobId(pending => pending === desktopJobId ? null : pending) }
    }
    void open()
    return () => { current = false }
  }, [desktopJobId, booting, fatal, openNotification, showNotifications, notify])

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
  async function saveChatSettings(notebookId: string, settings: ChatSettings | null) {
    if (preferenceWrites.current.has(notebookId)) throw new Error('正在保存这个笔记本的回答偏好。')
    preferenceWrites.current.add(notebookId)
    setSavingPreferences(new Set(preferenceWrites.current))
    const matches = (book: Notebook) => settings === null ? book.chat_settings == null : sameChatSettings(book.chat_settings, settings)
    try {
      let saved: Notebook
      try { saved = await request<Notebook>('PATCH', `/api/notebooks/${notebookId}`, { chat_settings: settings }) }
      catch (cause) {
        // A lost acknowledgement can follow a committed write. Re-read rather
        // than replaying a request that could overwrite a newer preference.
        const notebooks = await request<Notebook[]>('GET', '/api/notebooks').catch(() => [])
        const confirmed = notebooks.find(book => book.id === notebookId && matches(book))
        if (!confirmed) throw cause
        saved = confirmed
      }
      if (saved.id !== notebookId || !matches(saved)) throw new Error('当前保存的回答偏好与所选设置不同，请重新读取笔记本。')
      localWorkspaceChange.current++
      const apply = (notebook: Notebook) => notebook.id === notebookId
        ? { ...notebook, chat_settings: saved.chat_settings, updated_at: saved.updated_at } : notebook
      setNotebooks(current => current.map(apply))
      setWorkspace(current => current?.notebook.id === notebookId ? { ...current, notebook: apply(current.notebook) } : current)
    } finally {
      preferenceWrites.current.delete(notebookId)
      setSavingPreferences(new Set(preferenceWrites.current))
    }
  }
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

  const recordNote = useCallback((note: Note, deleted = false) => {
    if (activeRef.current !== note.notebook_id) return
    localWorkspaceChange.current++
    setWorkspace(current => {
      if (current?.notebook.id !== note.notebook_id) return current
      const notes = current.notes.filter(item => item.id !== note.id)
      if (!deleted) notes.unshift(note)
      return { ...current, notebook: { ...current.notebook, note_count: notes.length }, notes }
    })
    if (deleted) setSelectedNotes(current => {
      const next = new Set(current)
      next.delete(note.id)
      return next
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

  useEffect(() => onStudioJob(job => {
    recordJob(job)
    if (job.notebook_id && activeRef.current === job.notebook_id && !isPendingJob(job)) {
      void refreshWorkspace(job.notebook_id).catch(() => {})
    }
  }), [recordJob, refreshWorkspace])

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

  function studioChanged(notebookId: string, name: string) {
    if (activeRef.current !== notebookId) return
    localWorkspaceChange.current++
    void refreshWorkspace(notebookId).catch(() => {
      if (activeRef.current === notebookId) notify(`${name}已保存，重新打开笔记本可刷新列表。`, true)
    })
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
    } else if (activeId) {
      setModal({ type: 'message-citation', scope: { notebookId: activeId, sessionId: message.session_id },
        messageId: message.id, citation, returnTo })
    }
  }

  const scope = modal && 'scope' in modal ? modal.scope : undefined
  const scopeChanged = Boolean(scope && (scope.notebookId !== activeId || scope.sessionId !== sessionId || library))
    || Boolean((modal?.type === 'data-table' || modal?.type === 'mind-map' || modal?.type === 'quiz') &&
      (modal.notebookId !== activeId || library))
  useEffect(() => {
    if (scopeChanged) {
      setModal(current => current === modal ? null : current)
      return
    }
    if (modal?.type !== 'message-citation' || modal.resolution || modal.error) return
    let pending = true
    const { scope, messageId, citation, returnTo } = modal
    function finish(next: ModalState) {
      if (pending && activeRef.current === scope.notebookId && sessionRef.current === scope.sessionId) {
        setModal(current => current === modal ? next : current)
      }
    }
    request<SavedCitationResolution>('GET', `/api/notebooks/${scope.notebookId}/messages/${messageId}/citations/${citation.label}/resolve`)
      .then(resolution => {
        const reader = resolvedSource(citation, resolution)
        finish(reader ? { ...reader, scope, returnTo } : { ...modal, resolution })
      })
      .catch(cause => finish({ ...modal, error: errorMessage(cause) }))
    return () => { pending = false }
  }, [modal, scopeChanged])

  // Modal cleanup restores its trigger's focus. Place the caret after that cleanup,
  // and only in the notebook where the user asked this follow-up.
  useEffect(() => {
    const notebookId = focusDraftIn.current
    if (!notebookId) return
    focusDraftIn.current = null
    const input = composerRef.current
    if (!modal && !library && notebookId === activeId && input && !input.disabled) {
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    }
  }, [activeId, library, modal])

  useEffect(() => {
    const remember = (event: FocusEvent) => {
      const target = event.target
      if (target instanceof HTMLElement && target !== document.body && !target.closest('[role="dialog"]')) {
        lastOutsideFocus.current = target
      }
    }
    document.addEventListener('focusin', remember)
    return () => document.removeEventListener('focusin', remember)
  }, [])

  useEffect(() => {
    if (modal || library) return
    const target = lastOutsideFocus.current
    if (target?.isConnected && document.activeElement === document.body) target.focus()
  }, [modal, library])

  function returnFromEvidence(target?: EvidenceReturn) {
    // Restore before the inspector unmounts: the conversation keeps its layout
    // under an overlay, and a deferred restore would race the next frame.
    if (target) {
      const { anchored, draft: unsent } = restoreEvidenceReturn(target, threadRef.current, sessionRef.current)
      if (unsent !== null) setDraft(unsent)
      if (anchored || unsent !== null) composerRef.current?.focus({ preventScroll: true })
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
    if (!question || !notebookId || workspace?.notebook.id !== notebookId || isSending || preferenceWrites.current.has(notebookId) || !hasSelection || !providerId) return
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
      noteCommitted(note, '分析已完成，并保存为笔记。')
      // Completion must never replace another editor or its unsaved draft.
      if (visibleNotebookRef.current === notebookId) setModal(current => current ?? { type: 'note', note })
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
  // G03: the copy is a new notebook in this workspace, with new IDs; the
  // clues that make the manifest honest are checked again on import.
  async function copiedNotebook(notebook: { id: string; name: string }) {
    try {
      setNotebooks(await request<Notebook[]>('GET', '/api/notebooks'))
      setActiveId(notebook.id)
      setLibrary(null)
      setModal(null)
      notify(`已复制为「${notebook.name}」。两份各自编辑，互不影响。`)
    } catch (error) { notify(errorMessage(error), true) }
  }
  async function copyMessage(message: Message) {
    try { await navigator.clipboard.writeText(committedAnswer(message.content, message.citations.length, message.answer_outcome)); setCopiedId(message.id); setTimeout(() => setCopiedId(null), 1800) }
    catch { notify('未能访问剪贴板，请手动选择并复制文字。', true) }
  }
  function answerToNote(message: Message) {
    // Saving from a committed answer goes through the structured route, so the
    // original answer and its citations are stored as snapshots instead of being
    // flattened into a text appendix that could later be mistaken for evidence.
    setModal({ type: 'note', initial: committedAnswer(message.content, message.citations.length, message.answer_outcome), title: '对话摘录', kind: 'answer', originMessageId: message.id })
  }

  /// One place decides where a server-verified saved citation opens, so the
  /// note-origin dialog and the citation dialog cannot disagree.
  function openResolvedCitation(noteId: string, citation: SavedCitation, resolved: SavedCitationResolution) {
    const savedReturn = activeId ? { notebookId: activeId, noteId, citation } : undefined
    if (citation.kind === 'source_excerpt') {
      if (savedReturn && citation.source_id && resolved.open_current && resolved.source_id === citation.source_id && resolved.epub_chapter) {
        setModal({ type: 'source', sourceId: citation.source_id, savedExcerpt: citation, epubChapter: resolved.epub_chapter, savedReturn })
      }
      return
    }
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
    // T08-B. When the server proved where the cited words sit on the page, the
    // reader is handed that phrase and occurrence and asks the anchor endpoint
    // itself: an in-page box is never taken from the client's guess.
    const reader = resolvedSource(citation, resolved)
    if (reader) setModal({ ...reader, savedReturn: reader.epubChapter ? savedReturn : undefined })
  }

  const libraryTarget = library?.kind === 'sources' ? library.target : undefined
  function noteCommitted(note: Note, message: string, deleted = false) {
    recordNote(note, deleted)
    setLibraryRevision(value => value + 1)
    notify(message)
    // A refresh is a separate read. A failed GET cannot make a committed
    // create available for replay or leave a restored note stale in the list.
    if (activeRef.current === note.notebook_id) void refreshWorkspace(note.notebook_id).catch(() => {
      if (activeRef.current === note.notebook_id) notify(`${message} 工作区刷新失败，重新打开笔记本可刷新列表。`, true)
    })
  }
  function renderNote(notebookId: string, fields: NoteModal) {
    return <NoteDialog key={`${notebookId}:${fields.note?.id ?? fields.originMessageId ?? (fields.selection ? `selection:${fields.selection.source_id}:${fields.selection.source_start_char ?? fields.selection.page ?? 'x'}` : 'draft')}`}
      notebookId={notebookId} draft={fields} onClose={closeModal}
      onInvalidate={() => refreshWorkspace(notebookId)}
      onCommitted={(note, action) => {
        // A note saved from a passage returns to the reader it was selected in.
        if (action === 'save') setModal(current => current === modal ? fields.returnToSource ?? null : current)
        noteCommitted(note, action === 'save' ? '笔记已保存。' : '已恢复并保存为新版本。')
      }}
      onDelete={note => setModal({ type: 'confirm', title: '删除这条笔记？', description: `“${note.title}”将永久删除。`, action: async () => {
        await request('DELETE', `/api/notes/${note.id}`, { base_revision_id: note.current_revision_id })
        noteCommitted(note, '笔记已删除。', true)
      } })} />
  }
  const visibleNotebooks = notebooks.filter(n => n.archived === showArchived)
  const artifactNotebookId = modal?.type === 'artifact' ? modal.notebookId ?? activeId : null
  const unreadArtifacts = new Set<string>()
  for (const item of notifications.data.notifications) {
    const target = notificationArtifact(item)
    if (item.read_at === null && target && target.notebookId === activeId) unreadArtifacts.add(target.artifactId)
  }
  function draftStudioQuestion(notebookId: string, question: string) {
    if (isSending || activeRef.current !== notebookId || !question.trim()) return
    focusDraftIn.current = notebookId
    setDraft(previous => previous ? `${previous}\n${question}` : question)
    closeModal()
  }

  function renderStudioSource(studio: SourceStudio, notebookId: string, citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void, renderFrame?: SourceReaderFrame) {
    if (workspace?.notebook.id !== notebookId || activeRef.current !== notebookId) return null
    const reader = resolvedSource(citation, resolution)
    if (!reader) {
      const snapshot = <div className="modal-body"><SourceSnapshot citation={citation} label={studioCitationLabels[studio]} /><p className="form-hint">当前笔记本中没有可核对的原文。</p>
        <button type="button" className="button secondary" onClick={onReturn}>返回{studio}</button></div>
      return renderFrame ? renderFrame(citation.source_title, '资料引用快照', snapshot)
        : <Modal title={citation.source_title} subtitle="资料引用快照" onClose={onReturn} wide>{snapshot}</Modal>
    }
    return <SourceDialog key={`${reader.sourceId}:${reader.chunkId}`} sourceId={reader.sourceId} chunkId={reader.chunkId}
      citation={citation} anchorPhrase={reader.anchorPhrase} anchorOccurrence={reader.anchorOccurrence} anchorPage={reader.anchorPage} epubChapter={reader.epubChapter}
      notebookId={notebookId} citationNotebookId={notebookId} sourceStudio={studio} onClose={onReturn} renderFrame={renderFrame}
      providers={providers} templates={templates} insightJob={workspace.jobs.find(job => job.kind === 'insight' && job.source_id === reader.sourceId)}
      onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={recordNote} />
  }

  const builtinTemplates = templates.filter(isBuiltInTemplate)
  const customTemplates = templates.filter(template => !isBuiltInTemplate(template))
  function templateCard(template: Transformation, index: number) {
    const model = templateProvider(template, providers)
    return <button className={`transformation-card tone-${index % 3}`} key={template.id} disabled={Boolean(transforming) || !fullSourceIds.length} onClick={() => void runTransformation(template)} title={model ? `使用 ${model.name} · ${model.chat_model}，结果保存为笔记` : '无可用模型'}>
      <span className="transformation-icon">{transforming === template.id ? <Loader2 size={20} className="spin" /> : index % 3 === 0 ? <BookOpen size={20} /> : index % 3 === 1 ? <Layers size={20} /> : <ListChecks size={20} />}</span>
      <span><strong>{templateUseLabel(template)}</strong><small>{transforming === template.id ? '正在分析所选资料…' : template.description || '使用此分析模板'}</small></span><ChevronRight size={14} />
    </button>
  }

  return <div className="app-shell">
    <aside className="sidebar" aria-label="笔记本导航">
      <div className="brand"><div className="brand-symbol"><BrandSymbol size={23} /></div><div className="brand-text"><strong>Open Notebook</strong><span>你的个人研究空间</span></div></div>
      <button className="new-notebook" aria-label="新建笔记本" title="新建笔记本" onClick={() => setModal({ type: 'notebook' })} disabled={Boolean(fatal) || booting}><Plus size={17} /><span>新建笔记本</span></button>
      <button className={`sidebar-action library-nav ${library?.kind === 'sources' ? 'active' : ''}`} aria-label="打开全局资料库" aria-current={library?.kind === 'sources' ? 'page' : undefined} onClick={() => setLibrary({ kind: 'sources' })} disabled={Boolean(fatal) || booting}><FolderOpen size={17} /><span>全局资料库</span></button>
      <button className={`sidebar-action ${library?.kind === 'search' ? 'active' : ''}`} aria-label="全库搜索" title="全库搜索" aria-current={library?.kind === 'search' ? 'page' : undefined} onClick={() => setLibrary({ kind: 'search' })} disabled={Boolean(fatal) || booting}><Search size={17} /><span>全库搜索</span></button>
      <div className="nav-section-heading"><span>{showArchived ? '已归档' : '我的笔记本'}</span><span>{visibleNotebooks.length}</span></div>
      <nav className="notebook-nav" onKeyDown={event => {
        // R3-T30/T31: ArrowUp/ArrowDown walk the notebook list without leaving
        // the focused item, so a keyboard user can switch notebooks directly.
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.notebook-nav-item'))
        const index = items.indexOf(document.activeElement as HTMLElement)
        if (index === -1) return
        event.preventDefault()
        const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1)
        items[next]?.focus()
      }}>{visibleNotebooks.map(notebook => <button key={notebook.id} title={notebook.name} aria-label={`打开笔记本 ${notebook.name}`} className={`notebook-nav-item ${!library && notebook.id === activeId ? 'active' : ''}`} onClick={() => { setActiveId(notebook.id); setLibrary(null) }} aria-current={!library && notebook.id === activeId ? 'page' : undefined}>
        <NotebookIcon size={17} /><span>{notebook.name}</span><small>{notebook.source_count}</small>
      </button>)}{!visibleNotebooks.length && !booting && <p className="sidebar-empty">{showArchived ? '还没有归档笔记本' : '从一个研究主题开始'}</p>}</nav>
      <div className="sidebar-bottom">
        <button className={`sidebar-action ${showArchived ? 'active' : ''}`} aria-label={showArchived ? '返回我的笔记本' : '已归档'} title={showArchived ? '返回我的笔记本' : '已归档'} onClick={() => setShowArchived(v => !v)}><Archive size={17} /><span>{showArchived ? '返回我的笔记本' : '已归档'}</span></button>
        <button className="sidebar-action" aria-label="导入笔记本" title="导入笔记本" onClick={() => void importNotebook()} disabled={Boolean(fatal) || booting}><Upload size={17} /><span aria-hidden="true">导入笔记本</span></button>
        <button className="sidebar-action" aria-label="工作区备份" title="工作区备份" onClick={() => setModal({ type: 'workspace-backup' })} disabled={booting}><Save size={17} /><span>工作区备份</span></button>
        <button className="sidebar-action" aria-label="管理分析模板" title="管理分析模板" onClick={() => setModal({ type: 'template' })} disabled={Boolean(fatal) || booting}><ListChecks size={17} /><span>管理分析模板</span></button>
        <button className="sidebar-action" aria-label="播客提纲" title="播客提纲" onClick={() => setModal({ type: 'podcast' })} disabled={Boolean(fatal) || booting || !activeId}><Radio size={17} /><span>播客提纲</span></button>
        <button className="sidebar-action" aria-label="模型与设置" title="模型与设置" onClick={() => setModal({ type: 'provider' })} disabled={Boolean(fatal) || booting}><Settings2 size={17} /><span>模型与设置</span>{providers.length > 0 && <span className="tiny-status" />}</button>
        <button className="sidebar-action" aria-label="导入记录" title="导入记录" onClick={() => setModal({ type: 'import-history' })} disabled={Boolean(fatal) || booting}><ListChecks size={17} /><span>导入记录</span>{importActivity.jobs.some(isPendingJob) && <span className="tiny-status" />}</button>
        <button className="sidebar-action" aria-label="连接应用" title="连接应用与权限" onClick={() => setModal({ type: 'connectors' })} disabled={Boolean(fatal) || booting}><KeyRound size={17} /><span>连接应用</span></button>
        <button className="sidebar-action" aria-label="外部工具" title="外部工具授权与调用审计" onClick={() => setModal({ type: 'outbound-tools' })} disabled={Boolean(fatal) || booting || !activeId}><Link2 size={17} /><span>外部工具</span></button>
        <button className="sidebar-action" aria-label="任务中心" title="任务中心" onClick={() => setModal({ type: 'task-center' })} disabled={Boolean(fatal) || booting}><RotateCw size={17} /><span>任务中心</span></button>
        <button className="sidebar-action" aria-label="任务通知" aria-describedby={notificationStatusId}
          onClick={showNotifications} disabled={Boolean(fatal) || booting}>
          <Bell size={17} aria-hidden="true" /><span>任务通知</span>
          {notifications.data.unread_count > 0 && <small className="notification-badge" data-testid="task-notification-badge" aria-hidden="true">
            {notifications.data.unread_count > 99 ? '99+' : notifications.data.unread_count}
          </small>}
        </button>
        <span className="sr-only" id={notificationStatusId} role="status" aria-label="任务通知状态">
          {notifications.loaded ? `${notifications.data.unread_count} 条未读任务通知`
            : (fatal || notifications.error) ? '暂时无法读取任务通知' : '正在读取任务通知'}
        </span>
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
                  <header className="workspace-header"><div className="notebook-heading"><div className="breadcrumb"><BookMarked size={13} />我的研究空间<ChevronRight size={12} /><span>笔记本</span></div><button className="notebook-title-button" aria-label={`编辑笔记本设置：${workspace.notebook.name}`} onClick={() => setModal({ type: 'notebook', notebook: workspace.notebook })}><h1>{workspace.notebook.name}</h1><Pencil size={14} /></button><p>{workspace.notebook.description || '收集资料，提出问题，留下自己的发现。'}</p></div><div className="header-actions"><button className="button secondary compact" onClick={() => setModal({ type: 'search' })}><Search size={15} /><span>搜索资料</span><kbd>⌘ K</kbd></button><button className="button secondary compact" aria-label="学习记忆" onClick={() => setModal({ type: 'learning-memory', notebookId: activeId })}><GraduationCap size={15} /><span>学习记忆</span></button><button className="button secondary compact" onClick={() => setModal({ type: 'portable-copy', notebookId: activeId })}><Copy size={15} /><span>复制清单</span></button><button className="icon-button export-button" title="导出笔记本" aria-label="导出笔记本" onClick={() => void exportNotebook()}><Download size={18} /></button></div></header>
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
                        </div> : <div className="messages">{messages.map(message =>
                          <MessageRow key={message.id} message={message} plan={turnPlans[message.id]} copied={copiedId === message.id}
                            onCitation={onCitation} onSave={answerToNote} onCopy={copyMessage} />)}
                          {localPending && <><article className="message user"><div className="message-avatar">我</div><div className="message-body"><div className="message-author">你</div><p className="pending-question">{localPending.question}</p></div></article><article className="message assistant pending"><div className="message-avatar"><Sparkles size={15} /></div><div className="message-body"><div className="message-author">研究助手 · 未保存</div><LivePreview turn={localPending} /></div></article></>}
                        </div>}
                        <div ref={threadEnd} />
                      </div>
                      <div className="composer-area">{chatError && <ErrorBox>{chatError}</ErrorBox>}
                        <EgressBlockedNotice error={chatError} />
                        <ChatPreferences key={workspace.notebook.id} notebook={workspace.notebook} disabled={isSending}
                          saving={savingPreferences.has(workspace.notebook.id)} onSave={settings => saveChatSettings(workspace.notebook.id, settings)} />
                        <form className="composer" onSubmit={sendMessage}><textarea ref={composerRef} aria-label="向资料提问" placeholder={!hasEvidence ? '添加资料或笔记后，开始你的第一问…' : !hasSelection ? '先设置需要参考的资料或笔记…' : '向选定的资料或笔记提问…'} value={draft} onChange={e => setDraft(e.target.value)} rows={3} disabled={isSending} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendMessage() } }} />
                          <div className="composer-toolbar"><span className="context-count"><span className="status-dot" />{selected.length} 份资料 · {selectedNotes.size} 条笔记</span>
                            <label className="mode-select"><span className="sr-only">回答方式</span><select value={chatMode} onChange={e => setChatMode(e.target.value as 'retrieval' | 'context')} disabled={isSending}><option value="context">直接使用上下文</option><option value="retrieval">检索所选范围</option></select><ChevronDown size={11} /></label>
                            {localPending && <button className="button secondary chat-stop" type="button" disabled={!canStopTurn(localPending)} onClick={stopChat}>停止回答</button>}
                            <button className="send-button" type="submit" aria-label="发送问题" title={!providerId ? '先配置对话模型' : !hasSelection ? '先选择资料或笔记' : '发送问题'} disabled={isSending || savingPreferences.has(workspace.notebook.id) || !draft.trim() || !hasSelection || !providerId}>{isSending ? <Loader2 size={18} className="spin" /> : <ArrowUp size={19} />}</button>
                          </div>
                        </form>
                        <div className="composer-meta">{providers.length > 0 ? <label className="model-select"><Circle size={7} fill="currentColor" /><span className="sr-only">对话模型</span><select aria-label="对话模型" value={providerId} onChange={e => setProviderId(e.target.value)} disabled={isSending}>{providers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.chat_model}</option>)}</select><ChevronDown size={11} /></label> : <button className="connect-model" onClick={() => setModal({ type: 'provider' })}><Settings2 size={13} />连接一个模型，开始对话</button>}<span>回答请以原始资料为准</span></div>
                      </div>
                    </section>

                    <section className="studio-pane pane" aria-label="工作室">
                      <div className="pane-heading"><h2>工作室</h2><span className="studio-badge">把发现留下来</span></div>
                      <div className="studio-scroll">
                        <WorkspaceHome workspace={workspace} onOpen={target => setModal(target as typeof modal)} />
                        <ArtifactLibrary key={workspace.notebook.id} workspace={workspace} unread={unreadArtifacts}
                          onOpen={target => setModal(target)} onRefresh={() => refreshWorkspace(workspace.notebook.id)} />
                        <div className="studio-section-title"><span>按需分析</span><button className="text-button small-text" onClick={() => setModal({ type: 'template' })}>管理模板</button></div>
                        {customTemplates.length > 0 && <div className="transformation-list" data-testid="custom-templates">
                          {customTemplates.map((template, index) => templateCard(template, index))}
                        </div>}
                        <details className="template-disclosure" data-testid="template-disclosure">
                          <summary style={{ cursor: 'pointer', minHeight: 28, fontSize: 11, color: 'var(--green-dark)' }}>
                            完整分析模板（{builtinTemplates.length} 个，展开查看）
                          </summary>
                          <div className="transformation-list" style={{ marginTop: 8 }}>
                            {builtinTemplates.map((template, index) => templateCard(template, index))}
                          </div>
                        </details>
                        {!templates.length && <p className="muted small-text">创建一个模板，复用你的分析方法。</p>}
                        <div className="studio-section-title"><span>资料清单</span><button type="button" className="text-button small-text" onClick={() => setModal({ type: 'digest', notebookId: workspace.notebook.id })}>查看与生成</button></div>
                        <p className="form-hint">最新一次发布的来源与规模只存在本机；打开时读取已保存的结果。</p>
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
    {modal?.type === 'job-notifications' && <Modal title="任务通知" onClose={closeModal} wide>
      <div className="modal-body"><JobNotifications feed={notifications} notebooks={notebooks} onOpen={openNotification} /></div>
    </Modal>}
    {modal?.type === 'connectors' && <Modal title="连接应用与权限" subtitle="给外部只读工具按笔记本授权，并查看每一次调用。" onClose={closeModal} wide>
      <div className="modal-body"><ConnectorsDialog notebooks={notebooks} /></div>
    </Modal>}
    {modal?.type === 'outbound-tools' && activeId && <Modal title="外部工具" subtitle="声明、按工作区授权、预览与执行；执行器为进程内模拟，每次调用都会留下审计。" onClose={closeModal} wide>
      <div className="modal-body"><OutboundTools key={activeId} notebookId={activeId} onChanged={() => { void refreshWorkspace() }} /></div>
    </Modal>}
    {modal?.type === 'digest' && <Modal title="资料清单" subtitle="启动本机的确定性清单任务，并读取最新一次发布的来源与规模。" onClose={closeModal}>
      <div className="modal-body"><DigestPanel key={modal.notebookId} notebookId={modal.notebookId} /></div>
    </Modal>}
    {modal?.type === 'learning-memory' && <Modal title="学习记忆" subtitle="仅在明确启用后使用；关闭时不会记录，也不会发送记忆。" onClose={closeModal}>
      <LearningMemory key={modal.notebookId} notebookId={modal.notebookId} />
    </Modal>}
    {modal?.type === 'task-center' && <Modal title="任务中心" subtitle="查看步骤回执、远程状态与断点恢复。"
      onClose={modal.fromNotification ? showNotifications : closeModal} wide>
      <div className="modal-body"><TaskCenter key={modal.jobId ?? 'jobs'} initialJobId={modal.jobId}
        onClose={modal.fromNotification ? showNotifications : closeModal}
        onOpenResult={({ notebookId, target }) => {
          const notebook = notebooks.find(item => item.id === notebookId)
          if (!notebook) { notify('找不到该任务所属的笔记本。', true); return }
          setShowArchived(notebook.archived)
          setLibrary(null)
          setActiveId(notebookId)
          if (activeId === notebookId) void refreshWorkspace(notebookId).catch(() => notify('成果库未刷新，请稍后重试。', true))
          setModal(target)
        }}
        onChanged={() => { void refreshWorkspace(); void notifications.refresh() }} /></div>
    </Modal>}
    {modal?.type === 'portable-copy' && (modal.notebookId ?? activeId) && <Modal title="可复制清单" subtitle="预览将携带的内容，再复制成一本新笔记本。" onClose={closeModal}>
      <div className="modal-body"><PortableCopyDialog key={modal.notebookId ?? activeId} notebookId={(modal.notebookId ?? activeId) as string} onCopied={notebook => void copiedNotebook(notebook)} /></div>
    </Modal>}
    {modal?.type === 'artifact' && artifactNotebookId && <Modal title="结构化作品" subtitle="逐节修订、版本回溯与证据复核。"
      onClose={modal.notificationId ? showNotifications : closeModal} wide>
      <div className="modal-body"><ArtifactEditor
        key={`${artifactNotebookId}:${modal.artifactId ?? 'new'}:${modal.revisionId ?? 'current'}`}
        notebookId={artifactNotebookId} providers={providers}
        sources={workspace?.notebook.id === artifactNotebookId ? workspace.sources : []}
        presetSourceIds={fullSourceIds}
        initialArtifactId={modal.artifactId}
        initialRevisionId={modal.revisionId} onOpenedRevision={openedArtifactRevision}
        onOpenEvidenceSource={(sourceId, chunkId, citation, artifactId, revisionId) => {
          const notebook = artifactNotebookId
          if (!notebook) return
          setModal({ type: 'source', sourceId, chunkId, citation, artifactReturn: { type: 'artifact', notebookId: notebook, artifactId, revisionId } })
        }}
        onOpenTaskCenter={jobId => setModal({ type: 'task-center', jobId })}
        onClose={modal.notificationId ? showNotifications : closeModal}
        onDeleted={() => { void refreshWorkspace(artifactNotebookId); void notifications.refresh() }}
        onChanged={() => { void refreshWorkspace(artifactNotebookId); void notifications.refresh() }} /></div>
    </Modal>}
    {modal?.type === 'interactive-artifact' && activeId === modal.notebookId && workspace?.notebook.id === modal.notebookId &&
      <Modal title="离线交互成果" subtitle="静态预览与导出；重开不会重新生成。" onClose={closeModal} wide>
        <div className="modal-body"><InteractivePreview key={modal.artifactId} artifactId={modal.artifactId} /></div>
      </Modal>}
    {modal?.type === 'data-table' && !scopeChanged && workspace?.notebook.id === modal.notebookId &&
      <DataTableEditor key={`${modal.notebookId}:${modal.tableId ?? 'new'}`} notebookId={modal.notebookId} initialTableId={modal.tableId}
        sources={workspace.sources} onChanged={() => studioChanged(modal.notebookId, '数据表')}
        renderEditor={(content, locked) => <Modal title="数据表" onClose={closeModal} locked={locked} wide>{content}</Modal>}
        renderSource={(citation, onReturn) => citation.source_id
          ? <SourceDialog key={JSON.stringify([citation.source_id, citation.sheet, citation.coordinate])}
              sourceId={citation.source_id} cellCitation={citation} notebookId={modal.notebookId} onClose={onReturn}
              providers={providers} templates={templates} insightJob={workspace.jobs.find(job => job.kind === 'insight' && job.source_id === citation.source_id)}
              onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={recordNote} />
          : <CellSnapshotDialog citation={citation} reason="此引用没有关联的原始资料。" onClose={onReturn} />}
      />}
    {modal?.type === 'comparison' && !scopeChanged && workspace?.notebook.id === modal.notebookId &&
      <Modal title="跨资料比较" subtitle="同一指标按条件分组；单位不同不直接排名，冲突并排保留。" onClose={closeModal} wide>
        <div className="modal-body"><ComparisonStudio key={modal.notebookId} notebookId={modal.notebookId} sources={workspace.sources}
          onChanged={() => studioChanged(modal.notebookId, '比较')}
          renderSource={(sourceId, locator, onReturn) => {
            // Only a PDF reader can jump to a page; a text source keeps its own
            // chunk view and the locator is shown next to the value instead.
            // A PDF also gets the matched phrase and occurrence, so the reader
            // lands on the original sentence the comparison resolved.
            const sourceKind = workspace.sources.find(source => source.id === sourceId)?.kind
            const pdf = sourceKind === 'pdf'
            return <SourceDialog key={`${sourceId}:${locator?.page ?? ''}:${locator?.start ?? ''}:${locator?.phrase ?? ''}:${locator?.occurrence ?? ''}`} sourceId={sourceId} notebookId={modal.notebookId}
              anchorPage={pdf ? locator?.page ?? undefined : undefined}
              anchorPhrase={pdf ? locator?.phrase ?? undefined : undefined}
              anchorOccurrence={pdf ? locator?.occurrence ?? undefined : undefined}
              onClose={onReturn}
              providers={providers} templates={templates}
              insightJob={workspace.jobs.find(job => job.kind === 'insight' && job.source_id === sourceId)}
              onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={recordNote} />
          }} /></div>
      </Modal>}
    {modal?.type === 'mind-map' && !scopeChanged && workspace?.notebook.id === modal.notebookId &&
      <MindMapStudio key={`${modal.notebookId}:${modal.mapId ?? 'new'}`} notebookId={modal.notebookId}
        initialMapId={modal.mapId} sources={workspace.sources} providers={providers}
        onChanged={() => studioChanged(modal.notebookId, '思维导图')} draftDisabled={isSending}
        onAsk={question => draftStudioQuestion(modal.notebookId, question)}
        renderEditor={(content, locked) => <Modal title="思维导图" onClose={closeModal} locked={locked} wide>{content}</Modal>}
        renderSource={(citation, resolution, onReturn) => renderStudioSource('思维导图', modal.notebookId, citation, resolution, onReturn)} />}
    {modal?.type === 'quiz' && !scopeChanged && workspace?.notebook.id === modal.notebookId &&
      <QuizStudio key={`${modal.notebookId}:${modal.quizId ?? 'new'}`} notebookId={modal.notebookId}
        initialQuizId={modal.quizId} sources={workspace.sources} providers={providers}
        onChanged={() => studioChanged(modal.notebookId, '测验')}
        renderEditor={(content, locked) => <Modal title="测验" onClose={closeModal} locked={locked} wide>{content}</Modal>}
        renderSource={(citation, resolution, onReturn) => renderStudioSource('测验', modal.notebookId, citation, resolution, onReturn)} />}
    {modal?.type === 'learning-overview' && !library && activeId === modal.notebookId && workspace?.notebook.id === modal.notebookId &&
      <LearningOverviewStudio key={`${modal.notebookId}:${modal.overviewId ?? 'new'}`} notebookId={modal.notebookId}
        initialOverviewId={modal.overviewId} initialChapterId={modal.chapterId} sources={workspace.sources} providers={providers}
        activityItems={overviewActivityItems(workspace)} draftDisabled={isSending}
        onChanged={() => void refreshWorkspace(modal.notebookId)}
        onAsk={question => draftStudioQuestion(modal.notebookId, question)}
        renderEditor={(content, locked) => <Modal title="学习概览" onClose={closeModal} locked={locked} wide>{content}
          <LearningGoals notebookId={modal.notebookId} quizzes={workspace.quizzes} overviews={workspace.learning_overviews} decks={workspace.decks} sources={workspace.sources} locked={locked}
            onOpenQuiz={quizId => setModal({ type: 'quiz', notebookId: modal.notebookId, quizId })}
            onOpenOverview={(overviewId, chapterId) => setModal({ type: 'learning-overview', notebookId: modal.notebookId, overviewId, chapterId })}
            onOpenSourceEvidence={(citation, resolution) => {
              const reader = resolvedSource(citation, resolution)
              setModal(reader ?? { type: 'source', sourceId: citation.source_id ?? '', chunkId: citation.chunk_id ?? undefined, citation })
            }} /></Modal>}
        renderSource={(citation, resolution, onReturn) => renderStudioSource('学习概览', modal.notebookId, citation, resolution, onReturn)}
        renderActivity={target => <EmbeddedActivity target={target} notebookId={modal.notebookId}
          providers={providers} sources={workspace.sources} draftDisabled={isSending}
          onChanged={() => void refreshWorkspace(modal.notebookId)}
          onAsk={question => draftStudioQuestion(modal.notebookId, question)}
          renderSource={(studio, citation, resolution, onReturn) =>
            renderStudioSource(studio, modal.notebookId, citation, resolution, onReturn, inlineSourceReader)} />} />}
    {modal?.type === 'short-video' && activeId === modal.notebookId && workspace?.notebook.id === modal.notebookId && !library &&
      <ShortVideoStudio key={`${modal.notebookId}:${modal.videoId ?? modal.deck?.id ?? 'new'}`} notebookId={modal.notebookId}
        sources={workspace.sources} providers={providers} initialVideoId={modal.videoId} initialSlideDeck={modal.deck}
        onChanged={() => void refreshWorkspace(modal.notebookId)}
        renderEditor={(content, locked) => <Modal title="短视频" onClose={closeModal} locked={locked} wide>{content}</Modal>}
        renderSource={(citation, resolution, onReturn) => renderStudioSource('短视频', modal.notebookId, citation, resolution, onReturn)} />}
    {modal?.type === 'cinematic-video' && activeId === modal.notebookId && workspace?.notebook.id === modal.notebookId && !library &&
      <CinematicVideoStudio key={`${modal.notebookId}:${modal.videoId ?? 'new'}`} notebookId={modal.notebookId}
        sources={workspace.sources} providers={providers} initialVideoId={modal.videoId}
        onChanged={() => void refreshWorkspace(modal.notebookId)}
        renderEditor={(content, locked) => <Modal title="电影式视频" onClose={closeModal} locked={locked} wide>{content}</Modal>}
        renderSource={(citation, resolution, onReturn) => renderStudioSource('电影式视频', modal.notebookId, citation, resolution, onReturn)} />}
    {modal?.type === 'infographic' && activeId === modal.notebookId && workspace?.notebook.id === modal.notebookId && !library &&
      <InfographicStudio key={`${modal.notebookId}:${modal.infographicId ?? 'new'}`} notebookId={modal.notebookId}
        sources={workspace.sources} providers={providers} initialInfographicId={modal.infographicId}
        onChanged={() => void refreshWorkspace(modal.notebookId)}
        renderEditor={(content, locked) => <Modal title="信息图" onClose={closeModal} locked={locked} wide>{content}</Modal>}
        renderSource={(citation, resolution, onReturn) => renderStudioSource('信息图', modal.notebookId, citation, resolution, onReturn)}
        renderCell={(cell, onReturn) => {
          const source = workspace.sources.find(item => item.id === cell.source_id)
          const snapshot: CellPreview = { ...cell, source_title: source?.title ?? cell.sheet, missing: false }
          return source
            ? <SourceDialog key={JSON.stringify([source.id, cell.sheet, cell.coordinate])} sourceId={source.id}
                cellCitation={snapshot} cellReturnLabel="返回信息图" notebookId={modal.notebookId} onClose={onReturn}
                providers={providers} templates={templates} insightJob={workspace.jobs.find(job => job.kind === 'insight' && job.source_id === source.id)}
                onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={recordNote} />
            : <CellSnapshotDialog citation={snapshot} reason="这里保留生成时的单元格记录。" onClose={onReturn} returnLabel="返回信息图" />
        }} />}
    {modal?.type === 'visual-answer' && activeId === modal.notebookId && workspace?.notebook.id === modal.notebookId && !library &&
      <VisualAnswerStudio key={`${modal.notebookId}:${modal.answerId ?? modal.source?.source.id ?? 'new'}`}
        notebookId={modal.notebookId} source={modal.source} initialPage={modal.page} initialAnswerId={modal.answerId}
        providers={providers} onChanged={() => void refreshWorkspace(modal.notebookId)}
        renderEditor={(content, locked) => <Modal title="看图问答" wide locked={locked} onClose={() =>
          setModal(modal.source ? { type: 'source', sourceId: modal.source.source.id, anchorPage: modal.page } : null)}>{content}</Modal>}
        renderOriginal={(evidence, onReturn) => {
          const source = workspace.sources.find(item => item.id === evidence.source_id)
          return <Modal title={evidence.kind === 'pdf' ? '原图所在 PDF 页面' : '原始图片'} wide onClose={onReturn}>
            <div className="evidence-return"><button type="button" className="button secondary" onClick={onReturn}>返回视觉回答</button></div>
            {source && evidence.open_current && evidence.kind === 'pdf' && evidence.page && evidence.original_sha256
              ? <PdfViewer key={`${source.id}:${evidence.page}`} sourceId={source.id} notebookId={modal.notebookId} initialPage={evidence.page}
                  expectedSha256={evidence.original_sha256} anchor={evidence.region ? { page: evidence.page, ...evidence.region } : null} />
              : source && evidence.open_current && evidence.kind === 'image'
                ? <ManagedSourceImage notebookId={modal.notebookId} source={source} expectedSha256={evidence.original_sha256} />
                : <p className="modal-body">原件已变化或移出笔记本，请返回查看保存的证据快照。</p>}
          </Modal>
        }} />}
    {modal?.type === 'slides' && activeId && <Modal title="幻灯片" subtitle="单位、数值和引文是分开的对象。" onClose={closeModal} wide>
      <div className="modal-body"><SlideEditor key={modal.deckId ?? 'new'} notebookId={activeId} deckId={modal.deckId} initialRenderId={modal.videoId} sources={workspace?.sources ?? []} onChanged={() => void refreshWorkspace()}
        onCreateShort={deck => setModal({ type: 'short-video', notebookId: activeId, deck: { id: deck.id, sourceId: deck.source_id, pages: deck.pages } })} /></div>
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
    {modal?.type === 'message-citation' && !scopeChanged && <Modal title={modal.citation.source_title}
      subtitle={modal.resolution || modal.error ? '资料引用快照' : '正在核对引用'} onClose={() => returnFromEvidence(modal.returnTo)} wide restoreFocus={!modal.returnTo}>
      <div className="modal-body">{modal.resolution || modal.error ? <>
        <SourceSnapshot citation={modal.citation} />
        <p className="form-hint">{modal.resolution?.reason || modal.error || '当前原文没有可核对的定位。'}</p>
        <VersionPassage resolution={modal.resolution} />
        {modal.returnTo && <ReturnToMessage onReturn={() => returnFromEvidence(modal.returnTo)} />}
      </> : <Spinner label="正在读取引用位置…" />}</div>
    </Modal>}
    {modal?.type === 'provider' && <ProviderDialog providers={providers} runtime={runtime} onClose={closeModal} onSaved={refreshProviders}
      importSettings={<ImportSettingsForm mode={embeddingMode} onSaved={setEmbeddingMode} />} />}
    {modal?.type === 'note-citation' && <NoteCitationDialog citation={modal.citation} note={workspace?.notes.find(note => note.id === modal.citation.note_id)} onOpen={note => setModal({ type: 'note', note })} onClose={closeModal} />}
    {modal?.type === 'note-origin' && <NoteOriginDialog noteId={modal.noteId} onClose={closeModal}
      onOpenSelection={(citation, resolved) => openResolvedCitation(modal.noteId, citation, resolved)}
      onOpenCitation={(label, citation) => setModal({ type: 'saved-citation', noteId: modal.noteId, label, citation })} />}
    {modal?.type === 'saved-citation' && <SavedCitationDialog key={`${modal.noteId}:${modal.label}`} notebookId={activeId || ''} noteId={modal.noteId} label={modal.label} citation={modal.citation} onClose={closeModal}
      onOpenCurrent={resolved => openResolvedCitation(modal.noteId, modal.citation, resolved)} />}
    {modal?.type === 'insight-citation' && activeId === modal.notebookId && <InsightCitationDialog key={`${modal.citation.source_id}:${modal.citation.insight_id}:${modal.citation.content_hash}`} citation={modal.citation} notebookId={modal.notebookId} onClose={closeModal}
      onOpen={(sourceId, id) => setModal({ type: 'source', sourceId, insight: { id, notebookId: modal.notebookId } })} />}
    {modal?.type === 'source' && !scopeChanged && (!modal.savedReturn || modal.savedReturn.notebookId === activeId) && (!modal.insight?.notebookId || modal.insight.notebookId === activeId) && <SourceDialog key={`${modal.sourceId}:${modal.insight?.id ?? ''}`} sourceId={modal.sourceId} citation={modal.citation} chunkId={modal.chunkId} initialInsightId={modal.insight?.id} anchorPhrase={modal.anchorPhrase} anchorOccurrence={modal.anchorOccurrence} anchorPage={modal.anchorPage} epubChapter={modal.epubChapter} chapterStart={modal.chapterStart} chapterVersionId={modal.chapterVersionId} savedExcerpt={modal.savedExcerpt} citationNotebookId={modal.scope?.notebookId ?? modal.savedReturn?.notebookId} returnTo={modal.returnTo} onClose={() => { if (modal.artifactReturn) setModal(modal.artifactReturn); else returnFromEvidence(modal.returnTo) }}
      onReturnToSaved={modal.savedReturn ? () => { const target = modal.savedReturn!; setModal({ type: 'saved-citation', noteId: target.noteId, label: target.citation.label, citation: target.citation }) } : undefined}
      notebookId={modal.libraryResult ? undefined : modal.insight?.notebookId ?? (activeId && workspace?.notebook.id === activeId && sources.some(source => source.id === modal.sourceId) ? activeId : undefined)}
      onVisualAsk={(source, page) => { if (activeId && source.source.notebook_ids.includes(activeId)) setModal({ type: 'visual-answer', notebookId: activeId, source, page }) }}
      onSaveSelection={selection => {
        if (modal?.type !== 'source') return
        const source = workspace?.sources.find(item => item.id === modal.sourceId)
        // Saving returns to this reader, at the passage it was selected in.
        const returnToSource: SourceReturn = {
          ...modal,
          epubChapter: selection.chapter ?? modal.epubChapter,
          chapterStart: selection.source_start_char ?? modal.chapterStart,
          chapterVersionId: selection.version_id || modal.chapterVersionId,
          savedExcerpt: undefined,
          savedReturn: undefined,
        }
        setModal({ type: 'note', title: `选段 · ${source?.title ?? '资料'}`, initial: selection.quote, kind: 'manual', selection, returnToSource })
      }}
      onCardReady={deckId => setModal({ type: 'study', deckId })}
      providers={providers} templates={templates} insightJob={workspace?.jobs.find(job => job.kind === 'insight' && job.source_id === modal.sourceId)}
      onWorkspaceChange={refreshWorkspace} onInsightJobChanged={recordJob} onInsightNoteSaved={recordNote} />}
    {modal?.type === 'web-refresh' && <WebRefreshDialog key={modal.source.id} source={modal.source} onClose={closeModal} onPublished={webPublished} />}
    {modal?.type === 'note' && activeId && renderNote(activeId, modal)}
    {modal?.type === 'search-note' && <LibraryNote key={modal.target.id} target={modal.target} renderEditor={note => renderNote(note.notebook_id, { type: 'note', note })}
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
    {modal?.type === 'research-job' && <ResearchJobDialog jobId={modal.jobId}
      onClose={() => { closeModal(); void refreshWorkspace().catch(() => notify('成果库未刷新，请稍后重试。', true)) }} />}
    {modal?.type === 'podcast' && activeId && <Modal title="播客提纲" subtitle="先生成可核对的讨论提纲，再合成或播放节目音频。"
      onClose={() => { closeModal(); void refreshWorkspace().catch(() => notify('成果库未刷新，请稍后重试。', true)) }} wide>
      <PodcastStudio key={activeId} notebookId={activeId} notebookName={notebooks.find(book => book.id === activeId)?.name || '当前笔记本'}
        sources={workspace?.notebook.id === activeId ? workspace.sources : []}
        episodeId={modal.episodeId} timelineId={modal.timelineId} />
    </Modal>}
    {modal?.type === 'confirm' && <ConfirmDialog title={modal.title} description={modal.description} confirmLabel={modal.confirmLabel} danger={modal.danger} action={modal.action} onClose={closeModal} />}
  </div>
}
