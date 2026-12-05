import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import { advanceJob, isPendingJob, jobStatus } from './job-status'
import { templateProvider } from './TemplateManager'
import type { Job, Note, Provider, SourceInsight, Transformation } from './types'

type Props = {
  notebookId: string
  sourceId: string
  initialInsightId?: string
  providers: Provider[]
  templates: Transformation[]
  workspaceJob?: Job
  refreshWorkspace: (notebookId: string) => Promise<void>
  onJobChanged: (job: Job) => void
  onNoteSaved: (note: Note) => void
  renderMarkdown: (text: string) => ReactNode
}

const statusText: Record<Job['status'], string> = {
  queued: '洞见任务等待中…',
  running: '正在生成洞见…',
  completed: '洞见已生成。',
  failed: '洞见生成失败。',
  cancelled: '洞见任务已取消。',
}


export function SourceInsights({ notebookId, sourceId, initialInsightId, providers, templates, workspaceJob, refreshWorkspace, onJobChanged, onNoteSaved, renderMarkdown }: Props) {
  const path = `/api/notebooks/${notebookId}/sources/${sourceId}/insights`
  const [items, setItems] = useState<SourceInsight[] | null>(null)
  const targetEntry = useRef<HTMLDetailsElement>(null)
  const hasTarget = Boolean(initialInsightId && items?.some(item => item.id === initialInsightId))
  const [template, setTemplate] = useState('')
  const [revision, setRevision] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [job, setJob] = useState(workspaceJob)
  const templateId = templates.some(item => item.id === template) ? template : templates[0]?.id || ''
  const activeJobId = job && isPendingJob(job) ? job.id : undefined
  const running = Boolean(activeJobId)
  const completedJobId = job?.status === 'completed' ? job.id : undefined
  const syncStudio = useCallback(() => {
    // The studio summary is best-effort; this panel tracks the job directly.
    void refreshWorkspace(notebookId).catch(() => {})
  }, [notebookId, refreshWorkspace])

  useEffect(() => {
    setJob(current => advanceJob(current, workspaceJob))
  }, [workspaceJob])

  useEffect(() => {
    if (!activeJobId) return
    let stopped = false
    async function poll() {
      try {
        const next = await request<Job>('GET', `/api/jobs/${activeJobId}`)
        if (stopped) return
        setJob(current => current?.id === activeJobId ? advanceJob(current, next) : current)
        if (!isPendingJob(next)) {
          onJobChanged(next)
          syncStudio()
          return
        }
      } catch { /* Keep the last known status and retry a transient read failure. */ }
      if (!stopped) timer = setTimeout(poll, 1000)
    }
    let timer = setTimeout(poll, 0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [activeJobId, onJobChanged, syncStudio])

  useEffect(() => {
    let cancelled = false
    request<SourceInsight[]>('GET', path).then(entries => {
      if (!cancelled) { setItems(entries); setLoadError('') }
    }).catch(cause => { if (!cancelled) setLoadError(errorMessage(cause)) })
    return () => { cancelled = true }
  }, [path, revision, completedJobId])

  useEffect(() => {
    if (hasTarget) targetEntry.current?.scrollIntoView({ block: 'start' })
  }, [hasTarget])

  async function perform(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try { await action() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  const selectedTemplate = templates.find(item => item.id === templateId)
  const model = selectedTemplate ? templateProvider(selectedTemplate, providers) : undefined
  function generate(event: FormEvent) {
    event.preventDefault()
    if (!templateId || !model || running) return
    void perform(async () => {
      const accepted = await request<Job>('POST', path, { transformation_id: templateId })
      setJob(accepted)
      onJobChanged(accepted)
      setNotice('洞见任务已提交。')
      syncStudio()
    })
  }

  function cancelJob(jobId: string) {
    void perform(async () => {
      const next = await request<Job>('POST', `/api/jobs/${jobId}/cancel`, {})
      setJob(current => current?.id === jobId ? next : current)
      onJobChanged(next)
      syncStudio()
    })
  }

  function retryJob(jobId: string) {
    void perform(async () => {
      const next = await request<Job>('POST', `/api/jobs/${jobId}/retry`, {})
      setJob(next)
      onJobChanged(next)
      setNotice('洞见重试已提交。')
    })
  }

  function saveAsNote(insight: SourceInsight) {
    void perform(async () => {
      const note = await request<Note>('POST', `${path}/${insight.id}/save-as-note`, {})
      onNoteSaved(note)
      setNotice('已保存到当前笔记本。')
    })
  }

  function remove(insight: SourceInsight) {
    void perform(async () => {
      await request('DELETE', `${path}/${insight.id}`)
      setDeleting(null)
      setItems(items => items?.filter(item => item.id !== insight.id) ?? null)
      setRevision(value => value + 1)
      syncStudio()
    })
  }

  return <div className="reader-content insight-panel">
    <form className="insight-form" onSubmit={generate}>
      <label>分析模板<select value={templateId} onChange={event => setTemplate(event.target.value)} disabled={busy || running || !templates.length}>
        {!templates.length && <option value="">没有可用模板</option>}
        {templates.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>
      <button className="button primary" disabled={busy || running || !templateId || !model}>生成洞见</button>
    </form>
    <p className="form-hint">生成时只把本页资料的原文交给所选模型。洞见随资料共享，不会自动保存为笔记。</p>
    {model && <p className="form-hint">模型：{model.name} · {model.chat_model}</p>}
    {selectedTemplate && !model && <p className="form-hint">{selectedTemplate.provider_id ? '此模板的模型连接已删除，请在「管理分析模板」中更换。' : '请先在「模型与设置」中配置默认模型。'}</p>}
    {job && <div className="insight-job"><span role="status">{statusText[job.status]}</span>{running && <button className="text-button" disabled={busy} onClick={() => cancelJob(job.id)}>取消洞见任务</button>}</div>}
    {job && (running || job.progress.total > 0) && <p className="form-hint">{jobStatus(job)}{job.progress.total > 0 ? ` · ${job.progress.done}/${job.progress.total} 个模板` : ''}</p>}
    {job?.error && <p className="error-box" role="alert">{job.error}</p>}
    {job?.retryable && <div className="insight-job"><button className="text-button" disabled={busy} onClick={() => retryJob(job.id)}>重试洞见任务</button><small>重试会重新调用模型。</small></div>}
    {notice && <p role="status" className="form-hint">{notice}</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
    {loadError ? <div className="insight-job"><p className="error-box" role="alert">{loadError}</p><button className="text-button" onClick={() => setRevision(value => value + 1)}>重新读取</button></div>
      : items === null ? <p className="form-hint">正在读取洞见…</p> : !items.length && <p className="form-hint">这份资料还没有洞见。</p>}
    {!loadError && items && initialInsightId && !hasTarget && <p className="error-box" role="alert">这条洞见已删除或不可用。</p>}
    {items?.map(item => <details key={item.id} className="insight-entry" open={item.id === initialInsightId} ref={item.id === initialInsightId ? targetEntry : undefined}>
      <summary><strong>{item.title}</strong><time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString('zh-CN')}</time></summary>
      {renderMarkdown(item.content)}
      <div className="insight-actions">
        <button className="button secondary" disabled={busy} onClick={() => saveAsNote(item)}>保存为笔记</button>
        <button className="text-button danger" disabled={busy} onClick={() => setDeleting(item.id)}>删除洞见</button>
      </div>
      {deleting === item.id && <div className="insight-confirm">
        <p>同一资料在其他笔记本中的这条洞见也会删除。已保存的笔记不受影响。</p>
        <button className="text-button" disabled={busy} onClick={() => setDeleting(null)}>返回</button>
        <button className="button danger" disabled={busy} onClick={() => remove(item)}>确认删除洞见</button>
      </div>}
    </details>)}
  </div>
}
