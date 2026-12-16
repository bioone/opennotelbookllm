import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { FileText, Globe, Upload } from 'lucide-react'
import { errorMessage, nativeBridge, request } from './api'
import { EgressBlockedNotice } from './egress-policy'
import { advanceJob, isPendingJob, jobStatus } from './job-status'
import { templateProvider } from './TemplateManager'
import type { EmbeddingMode, FileSelection, ImportJob, ImportOptions, ImportSettings, Notebook, Provider, Transformation } from './types'
import './source-imports.css'

const endpoint = '/api/source-imports'
const settings = '/api/source-import-settings'
const itemKey = (job: ImportJob) => `${job.batch_id}:${job.position}`
// A refused re-parse: the same original already holds another extracted body,
// so this item's derivation is not reusable and nothing may be merged into the
// stored source. The core reports the conflict; the desktop marks it apart
// from ordinary failures.
const versionConflict = (job: ImportJob) => job.status === 'failed' && /解析版本不同/.test(job.error ?? '')
// A completed duplicate that carried a changed extraction the core did not
// adopt: the saved parse stays readable, and nothing was silently merged.
const parseNotAdopted = (job: ImportJob) => job.status === 'completed'
  && (job.result as { content_adopted?: boolean; source_id?: string; created?: boolean } | null)?.content_adopted === false
const maxItems = 50
const maxTemplates = 32

export function useImportActivity(enabled: boolean, showingHistory: boolean, onPublished: (count: number) => void) {
  const [jobs, setJobs] = useState<ImportJob[]>([])
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const known = useRef<ImportJob[]>([])
  const readVersion = useRef(0)
  const pending = jobs.some(isPendingJob)
  // An address that served a PDF is staged by the core rather than by the file
  // picker, so the main process never saw a submission to schedule from: this
  // signal is how it learns the bytes are waiting for extraction. It is also the
  // recovery path when the app restarts with such an item still parked.
  const awaitingExtraction = jobs.some(job => job.status === 'queued' && job.phase === 'extract')

  const accept = useCallback((receipts: ImportJob[]) => {
    readVersion.current++
    const merged = new Map(known.current.map(job => [itemKey(job), job]))
    let published = 0
    for (const receipt of receipts) {
      const key = itemKey(receipt)
      const previous = merged.get(key)
      const next = advanceJob(previous, receipt) ?? receipt
      if (next.status === 'completed' && previous?.status !== 'completed') published++
      merged.set(key, next)
    }
    const next = [...merged.values()]
    known.current = next
    setJobs(next)
    if (published) onPublished(published)
  }, [onPublished])

  const reload = useCallback(async () => {
    const version = ++readVersion.current
    try {
      const entries = await request<ImportJob[]>('GET', endpoint)
      if (version !== readVersion.current) return
      const previous = new Map(known.current.map(job => [itemKey(job), job]))
      const next = entries
      const published = next.filter(job => {
        const before = previous.get(itemKey(job))
        return job.status === 'completed' && before && before.status !== 'completed'
      }).length
      known.current = next
      setJobs(next); setLoaded(true); setError('')
      if (published) onPublished(published)
    } catch (cause) {
      if (version === readVersion.current) setError(errorMessage(cause))
    }
  }, [onPublished])

  useEffect(() => { if (enabled) void reload() }, [enabled, showingHistory, reload])
  useEffect(() => {
    if (!enabled || !awaitingExtraction) return
    try { void nativeBridge().reconcileImportExtractions().catch(() => {}) } catch { /* no desktop bridge */ }
  }, [enabled, awaitingExtraction])
  useEffect(() => {
    if (!enabled || !pending) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      await reload()
      if (live) timer = setTimeout(poll, 500)
    }
    timer = setTimeout(poll, 0)
    return () => { live = false; clearTimeout(timer) }
  }, [enabled, pending, reload])

  return { jobs, loaded, error, accept, reload }
}

type Activity = ReturnType<typeof useImportActivity>

export function ImportReceipts({ activity, batchId, onOpen }: { activity: Activity; batchId?: string; onOpen: (source: string) => void }) {
  const [acting, setActing] = useState<string | null>(null)
  const [error, setError] = useState('')
  const jobs = batchId
    ? activity.jobs.filter(job => job.batch_id === batchId).sort((a, b) => a.position - b.position)
    : [...activity.jobs].sort((a, b) => Number(isPendingJob(b)) - Number(isPendingJob(a)) || Number(b.retryable) - Number(a.retryable) || b.created_at.localeCompare(a.created_at) || a.position - b.position)
  const complete = jobs.filter(job => job.status === 'completed').length
  const failed = jobs.filter(job => job.status === 'failed').length
  const pending = jobs.filter(isPendingJob).length
  async function act(job: ImportJob, action: 'retry' | 'cancel') {
    setActing(job.id); setError('')
    try { activity.accept([await request<ImportJob>('POST', `/api/jobs/${job.id}/${action}`, {})]) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setActing(null) }
  }
  return <section className="import-receipts" aria-label="逐项导入进度">
    {jobs.length > 0 && <p role="status">已完成 {complete}/{jobs.length} 份 · 处理中 {pending} · 失败 {failed}</p>}
    {activity.error && <div className="error-box" role="alert">无法读取最新进度。{activity.error}<button type="button" className="text-button" onClick={() => void activity.reload()}>重新读取</button></div>}
    {error && <div className="error-box" role="alert">{error}</div>}
    {!jobs.length && !activity.error && <p>{activity.loaded ? '尚无导入记录。' : '正在读取导入记录…'}</p>}
    <ul>{jobs.map(job => <li key={itemKey(job)} aria-label={job.label}>
      <div><strong>{job.label}</strong><p>{jobStatus(job)}{job.progress.total > 0 && ` · ${job.progress.done}/${job.progress.total}`}</p>{job.error && job.status === 'failed' && <small>{job.error}</small>}<EgressBlockedNotice error={job.status === 'failed' ? job.error : null} />{versionConflict(job) && <p className="form-hint" role="status">这一版解析不可复用：原资料与已有洞见保持原样，本次派生内容已丢弃。</p>}{parseNotAdopted(job) && <p className="form-hint" role="status">本次提取的正文与已保存的解析不同，未采用；原资料保持原样。</p>}</div>
      <div className="import-receipt-actions">
        {job.status === 'completed' && job.source_id && <button className="text-button" type="button" onClick={() => onOpen(job.source_id!)}>查看资料</button>}
        {job.retryable && <button className="button secondary" type="button" disabled={Boolean(acting)} onClick={() => void act(job, 'retry')}>重试</button>}
        {(job.retryable || isPendingJob(job)) && <button className="text-button" type="button" disabled={Boolean(acting)} onClick={() => void act(job, 'cancel')}>{job.retryable ? '丢弃暂存' : '取消'}</button>}
      </div>
    </li>)}</ul>
  </section>
}

export function ImportWizard({ notebooks, notebookId, templates, providers, mode, activity, onClose, onOpen }: {
  notebooks: Notebook[]; notebookId?: string; templates: Transformation[]; providers: Provider[];
  mode: EmbeddingMode; activity: Activity; onClose: () => void; onOpen: (source: string) => void
}) {
  const [step, setStep] = useState(0)
  const [kind, setKind] = useState<'file' | 'web' | 'text'>('file')
  const [file, setFile] = useState<FileSelection | null>(null)
  const [title, setTitle] = useState(''), [urls, setUrls] = useState(''), [content, setContent] = useState('')
  const [books, setBooks] = useState(() => new Set(notebookId ? [notebookId] : []))
  const ordered = [...templates].sort((a, b) => Number(b.apply_default) - Number(a.apply_default))
  const [selection, setSelection] = useState(() => new Set(templates.filter(t => t.apply_default && templateProvider(t, providers)).map(t => t.id)))
  const [embed, setEmbed] = useState(true)
  const [busy, setBusy] = useState<'pick' | 'submit' | null>(null)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const [batch, setBatch] = useState<{ id: string; count: number } | null>(null)
  const defaultProvider = providers.find(provider => provider.is_default) ?? providers[0]
  const canEmbed = Boolean(defaultProvider?.embedding_model.trim() && defaultProvider.kind !== 'anthropic')
  const selected = ordered.filter(template => selection.has(template.id) && templateProvider(template, providers)).map(template => template.id)
  const links = urls.split(/\r?\n/).map(url => url.trim()).filter(Boolean)
  const count = kind === 'web' ? links.length : kind === 'file' ? file?.names.length ?? 0 : 1
  const ready = kind === 'text' ? Boolean(title.trim() && content.trim()) : count > 0 && count <= maxItems
  const overLimit = selected.length > maxTemplates || books.size > 100
  const activeJobs = batch ? activity.jobs.filter(job => job.batch_id === batch.id) : []
  const settled = Boolean(batch && activeJobs.length === batch.count && !activeJobs.some(isPendingJob))
  const singleSuccess = settled && batch?.count === 1 && activeJobs[0].status === 'completed' && !activeJobs[0].retry_of
  useEffect(() => { if (singleSuccess) onClose() }, [singleSuccess, onClose])

  function toggle(ids: Set<string>, id: string, checked: boolean) {
    const next = new Set(ids)
    if (checked) next.add(id); else next.delete(id)
    return next
  }

  async function pick() {
    setBusy('pick'); setError('')
    try {
      const selectedFile = await nativeBridge().pickImportFiles()
      if (selectedFile) setFile(selectedFile)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(null) }
  }

  async function handleDrop(dropped: File[]) {
    if (!dropped.length || busy) return
    setBusy('pick'); setError('')
    try {
      const selectedFile = await nativeBridge().dropImportFiles(dropped)
      if (selectedFile) setFile(selectedFile)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(null) }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || busy || overLimit || (mode === 'always' && !canEmbed)) return
    setBusy('submit'); setError('')
    const options: ImportOptions = { notebook_ids: [...books], transformation_ids: selected, embed: mode === 'always' || (mode === 'ask' && canEmbed && embed) }
    const customTitle = title.trim() || undefined
    try {
      const jobs = kind === 'file' && file ? await nativeBridge().importFiles(file.id, { ...options, title: customTitle })
        : await request<ImportJob[]>('POST', endpoint, { ...options, items: kind === 'text' ? [{ kind, title: customTitle, content }]
            : links.map(url => ({ kind, url, title: links.length === 1 ? customTitle : undefined })) })
      activity.accept(jobs)
      if (jobs.length) setBatch({ id: jobs[0].batch_id, count: jobs.length })
    } catch (cause) { setError(errorMessage(cause)); void activity.reload() }
    finally { setBusy(null) }
  }

  if (batch) return <div className="modal-body">
    <ImportReceipts activity={activity} batchId={batch.id} onOpen={onOpen} />
    <div className="modal-actions"><span className="flex-spacer" /><button className="button secondary" type="button" onClick={onClose}>{settled ? '关闭' : '后台继续'}</button></div>
  </div>

  return <form className="modal-body form import-wizard" onSubmit={submit}>
    <nav className="import-steps" aria-label="添加资料步骤">
      {['资料内容', '关联笔记本', '处理选项'].map((name, index) => <button key={name} type="button" disabled={Boolean(busy)} aria-current={step === index ? 'step' : undefined}
        onClick={() => setStep(index)}><span aria-hidden="true">{index + 1}</span>{name}</button>)}
    </nav>
    {step === 0 && <>
      <div className="import-tabs" role="tablist" aria-label="资料类型">
        {([{ id: 'file', text: '上传文件', Icon: Upload }, { id: 'web', text: '网页链接', Icon: Globe }, { id: 'text', text: '粘贴文字', Icon: FileText }] as const).map(tab =>
          <button key={tab.id} type="button" role="tab" aria-selected={kind === tab.id} className={kind === tab.id ? 'active' : ''} disabled={Boolean(busy)}
            onClick={() => { if (kind !== tab.id) setTitle(''); setKind(tab.id); setError('') }}><tab.Icon size={16} />{tab.text}</button>)}
      </div>
      {kind === 'file' && <>
        <button
          className={`file-drop-area ${dragging ? 'dragging' : ''}`}
          type="button"
          disabled={Boolean(busy)}
          onClick={() => void pick()}
          onDragEnter={e => { e.preventDefault(); if (!busy) setDragging(true) }}
          onDragOver={e => { e.preventDefault(); if (!busy) setDragging(true) }}
          onDragLeave={e => { e.preventDefault(); setDragging(false) }}
          onDrop={e => {
            e.preventDefault()
            setDragging(false)
            void handleDrop(Array.from(e.dataTransfer.files))
          }}
        ><Upload size={23} /><strong>{dragging ? '松开以添加这些文件' : '选择要添加的文件（或直接拖拽到此处）'}</strong><span>PDF、扫描图片（PNG/JPEG）、Office、CSV/TSV、EPUB、HTML、字幕、音频、TXT、MD · 最多 50 个</span></button>
        {file && <div className="import-files"><strong>已选择 {file.names.length} 个文件</strong><ul>{file.names.map((name, index) => <li key={index}>{name}</li>)}</ul></div>}
        <p className="form-hint">PDF 保留真实页码；音频自动重采样并经默认语音模型转录；字幕自动去重并保留时间轴。</p>
      </>}
      {kind === 'web' && <label>网页地址（含公开视频字幕）<textarea rows={5} value={urls} placeholder="https://…（支持普通网页与 YouTube 视频字幕链接，每行一个）" disabled={Boolean(busy)} onChange={e => setUrls(e.target.value)} />
        <span className="form-hint">自动兼容 UTF-8 / GB18030 等多编码网页正文与公开视频字幕 · 最多 50 个{links.length > 1 && ` · 当前 ${links.length} 个`}</span></label>}
      {(kind === 'text' || count === 1) && <label>资料标题{kind !== 'text' && <span className="optional">选填</span>}
        <input value={title} maxLength={500} onChange={e => setTitle(e.target.value)} placeholder="给资料取一个便于查找的名字" disabled={Boolean(busy)} /></label>}
      {kind === 'text' && <label>文字内容<textarea rows={7} placeholder="在这里粘贴文章、阅读摘录或研究材料…" value={content} onChange={e => setContent(e.target.value)} disabled={Boolean(busy)} /></label>}
    </>}
    {step === 1 && <fieldset className="import-transformations">
      <legend>关联到所选笔记本（可选）</legend>
      <p>可选多本；不选择时仅保存到全局资料库。</p>
      <div className="import-transformation-choices">{notebooks.map(book => <label className="check-label" key={book.id}>
        <input type="checkbox" aria-label={book.name} checked={books.has(book.id)} disabled={Boolean(busy)} onChange={e => setBooks(toggle(books, book.id, e.target.checked))} />{book.name}{book.archived && '（已归档）'}
      </label>)}</div>
    </fieldset>}
    {step === 2 && <>
      <fieldset className="import-transformations" disabled={Boolean(busy)}>
        <legend>导入时生成洞见（可选）</legend>
        <div className="import-transformation-choices">{ordered.map(template => {
          const provider = templateProvider(template, providers)
          return <label className="check-label" key={template.id}>
            <input type="checkbox" aria-label={template.title} disabled={!provider} checked={Boolean(provider) && selection.has(template.id)}
              onChange={e => setSelection(toggle(selection, template.id, e.target.checked))} />
            <span>{template.title} <small>· {provider ? `${provider.name} / ${provider.chat_model}` : '无可用模型'}</small></span>
          </label>
        })}</div>
      </fieldset>
      {mode === 'ask' ? <label className="check-label"><input type="checkbox" disabled={!canEmbed || Boolean(busy)} checked={canEmbed && embed} onChange={e => setEmbed(e.target.checked)} />启用语义索引</label>
        : <p className="form-hint">语义索引：{mode === 'always' ? '总是启用' : '从不启用'}（可在「模型与设置」更改）。</p>}
      {mode !== 'never' && <p className="form-hint">{canEmbed ? `向量模型：${defaultProvider?.name} / ${defaultProvider?.embedding_model}` : '默认连接没有可用的向量模型。'}</p>}
    </>}
    <p className="form-hint">{books.size ? `关联 ${books.size} 本笔记本` : '仅保存到全局资料库'} · {selected.length} 个转换模板 · {optionsLabel(mode, canEmbed, embed)}。{(selected.length > 0 || (mode !== 'never' && canEmbed && (mode === 'always' || embed))) && ' 所选模型会收到这份资料的正文或片段。'}</p>
    {overLimit && <div className="error-box" role="alert">最多选择 100 本笔记本和 {maxTemplates} 个转换模板。</div>}
    {count > maxItems && <div className="error-box" role="alert">一次最多添加 50 份资料。</div>}
    {mode === 'always' && !canEmbed && <div className="error-box" role="alert">请先配置默认向量模型，或在「模型与设置」更改导入选项。</div>}
    {error && <div className="error-box" role="alert">{error}</div>}
    <EgressBlockedNotice error={error} />
    <div className="modal-actions"><button className="button secondary" type="button" onClick={onClose}>关闭</button><span className="flex-spacer" />
      {step < 2 && <button className="button secondary" type="button" disabled={Boolean(busy)} onClick={() => setStep(step + 1)}>下一步</button>}
      <button className="button primary" disabled={!ready || Boolean(busy) || overLimit || (mode === 'always' && !canEmbed)}>{busy === 'submit' ? '正在提交…' : '添加资料'}</button>
    </div>
  </form>
}

function optionsLabel(mode: EmbeddingMode, canEmbed: boolean, selected: boolean) {
  return mode === 'always' || (mode === 'ask' && canEmbed && selected) ? '建立语义索引' : '不建立语义索引'
}

export function ImportSettingsForm({ mode, onSaved }: { mode: EmbeddingMode; onSaved: (mode: EmbeddingMode) => void }) {
  const [value, setValue] = useState(mode)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  async function save(event: FormEvent) {
    event.preventDefault()
    setSaving(true); setError(''); setSaved(false)
    try {
      await request('PATCH', settings, { default_embedding_option: value })
      const stored = await request<ImportSettings>('GET', settings)
      onSaved(stored.default_embedding_option); setValue(stored.default_embedding_option); setSaved(true)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setSaving(false) }
  }
  return <form className="form import-settings" onSubmit={save}>
    <label>导入时默认语义索引<select value={value} onChange={e => { setValue(e.target.value as EmbeddingMode); setSaved(false) }} disabled={saving}>
      <option value="ask">每次询问（有模型时默认勾选）</option><option value="always">总是启用</option><option value="never">从不启用</option>
    </select></label>
    <button className="button secondary" disabled={saving}>保存导入设置</button>
    {saved && <p role="status">导入设置已保存。</p>}{error && <p role="alert">{error}</p>}
  </form>
}
