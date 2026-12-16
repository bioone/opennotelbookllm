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

export const studioCitationLabels = { '思维导图': '节点引用', '测验': '题目引用', '学习概览': '章节引用', '短视频': '分镜引用', '电影式视频': '镜头引用', '信息图': '图文引用' } as const
export type SourceStudio = keyof typeof studioCitationLabels
export type CellPreview = Pick<CellCitation, 'source_id' | 'source_title' | 'sheet' | 'coordinate' | 'raw' | 'unit' | 'missing'>
export type SourceReaderFrame = (title: string, subtitle: string, content: ReactNode) => ReactNode

export function NotebookDialog({ notebook, onClose, onSaved, onDelete }: { notebook?: Notebook; onClose: () => void; onSaved: (n: Notebook) => Promise<void>; onDelete: (n: Notebook) => void | Promise<void> }) {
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

export function LibraryDialog({ action, source, notebooks, target, onClose, onSaved }: {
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

export function WebRefreshDialog({ source, onClose, onPublished }: { source: Source; onClose: () => void; onPublished: () => void }) {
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
export function WorkspaceBackupDialog({ canBackup, onClose }: { canBackup: boolean; onClose: () => void }) {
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

export function ProviderDialog({ providers, runtime, onClose, onSaved, importSettings }: { providers: Provider[]; runtime: Runtime | null; onClose: () => void; onSaved: () => Promise<void>; importSettings: ReactNode }) {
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

export function SourceSnapshot({ citation, label = '回答中的引用' }: { citation: SourceCitation; label?: string }) {
  return <div className="citation-context"><div><Link2 size={15} /><strong>{label} [{citation.label}]</strong>{citation.page !== null && <span>第 {citation.page} 页</span>}</div><blockquote>{citation.content}</blockquote></div>
}

// T20-A. Evidence opened from a conversation can be closed back into it.
export function ReturnToMessage({ onReturn }: { onReturn: () => void }) {
  return <div className="evidence-return">
    <button type="button" className="button secondary" onClick={onReturn}>返回原消息</button>
    <span className="form-hint">回到这条回答原来的阅读位置，未发送的草稿也会保留。</span>
  </div>
}

export function CellSnapshotDialog({ citation, reason, onClose, returnLabel = '返回数据表' }: { citation: CellPreview; reason: string; onClose: () => void; returnLabel?: string }) {
  return <Modal title={citation.source_title} subtitle="保存的原始单元格" onClose={onClose} wide>
    <div className="modal-body">
      <div className="citation-context"><div><strong>{citation.sheet}!{citation.coordinate}</strong></div>
        <blockquote>{citation.missing ? '空单元格' : citation.raw}{citation.unit ? `（${citation.unit}）` : ''}</blockquote>
      </div>
      <p className="form-hint">{reason}</p>
      <button type="button" className="button secondary" onClick={onClose}>{returnLabel}</button>
    </div>
  </Modal>
}

export function ManagedSourceImage({ notebookId, source, expectedSha256 }: { notebookId: string; source: Source; expectedSha256?: string | null }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    setUrl('')
    request<{ data_base64: string; mime_type: string; sha256: string }>('GET', `/api/notebooks/${notebookId}/sources/${source.id}/visual-original`)
      .then(image => {
        if (!live) return
        if (expectedSha256 && expectedSha256 !== image.sha256) throw new Error('当前图像与保存的视觉证据不同。')
        if (image.mime_type !== 'image/png' && image.mime_type !== 'image/jpeg') throw new Error('原始图片格式不受支持。')
        setUrl(`data:${image.mime_type};base64,${image.data_base64}`)
      }).catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [notebookId, source.id, expectedSha256])
  return <div className="reader-content">
    {error ? <ErrorBox>{error}</ErrorBox> : url
      ? <img src={url} alt={source.title} style={{ display: 'block', maxWidth: '100%', height: 'auto', margin: 'auto' }} />
      : <Spinner label="读取原始图片…" />}
  </div>
}

export function SourceDialog({ sourceId, citation, cellCitation, cellReturnLabel = '返回数据表', chunkId, initialInsightId, anchorPhrase, anchorOccurrence, anchorPage, epubChapter, chapterStart, chapterVersionId, savedExcerpt, citationNotebookId, sourceStudio, returnTo, onClose, onReturnToSaved, notebookId, providers, templates, insightJob, onWorkspaceChange, onInsightJobChanged, onInsightNoteSaved, renderFrame, onVisualAsk, onSaveSelection, onCardReady }: {
  sourceId: string; citation?: SourceCitation; cellCitation?: CellPreview; cellReturnLabel?: string; chunkId?: string; initialInsightId?: string
  anchorPhrase?: string; anchorOccurrence?: number; anchorPage?: number; onClose: () => void; notebookId?: string;
  epubChapter?: EpubChapter; chapterStart?: number; chapterVersionId?: string; savedExcerpt?: SourceExcerptCitation
  onReturnToSaved?: () => void
  citationNotebookId?: string; sourceStudio?: SourceStudio; returnTo?: EvidenceReturn; providers: Provider[]; templates: Transformation[]; insightJob?: Job; onWorkspaceChange: (notebookId: string) => Promise<void>; onInsightJobChanged: (job: Job) => void; onInsightNoteSaved: (note: Note) => void
  renderFrame?: SourceReaderFrame
  onVisualAsk?: (source: SourceDetail, page?: number) => void
  onSaveSelection?: (selection: ReadingSelection) => void
  onCardReady?: (deckId: string) => void
}) {
  const [detail, setDetail] = useState<SourceDetail | null>(null), [error, setError] = useState(''), [view, setView] = useState<'chunks' | 'full' | 'pdf' | 'epub' | 'image' | 'insights' | 'chat' | 'table' | 'guide'>(cellCitation ? 'table' : initialInsightId ? 'insights' : anchorPhrase || anchorPage ? 'pdf' : 'chunks')
  const [currentPdfPage, setCurrentPdfPage] = useState<number>()
  const [cells, setCells] = useState<SheetCell[]>([])
  const [chatOpened, setChatOpened] = useState(false)
  const [guideAsk, setGuideAsk] = useState<{ text: string; nonce: number } | null>(null)
  const [focusedInsight, setFocusedInsight] = useState(initialInsightId)
  const [sourceQuote, setSourceQuote] = useState<{ offset: number; text: string } | null>(null)
  const quoteElement = useRef<HTMLElement>(null)
  const fullTextRef = useRef<HTMLDivElement>(null)
  // A text selection in the full view and the deck generation it can start.
  const [textSelection, setTextSelection] = useState<{ quote: string; start: number | null; exact: boolean; rect: { left: number; top: number } } | null>(null)
  const [card, setCard] = useState<{ busy: string; error: string }>({ busy: '', error: '' })
  // A book opens on its chapters. The chapter shown follows the directory, the
  // citation the reader was opened from, or the chapter question it returned from.
  const epub = useMemo(() => indexEpub(detail), [detail])
  const [chapterOrdinal, setChapterOrdinal] = useState<number>()
  const [chapterQuote, setChapterQuote] = useState<ChapterQuote | null>(null)
  const [returnToChat, setReturnToChat] = useState(false)
  const epubEntered = useRef(false)
  useEffect(() => {
    if (!epub.length || epubEntered.current) return
    epubEntered.current = true
    setView(previous => previous === 'chunks' ? 'epub' : previous)
  }, [epub.length])
  useEffect(() => { if (view === 'full' && sourceQuote) quoteElement.current?.scrollIntoView({ block: 'center' }) }, [view, sourceQuote])
  const hasImage = Boolean(detail?.source.image_mime)
  const canAskVisually = !!notebookId && !!detail?.source.notebook_ids.includes(notebookId) &&
    (hasImage || detail?.visual_kind === 'pdf')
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
  const focusStart = useMemo(() => {
    const chunk = detail?.chunks.find(item => item.id === focusId)
    const relative = citation?.excerpt_anchor?.start_char
    return chunk ? chunk.start_char + (Number.isSafeInteger(relative) && relative! >= 0 ? relative! : 0) : undefined
  }, [detail, focusId, citation])
  const currentEpubChapter = epub.find(item => item.ordinal === chapterOrdinal)
    ?? (chapterQuote ? epub.find(item => item.ordinal === chapterQuote.ordinal) : undefined)
    ?? epub.find(item => item.ordinal === epubChapter?.ordinal)
    ?? (focusStart == null ? undefined : epub.find(item => item.start_char <= focusStart && focusStart < item.end_char))
    ?? epub[0]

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
  const checkingCell = Boolean(cellCitation)
  useEffect(() => {
    let current = true
    const readDetail = async () => {
      if (!current) return
      const data = await request<SourceDetail>('GET', `/api/sources/${sourceId}`)
      if (current) {
        setDetail(data)
        if (data.source.image_mime && notebookId && !focusId) {
          setView(previous => previous === 'chunks' ? 'image' : previous)
        }
      }
    }
    const failed = (cause: unknown) => { if (current) setError(errorMessage(cause)) }
    const cellRead = request<{ cells: SheetCell[] }>('GET', `/api/sources/${sourceId}/cells`)
      .then(data => { if (current) setCells(data.cells) })
    if (checkingCell) {
      // Read notebook membership after the cells; publish neither until both match the citation.
      void cellRead.then(readDetail).catch(failed)
    } else {
      void readDetail().catch(failed)
      void cellRead.catch(() => { if (current) setCells([]) })
    }
    return () => { current = false }
  }, [sourceId, checkingCell, notebookId, focusId])
  useEffect(() => { if (detail && focusId && view === 'chunks') document.getElementById(`reader-${focusId}`)?.scrollIntoView({ block: 'center' }) }, [detail, focusId, view])
  // The detail read follows the resolver. A change in between must not replace
  // the message's quote with current text from a different scope or revision.
  const citationMatches = citation && detail?.chunks.some(chunk => {
    const anchor = citation.excerpt_anchor
    if (chunk.id !== citation.chunk_id || chunk.page !== citation.page || chunk.content_hash !== (anchor?.record_hash ?? citation.content_hash)) return false
    if (!anchor) return chunk.content === citation.content
    const characters = Array.from(chunk.content)
    return Number.isSafeInteger(anchor.start_char) && anchor.start_char >= 0 && characters.slice(anchor.start_char, anchor.start_char + Array.from(citation.content).length).join('') === citation.content
  })
  const readerQuote = useMemo<ChapterQuote | null>(() => {
    if (!detail || !epub.length) return null
    // A chapter excerpt was opened from a source conversation: the server has
    // already matched it against this parse, at the position it reports.
    if (savedExcerpt) {
      return savedExcerpt.kind === 'source_excerpt' && savedExcerpt.epub_chapter && savedExcerpt.version_id && typeof savedExcerpt.source_start_char === 'number' && Number.isSafeInteger(savedExcerpt.source_start_char)
        ? savedChapterQuote(detail, epub, savedExcerpt, { chapter: savedExcerpt.epub_chapter, versionId: savedExcerpt.version_id, start: savedExcerpt.source_start_char })
        : null
    }
    const chunk = citation && detail.chunks.find(item => item.id === focusId)
    return chunk && citation && epubChapter && typeof chapterStart === 'number' && Number.isSafeInteger(chapterStart) && chapterVersionId
      ? chunkChapterQuote(detail, epub, chunk, citation, { chapter: epubChapter, versionId: chapterVersionId, start: chapterStart }) : null
  }, [detail, epub, savedExcerpt, citation, focusId, epubChapter, chapterStart, chapterVersionId])
  // The selection action set. It is offered only where the action can finish:
  // the note dialog owns saving, this reader owns the chat scope and the deck
  // generation, and a model is required before a card target exists.
  const selectionReady = Boolean(notebookId && detail)
  function actOnSelection(selection: ReadingSelection, action: SelectionAction) {
    if (!detail) return
    if (action === 'save') { onSaveSelection?.(selection); return }
    if (action === 'ask') {
      if (!notebookId) return
      if (selection.chapter) setChapterOrdinal(selection.chapter.ordinal)
      setChatOpened(true)
      setView('chat')
      setReturnToChat(false)
      setGuideAsk({ text: selectionPrefill(selection), nonce: Date.now() })
      return
    }
    if (action === 'card') void generateCards(selection)
  }
  async function generateCards(selection: ReadingSelection) {
    if (!detail || !notebookId) return
    const range = selectionCharRange(detail, selection)
    if (!range) { setCard({ busy: '', error: '这段选段没有稳定的文字范围，无法生成卡片。' }); return }
    setCard({ busy: '正在生成卡片…', error: '' })
    try {
      const receipt = await request<{ job_id: string }>('POST', `/api/notebooks/${notebookId}/learning-decks`, {
        title: `选段卡片 · ${detail.source.title}`.slice(0, 200),
        background: true, client_request_id: crypto.randomUUID(),
        generate: { source_id: detail.source.id, start_char: range.start, end_char: range.end },
      })
      let job = await request<Job>('GET', `/api/jobs/${receipt.job_id}`)
      for (let attempt = 0; attempt < 120 && (job.status === 'queued' || job.status === 'running'); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 800))
        job = await request<Job>('GET', `/api/jobs/${receipt.job_id}`)
      }
      if (job.status !== 'completed') {
        setCard({ busy: '', error: job.error || '卡片生成未完成，可稍后在任务中心核对。' })
        return
      }
      const deck = job.result?.result_ref
      if (deck?.kind !== 'learning_deck' || !deck.id) {
        setCard({ busy: '', error: '任务已完成，但没有可打开的学习卡组。' })
        return
      }
      setCard({ busy: '', error: '' })
      onCardReady?.(deck.id)
    } catch (cause) { setCard({ busy: '', error: errorMessage(cause) }) }
  }
  function captureTextSelection() {
    const container = fullTextRef.current
    const picked = window.getSelection()
    if (!container || !detail || !picked || picked.isCollapsed || picked.rangeCount === 0) return
    const range = picked.getRangeAt(0)
    if (!container.contains(range.commonAncestorContainer)) return
    const quote = picked.toString()
    if (!quote.trim()) return
    const before = range.cloneRange()
    before.selectNodeContents(container)
    before.setEnd(range.startContainer, range.startOffset)
    const units = before.toString().length
    const start = Array.from(detail.content.slice(0, units)).length
    const exact = detail.content.slice(units, units + quote.length) === quote
    const box = range.getBoundingClientRect()
    setTextSelection({ quote, start: exact ? start : null, exact, rect: { left: box.left, top: box.bottom + 6 } })
  }
  // Another view is another context; a scrolling page moves the passage too.
  useEffect(() => { setTextSelection(null) }, [view, sourceId])
  useEffect(() => {
    if (!textSelection) return
    const dismiss = () => setTextSelection(null)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('wheel', dismiss, { passive: true })
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('wheel', dismiss)
    }
  }, [textSelection])

  const studioReturn = sourceStudio && <div className="evidence-return"><button type="button" className="button secondary" onClick={onClose}>返回{sourceStudio}</button></div>
  const snapshot = citation && <SourceSnapshot citation={citation} label={sourceStudio ? studioCitationLabels[sourceStudio] : undefined} />
  const frame: SourceReaderFrame = renderFrame ?? ((title, subtitle, content) =>
    <Modal title={title} subtitle={subtitle} onClose={onClose} wide restoreFocus={!returnTo}>{content}</Modal>)
  if (cellCitation) {
    if (!detail && !error) return <Modal title={cellCitation.source_title} subtitle="正在核对原始单元格" onClose={onClose} wide>
      <div className="modal-body"><Spinner label="正在读取工作表…" /><button type="button" className="button secondary" onClick={onClose}>{cellReturnLabel}</button></div>
    </Modal>
    const matches = cells.some(cell => cell.sheet === cellCitation.sheet && cell.coordinate === cellCitation.coordinate &&
      cell.raw === cellCitation.raw && cell.unit === cellCitation.unit && cell.missing === cellCitation.missing)
    if (error || !notebookId || !detail?.source.notebook_ids.includes(notebookId) || !matches) {
      return <CellSnapshotDialog citation={cellCitation} onClose={onClose} returnLabel={cellReturnLabel}
        reason={error || '当前笔记本中找不到与此引用一致的原始单元格。'} />
    }
  }
  if (citationNotebookId && citation && (error || (detail && (!detail.source.notebook_ids.includes(citationNotebookId) || !citationMatches)))) {
    return frame(citation.source_title, '资料引用快照',
      <div className="modal-body">{snapshot}
        <p className="form-hint">{error || '当前资料在打开期间发生变化。这里保留生成时的引用。'}</p>
        {studioReturn}
        {returnTo && <ReturnToMessage onReturn={onClose} />}</div>)
  }
  return frame(detail?.source.title || '查看资料', detail ? `${sourceKind[detail.source.kind]} · ${detail.chunks.length} 个片段 · ${view === 'pdf' ? 'PDF 原版页面' : '提取文本'}` : '正在读取资料…',
    <div className="source-reader">{studioReturn}{error && <ErrorBox>{error}</ErrorBox>}{!detail && !error && <div className="reader-loading"><Spinner label="读取原文…" /></div>}{detail && <>
    {cellCitation && <div className="evidence-return"><button type="button" className="button secondary" onClick={onClose}>{cellReturnLabel}</button></div>}
    {citation && <>{snapshot}{returnTo && <ReturnToMessage onReturn={onClose} />}{!citationMatches && <p className="citation-warning">当前资料版本与引用快照不一致。以上保留的是生成时的证据。</p>}</>}
    {cues.length > 0 && <div className="media-cues" data-testid="media-cues">
      {cues.map((cue, index) => {
        const total = Math.floor(cue.start_ms / 1000)
        return <button key={`${cue.start_ms}-${index}`} data-testid="media-cue" className={activeCue === index ? 'active' : ''}
          onClick={() => jumpToCue(index)}>{`${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`}</button>
      })}
    </div>}
    {detail.source.media_kind === 'description' && !detail.source.media_note && <p className="form-hint" data-testid="media-no-jump">这条视频没有字幕轨，正文来自视频简介，因此不能逐句跳转。</p>}
    {detail.source.media_note && <p className="form-hint" data-testid="media-note">{detail.source.media_note}</p>}
    {view === 'pdf' && <form className="anchor-locator" onSubmit={event => { event.preventDefault(); setPhrase(phraseInput) }}>
      <label className="sr-only" htmlFor="anchor-phrase">页内定位短语</label>
      <input id="anchor-phrase" aria-label="页内定位短语" placeholder="输入短语以在页内定位" value={phraseInput} onChange={event => setPhraseInput(event.target.value)} />
      <label className="sr-only" htmlFor="anchor-occurrence">第几次出现</label>
      <input id="anchor-occurrence" aria-label="第几次出现" type="number" min={0} max={9999} value={occurrence} onChange={event => setOccurrence(Math.max(0, Number(event.target.value) || 0))} />
      <button className="button secondary" type="submit">定位</button>
      {anchorError && <span className="form-hint" data-testid="anchor-error">{anchorError}</span>}
    </form>}
    <div className="reader-toolbar"><span>{view === 'guide' ? '来源指南' : view === 'insights' ? '资料洞见' : view === 'chat' ? '单资料对话' : view === 'pdf' ? 'PDF 原版阅读' : '原文内容'}</span><div className="segmented">
      {detail.source.media_kind && <span className={`media-badge ${detail.source.media_kind}`} data-testid="media-kind">{detail.source.media_kind === 'caption' ? '视频字幕' : '视频简介'}</span>}
      {detail.source.kind === 'pdf' && <button aria-pressed={view === 'pdf'} className={view === 'pdf' ? 'active' : ''} onClick={() => setView('pdf')}>PDF 页面</button>}
      {epub.length > 0 && <button aria-pressed={view === 'epub'} className={view === 'epub' ? 'active' : ''} onClick={() => setView('epub')}>章节</button>}
      {hasImage && notebookId && <button aria-pressed={view === 'image'} className={view === 'image' ? 'active' : ''} onClick={() => setView('image')}>原始图片</button>}
      {canAskVisually && onVisualAsk && <button onClick={() => onVisualAsk(detail, hasImage ? undefined : currentPdfPage ?? initialPdfPage)}>看图问答</button>}
      {cells.length > 0 && <button aria-pressed={view === 'table'} className={view === 'table' ? 'active' : ''} onClick={() => setView('table')}>表格</button>}
      <button aria-pressed={view === 'chunks'} className={view === 'chunks' ? 'active' : ''} onClick={() => setView('chunks')}>分段</button>
      <button aria-pressed={view === 'full'} className={view === 'full' ? 'active' : ''} onClick={() => setView('full')}>全文</button>
      <button aria-pressed={view === 'guide'} className={view === 'guide' ? 'active' : ''} onClick={() => setView('guide')}>来源指南</button>
      <button aria-pressed={view === 'insights'} className={view === 'insights' ? 'active' : ''} onClick={() => setView('insights')}>洞见</button>
      {notebookId && <button aria-pressed={view === 'chat'} className={view === 'chat' ? 'active' : ''} onClick={() => { setChatOpened(true); setView('chat') }}>资料对话</button>}
    </div></div>
    {chatOpened && notebookId && <div className="reader-content" hidden={view !== 'chat'}><SourceChat key={`${notebookId}:${sourceId}`} notebookId={notebookId} sourceId={sourceId} providers={providers} initialQuestion={guideAsk ?? undefined} onNoteSaved={onInsightNoteSaved}
      chapter={currentEpubChapter && detail.source.version_id
        ? { chapter: { ordinal: currentEpubChapter.ordinal, title: currentEpubChapter.title, start_char: currentEpubChapter.start_char, end_char: currentEpubChapter.end_char }, versionId: detail.source.version_id }
        : undefined}
      renderAnswer={(turn, open) => <Markdown citations={turn.citations} onCitation={open}>{turn.answer}</Markdown>}
      openOriginal={(item, checked, offset) => {
        setDetail(checked)
        if (item.kind === 'insight' && item.insight_id) { setFocusedInsight(item.insight_id); setView('insights') }
        else if (item.kind === 'source_excerpt' && item.epub_chapter) {
          setChapterOrdinal(item.epub_chapter.ordinal); setChapterQuote({ ordinal: item.epub_chapter.ordinal, offset, text: item.content }); setView('epub')
        }
        else { setSourceQuote({ offset, text: item.content }); setView('full') }
      }} /></div>}
    {view === 'chat' && notebookId ? null : view === 'epub' && currentEpubChapter ? <div className="reader-content">
      {onReturnToSaved && <div className="evidence-return"><button type="button" className="button secondary" onClick={onReturnToSaved}>返回已保存的引用</button></div>}
      <EpubReader content={detail.content} chapters={epub} current={currentEpubChapter}
        quote={chapterQuote ?? readerQuote}
        onSelect={ordinal => { setChapterOrdinal(ordinal); setChapterQuote(null); setReturnToChat(false) }}
        onAsk={notebookId ? () => { setChatOpened(true); setView('chat'); setReturnToChat(true) } : undefined}
        onReturn={returnToChat ? () => setView('chat') : undefined}
        sourceId={sourceId} versionId={detail.source.version_id}
        onSelectionAction={selectionReady ? actOnSelection : undefined}
        canCardSelection={providers.length > 0 && !card.busy}
        selectionBusy={card.busy || undefined} />
    </div> : view === 'pdf' && detail.source.kind === 'pdf' ? <div className="reader-content"><PdfViewer sourceId={sourceId} notebookId={notebookId} initialPage={initialPdfPage} anchor={anchor} onPageChange={setCurrentPdfPage}
      versionId={detail.source.version_id}
      onSelectionAction={selectionReady ? actOnSelection : undefined}
      canCardSelection={providers.length > 0 && !card.busy}
      selectionBusy={card.busy || undefined} /></div>
      : view === 'image' && notebookId ? <ManagedSourceImage notebookId={notebookId} source={detail.source} />
      : view === 'guide' ? <SourceGuide key={sourceId} sourceId={sourceId} onAsk={notebookId ? text => {
        setChatOpened(true)
        setView('chat')
        setGuideAsk({ text, nonce: Date.now() })
      } : undefined} />
      : view === 'insights' && notebookId ? <SourceInsights key={`${notebookId}:${focusedInsight ?? ''}`} notebookId={notebookId} sourceId={sourceId} initialInsightId={focusedInsight} providers={providers} templates={templates} workspaceJob={insightJob} refreshWorkspace={onWorkspaceChange} onJobChanged={onInsightJobChanged} onNoteSaved={onInsightNoteSaved} renderMarkdown={text => <Markdown>{text}</Markdown>} />
      : view === 'insights' ? <LibraryInsights sourceId={sourceId} insightId={focusedInsight} renderMarkdown={text => <Markdown>{text}</Markdown>} />
      : view === 'table' ? <div className="reader-content"><TableSheet cells={cells} initialCell={cellCitation} /></div>
      : <div className="reader-content">{view === 'full' ? <div className="source-full-text" ref={fullTextRef} onMouseUp={captureTextSelection}>{sourceQuote && detail.content.startsWith(sourceQuote.text, sourceQuote.offset)
        ? <>{detail.content.slice(0, sourceQuote.offset)}<mark ref={quoteElement}>{sourceQuote.text}</mark>{detail.content.slice(sourceQuote.offset + sourceQuote.text.length)}</>
        : detail.content}</div> : detail.chunks.map(chunk => <section className={`reader-chunk ${chunk.id === focusId ? 'highlighted' : ''}`} id={`reader-${chunk.id}`} key={chunk.id}><div className="chunk-label"><span>{chunk.page !== null ? `第 ${chunk.page} 页` : '文本资料'}</span><small>片段 {chunk.ordinal + 1}</small></div><p>{chunk.content}</p></section>)}</div>}
      {card.error && <p className="error-box" role="alert">{card.error}</p>}
      {textSelection && selectionReady && <SelectionActions
        selection={{ kind: 'text', source_id: sourceId, version_id: detail.source.version_id ?? '', quote: textSelection.quote, page: null, source_start_char: textSelection.start }}
        rect={textSelection.rect} busy={card.busy || undefined}
        canCard={textSelection.exact && providers.length > 0 && !card.busy}
        unreliable={!textSelection.exact}
        onSave={() => actOnSelection({ kind: 'text', source_id: sourceId, version_id: detail.source.version_id ?? '', quote: textSelection.quote, page: null, source_start_char: textSelection.start }, 'save')}
        onAsk={() => actOnSelection({ kind: 'text', source_id: sourceId, version_id: detail.source.version_id ?? '', quote: textSelection.quote, page: null, source_start_char: textSelection.start }, 'ask')}
        onCard={() => actOnSelection({ kind: 'text', source_id: sourceId, version_id: detail.source.version_id ?? '', quote: textSelection.quote, page: null, source_start_char: textSelection.start }, 'card')}
        onDismiss={() => setTextSelection(null)} />}
  </>}{!detail && snapshot}{!detail && returnTo && <ReturnToMessage onReturn={onClose} />}</div>)
}

export function NoteCitationDialog({ citation, note, onOpen, onClose }: { citation: NoteCitation; note?: Note; onOpen: (note: Note) => void; onClose: () => void }) {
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
export function SavedCitationDialog({ notebookId, noteId, label, citation, onOpenCurrent, onClose }: {
  notebookId: string; noteId: string; label: number; citation: SavedCitation; onOpenCurrent: (resolved: SavedCitationResolution) => void; onClose: () => void
}) {
  const [resolution, setResolution] = useState<SavedCitationResolution | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setResolution(null)
    setError('')
    request<SavedCitationResolution>('GET', `/api/notebooks/${notebookId}/notes/${noteId}/citations/${label}/resolve`)
      .then(result => { if (current) setResolution(result) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
    // A response that arrives after the user moved to another citation or note
    // must be discarded rather than rendered against the new one.
    return () => { current = false }
  }, [notebookId, noteId, label])
  const canOpen = resolution?.open_current === true && (citation.kind !== 'source_excerpt' || Boolean(resolution.epub_chapter))
  const linked = citation.kind === 'note' ? citation.note_id : citation.source_id
  const selection = citation as SavedCitation & { reading_selection?: boolean; selection_degraded?: string }
  const isSelection = selection.reading_selection === true
  return <Modal title={`回答中的引用 [${label}]`} subtitle="保存笔记时保留的证据快照" onClose={onClose} wide>
    <div className="modal-body">
      <section className="citation-context" aria-label="保存的证据摘录"><div><Link2 size={15} /><strong>{citationTitle(citation)}</strong>{citationTag(citation) && <span>{citationTag(citation)}</span>}</div><blockquote>{citation.content}</blockquote></section>
      <p className="form-hint">
        {!resolution && !error && '正在核对当前资料…'}
        {error && `无法核对当前资料：${error}`}
        {resolution?.status === 'unavailable' && `当前资料不可访问：${resolution.reason}。仍可查看上方快照。`}
        {resolution?.status === 'snapshot_only' && (linked
          ? `已保留回答时的引用。${resolution.reason}。`
          : '这条引用在当前笔记本中没有关联原文，可查看保存的摘录。')}
        {resolution?.status === 'current_text_match' && (resolution.generation_proven
          ? '当前原文与回答时的引用逐字一致。'
          : '当前原文与回答时的引用逐字一致。回答时的关联版本尚未核实。')}
        {resolution?.status === 'verified_original' && (resolution.generation_proven
          ? '当前原文一致，且原件字节已核对。'
          : '当前原文一致且原件字节已核对。回答时的关联版本尚未核实。')}
      </p>
      <VersionPassage resolution={resolution} />
      {/* A reading selection whose position could not be pinned uniquely says
          what it really keeps instead of offering a made-up locator. */}
      {isSelection && !canOpen && resolution && <p className="form-hint" data-testid="selection-degraded">
        {selection.selection_degraded === 'page_only'
          ? '选段只保留了页码定位，没有可核对的连续原文，不能精确回到同一处。'
          : selection.selection_degraded === 'char_only'
            ? '这段资料没有页码或时间码，只保留了全文中的字符位置。'
            : selection.selection_degraded === 'whole_source'
              ? '这段选段只保留了整份资料的位置。'
              : `已保留保存时的选段；${resolution.reason ?? '当前原文无法核对'}。`}
      </p>}
      {/* T08-B: when the server proved where the cited words sit on the page, say
          so before opening, so "打开" is not a promise of a page number only. */}
      {canOpen && resolution.verified_original && resolution.locator?.exact === true && resolution.locator.occurrence != null && <p className="form-hint" data-testid="locator-note">
        {`打开后会定位到第 ${resolution.locator.page} 页的原句（短语“${resolution.locator.phrase}”，第 ${resolution.locator.occurrence + 1} 处）。`}
      </p>}
      <div className="modal-actions"><span className="flex-spacer" />
        {canOpen && <button className="button secondary" onClick={() => onOpenCurrent(resolution)}>
          {isSelection ? '回到原文'
            : resolution.epub_chapter ? (resolution.status === 'verified_original' ? '打开已核实原件' : '查看章节原文')
              : resolution.status === 'verified_original' ? '打开已核实原件' : '去当前段落'}
        </button>}
        <button className="button primary" onClick={onClose}>完成</button>
      </div>
    </div>
  </Modal>
}

// T08-A. A note saved from an answer keeps that answer and its citations as a
// separate read-only record, so an edited body never hides what was cited.
// A note saved from a reading selection shows the selected passage instead and
// returns to it through the same server-checked citation resolution.
type SelectionSnapshot = SavedCitation & {
  reading_selection?: boolean
  selection_degraded?: string
  source_start_char?: number
  epub_chapter?: EpubChapter
  page?: number | null
}

const isSelectionSnapshot = (citation: SavedCitation) => (citation as SelectionSnapshot).reading_selection === true

function selectionOriginLabel(snapshot: SelectionSnapshot) {
  if (snapshot.selection_degraded === 'page_only') return `第 ${snapshot.page} 页 · 仅页码定位`
  if (snapshot.selection_degraded === 'char_only' && typeof snapshot.source_start_char === 'number') {
    return `全文第 ${snapshot.source_start_char + 1} 字起 · 无页码或时间码`
  }
  if (snapshot.selection_degraded === 'whole_source') return '仅整份资料位置'
  if (snapshot.epub_chapter) {
    return `第 ${snapshot.epub_chapter.ordinal + 1} 章 · ${snapshot.epub_chapter.title}` +
      (typeof snapshot.source_start_char === 'number' ? ` · 第 ${snapshot.source_start_char + 1} 字` : '')
  }
  if (snapshot.page != null) return `第 ${snapshot.page} 页`
  if (typeof snapshot.source_start_char === 'number') return `全文第 ${snapshot.source_start_char + 1} 字起`
  return '全文位置'
}

function selectionReturnNotice(snapshot: SelectionSnapshot, resolution: SavedCitationResolution) {
  if (resolution.status === 'unavailable') {
    return `这段资料已不可用（${resolution.reason ?? '已移出笔记本'}），只保留保存时的选段。`
  }
  if (snapshot.selection_degraded === 'page_only') return '选段只保留了页码定位，没有可核对的连续原文，不能精确回到同一处。'
  if (snapshot.selection_degraded === 'char_only') return '这段资料没有页码或时间码，只保留了全文中的字符位置。'
  if (snapshot.selection_degraded === 'whole_source') return '这段选段只保留了整份资料的位置。'
  return `资料已重新解析或原文已变化（${resolution.reason ?? '无法核对'}），只保留保存时的选段。`
}

export function NoteOriginDialog({ noteId, onOpenCitation, onOpenSelection, onClose }: {
  noteId: string; onOpenCitation: (label: number, citation: SavedCitation) => void
  onOpenSelection: (citation: SavedCitation, resolved: SavedCitationResolution) => void
  onClose: () => void
}) {
  const [detail, setDetail] = useState<NoteDetail | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [opening, setOpening] = useState(0)
  useEffect(() => {
    let current = true
    request<NoteDetail>('GET', `/api/notes/${noteId}`)
      .then(result => { if (current) setDetail(result) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
    return () => { current = false }
  }, [noteId])
  const origin = detail?.origin
  const snapshots = origin?.snapshots ?? []
  const selectionOrigin = snapshots.length > 0 && snapshots.every(isSelectionSnapshot)

  async function openSelection(snapshot: SavedCitation) {
    if (!detail) return
    setOpening(snapshot.label)
    setNotice('')
    try {
      const resolution = await request<SavedCitationResolution>('GET', `/api/notebooks/${detail.notebook_id}/notes/${noteId}/citations/${snapshot.label}/resolve`)
      if (resolution.open_current) { onOpenSelection(snapshot, resolution); return }
      setNotice(selectionReturnNotice(snapshot, resolution))
    } catch (cause) { setNotice(errorMessage(cause)) } finally { setOpening(0) }
  }

  return <Modal title={detail?.title || '笔记来源'} subtitle={selectionOrigin ? '保存的选段与原文位置' : '保存自回答的原答与引用'} onClose={onClose} wide>
    <div className="modal-body">
      {error && <ErrorBox>{error}</ErrorBox>}
      {!detail && !error && <Spinner label="读取来源…" />}
      {detail && !origin && <p className="form-hint">这条笔记是手写的，没有保存的来源。</p>}
      {origin && selectionOrigin && <>
        <section className="citation-context" aria-label="保存的选段" data-testid="note-selection-excerpt">
          <div><Link2 size={15} /><strong>保存的选段</strong><span>选段证据</span></div>
          {snapshots.map(snapshot => <div key={snapshot.label} className="selection-excerpt">
            <blockquote>{snapshot.content}</blockquote>
            <p className="form-hint" data-testid="selection-locator">{selectionOriginLabel(snapshot)}</p>
            <button type="button" className="button secondary" disabled={opening === snapshot.label} onClick={() => void openSelection(snapshot)}>
              {opening === snapshot.label ? '正在核对…' : '回到原文'}</button>
          </div>)}
        </section>
        <p className="form-hint">{(origin.body_matches_saved ?? origin.body_matches_original)
          ? '当前正文与保存时一致。'
          : '当前正文已被编辑。这里保留了当时选中的原文和位置。'}</p>
        {notice && <p className="form-hint" role="status" data-testid="selection-return-notice">{notice}</p>}
      </>}
      {origin && !selectionOrigin && <>
        <section aria-label="原回答"><h3>原回答</h3>
          <Markdown citations={origin.snapshots} onCitation={citation => onOpenCitation(citation.label, citation)}>{origin.original_answer}</Markdown>
        </section>
        <p className="form-hint">{(origin.body_matches_saved ?? origin.body_matches_original)
          ? '当前正文与保存时一致。'
          : '当前正文已被编辑。这里保留了原回答和当时的引用。'}</p>
        {origin.snapshots.length === 0 && <p className="form-hint">原回答没有附带引用。</p>}
        {origin.snapshots.map(citation => <button className="citation-chip" key={citation.label} onClick={() => onOpenCitation(citation.label, citation)}>
          [{citation.label}] {citationTitle(citation)}
        </button>)}
      </>}
      <div className="modal-actions"><span className="flex-spacer" /><button className="button primary" onClick={onClose}>完成</button></div>
    </div>
  </Modal>
}

export function InsightCitationDialog({ citation, notebookId, onOpen, onClose }: { citation: InsightCitation; notebookId: string; onOpen: (sourceId: string, insightId: string) => void; onClose: () => void }) {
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

export function TemplateDialog({ templates, providers, onClose, onSaved, onDeleted }: {
  templates: Transformation[]; providers: Provider[]; onClose: () => void; onSaved: (item: Transformation) => void; onDeleted: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  return <Modal title="管理分析模板" subtitle="编辑可复用的分析指令，或用粘贴的文字试运行。" onClose={onClose} wide locked={busy}>
    <TemplateManager templates={templates} providers={providers} onSaved={onSaved} onDeleted={onDeleted} onBusy={setBusy} renderMarkdown={text => <Markdown>{text}</Markdown>} />
  </Modal>
}

export function SessionRenameDialog({ session, onClose, onSaved }: { session: Session; onClose: () => void; onSaved: () => Promise<void> }) {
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

export function ConfirmDialog({ title, description, confirmLabel = '确认删除', danger = true, action, onClose }: { title: string; description: string; confirmLabel?: string; danger?: boolean; action: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function confirm() { setBusy(true); try { await action(); onClose() } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) } }
  return <Modal title={title} onClose={onClose} locked={busy}><div className="modal-body"><p className="confirm-description">{description}</p>{error && <ErrorBox>{error}</ErrorBox>}<div className="modal-actions"><span className="flex-spacer" /><button className="button secondary" disabled={busy} onClick={onClose}>取消</button><button className={danger ? 'button destructive' : 'button primary'} disabled={busy} onClick={() => void confirm()}>{busy ? <Spinner label="处理中" /> : confirmLabel}</button></div></div></Modal>
}
