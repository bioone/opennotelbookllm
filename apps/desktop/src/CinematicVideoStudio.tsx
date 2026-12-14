import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Clapperboard, Loader2, RotateCcw, Save } from 'lucide-react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { EgressBlockedNotice } from './egress-policy'
import { StudioSourceCitation } from './StudioSourceCitation'
import { CreateFilm, VisualSettings, type NewFilm, type SelectedReference } from './cinematic-videos/CinematicSetup'
import { SceneReview } from './cinematic-videos/SceneReview'
import { CinematicFilmPlayer } from './cinematic-videos/CinematicMedia'
import { CLIP_SECONDS, fileBase64, sceneText, type CinematicActivity, type CinematicDetail, type SceneText } from './cinematic-videos/contracts'
import type { Provider, SavedCitationResolution, Source, SourceCitation } from './types'
import './cinematic-videos/studio.css'

type Work = 'load' | 'create' | 'save' | 'generate' | 'upload' | 'approve' | 'render' | 'cancel'
type Reading = { citation: SourceCitation; resolution: SavedCitationResolution }
const supportedWork = (kind: Work | null) => kind === 'generate' || kind === 'upload' || kind === 'render'
const receiptLabel = { generate: '镜头生成', upload: '本地导入', render: '成片渲染' }
const statusLabel = { running: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消', uncertain: '结果未确认' }

export function CinematicVideoStudio({ notebookId, initialVideoId, providers, sources, onChanged, renderEditor, renderSource }: {
  notebookId: string; initialVideoId?: string; providers: Provider[]; sources: Source[]; onChanged: () => void
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderSource: (citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void) => ReactNode
}) {
  const task = useStudioTask(notebookId)
  const base = `/api/notebooks/${notebookId}/cinematic-videos`
  const [detail, setDetail] = useState<CinematicDetail | null>(null)
  const [title, setTitle] = useState('')
  const [drafts, setDrafts] = useState<SceneText[]>([])
  const [visualId, setVisualId] = useState(() => providers.find(p => p.kind === 'gemini' && p.is_default)?.id ?? providers.find(p => p.kind === 'gemini')?.id ?? '')
  const speech = providers.filter(p => p.kind === 'openai')
  const [speechId, setSpeechId] = useState(() => speech.find(p => p.is_default)?.id ?? speech[0]?.id ?? '')
  const [reference, setReference] = useState<SelectedReference | null>(null)
  const [work, setWork] = useState<Work | null>(initialVideoId ? 'load' : null)
  const [observed, setObserved] = useState<CinematicActivity | null>(null)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reading, setReading] = useState<Reading | null>(null)
  const [picked, setPicked] = useState<{ id: string; label: number; from: 'scene' | 'film' } | null>(null)
  const evidenceRef = useRef<HTMLDivElement>(null)
  const returning = useRef(false)
  const playhead = useRef<{ revision: number; sha256: string; seconds: number } | null>(null)
  const live = useRef(false)
  const epoch = useRef(0)
  const operation = useRef<Work | null>(null)
  const priorReceipt = useRef<string | undefined>(undefined)
  const path = `${base}/${detail?.id ?? initialVideoId}`
  const active = observed ?? detail?.active
  const remoteRunning = active?.status === 'running'
  const busy = !!work || remoteRunning
  const dirty = !!detail && (title !== detail.title || JSON.stringify(drafts) !== JSON.stringify(detail.scenes.map(sceneText)))
  const valid = !!title.trim() && drafts.length > 0 && drafts.every(scene => scene.title.trim() && scene.narration.trim() && scene.subtitle.trim() && scene.visual_prompt.trim())
  const allApproved = !!detail?.scenes.length && detail.scenes.every(scene => scene.clip?.approved)
  const voice = speech.find(p => p.id === speechId)
  const visual = providers.find(p => p.id === visualId && p.kind === 'gemini')
  const filmScene = picked?.from === 'film' && detail?.render?.revision === detail?.revision ? detail?.scenes.find(s => s.id === picked.id) : undefined
  const filmCitation = filmScene?.citations.find(c => c.label === picked?.label)

  function accept(data: CinematicDetail) {
    setDetail(data); setTitle(data.title); setDrafts(data.scenes.map(sceneText)); setObserved(data.active ?? null)
    setPicked(value => value && data.scenes.some(scene => scene.id === value.id) ? value : null)
  }
  useEffect(() => { live.current = true; return () => { live.current = false; epoch.current++ } }, [])
  useEffect(() => {
    if (!initialVideoId) return
    let current = true
    setWork('load'); setError('')
    request<CinematicDetail>('GET', `${base}/${initialVideoId}`).then(data => { if (current) accept(data) })
      .catch(cause => { if (current) setError(errorMessage(cause)) }).finally(() => { if (current) setWork(null) })
    return () => { current = false }
  }, [base, initialVideoId, retry])
  const poll = !!detail && (supportedWork(work) || (!work && remoteRunning))
  useEffect(() => {
    if (!poll) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const serial = epoch.current
    async function refreshReceipt() {
      try {
        const data = await request<CinematicDetail>('GET', path)
        if (!current || serial !== epoch.current) return
        if (!work) {
          accept(data)
          if (data.active?.status !== 'running') { onChanged(); return }
        } else if (data.active && (data.active.id !== priorReceipt.current || data.active.status === 'running')) {
          setObserved(data.active)
        }
      } catch (cause) {
        if (current && serial === epoch.current) setError(errorMessage(cause))
      }
      if (current && serial === epoch.current) timer = setTimeout(refreshReceipt, 800)
    }
    timer = setTimeout(refreshReceipt, 250)
    return () => { current = false; clearTimeout(timer) }
  }, [path, poll, work])
  useEffect(() => {
    if (!reading && returning.current) { returning.current = false; evidenceRef.current?.scrollIntoView({ block: 'nearest' }) }
  }, [reading])

  async function run(kind: Work, action: () => Promise<CinematicDetail>): Promise<boolean> {
    if (kind !== 'cancel' && (operation.current || remoteRunning)) return false
    if (kind === 'cancel' && operation.current === 'cancel') return false
    const serial = ++epoch.current
    const current = () => live.current && serial === epoch.current
    operation.current = kind; priorReceipt.current = active?.id
    setWork(kind); setError(''); setNotice('')
    try {
      const data = await action()
      if (!current()) return false
      accept(data)
      if (kind !== 'load') onChanged()
      if (kind === 'save') setNotice(`已保存第 ${data.revision} 版分镜。`)
      return true
    } catch (cause) {
      if (!current()) return false
      setError(errorMessage(cause))
      // Reconcile an ambiguous remote outcome by reading the stored receipt.
      // Never repeat generation, upload, or speech on a failed acknowledgement.
      if (detail && (supportedWork(kind) || kind === 'cancel')) {
        try {
          const data = await request<CinematicDetail>('GET', path)
          if (current()) { accept(data); onChanged() }
        } catch { /* The original error remains visible and the user can refresh. */ }
      }
      return false
    } finally {
      if (current()) { epoch.current++; operation.current = null; setWork(null) }
    }
  }
  function create(body: NewFilm) { void run('create', () => task.run<CinematicDetail>(base, body)) }
  function edit(id: string, field: Exclude<keyof SceneText, 'id'>, value: string) {
    setDrafts(items => items.map(scene => scene.id === id ? { ...scene, [field]: value } : scene)); setNotice('')
  }
  function cite(citation: SourceCitation, resolution: SavedCitationResolution) { setReading({ citation, resolution }) }
  if (reading) return renderSource(reading.citation, reading.resolution, () => { returning.current = true; setReading(null) })
  return renderEditor(<div className="modal-body cv-studio">
    {task.controls}
    {error && <div className="cv-error" role="alert"><p>{error}</p>
      {detail ? <button type="button" className="text-button" disabled={busy} onClick={() => void run('load', () => request<CinematicDetail>('GET', path))}>
        {dirty ? '放弃修改并重新读取' : '重新读取任务和分镜'}</button> : initialVideoId && <button type="button" className="text-button" onClick={() => setRetry(n => n + 1)}>重试</button>}
    </div>}
    <EgressBlockedNotice error={error} />
    {work === 'load' && <p role="status">正在读取电影分镜…</p>}
    {!initialVideoId && !detail && <CreateFilm providers={providers} sources={sources} busy={busy} onCreate={create} />}
    {detail && <><header className="cv-heading"><label>视频标题<input value={title} disabled={busy} onChange={e => { setTitle(e.target.value); setNotice('') }} /></label>
      <p>第 {detail.revision} 版 · {detail.scenes.filter(s => s.clip?.approved).length} / {detail.scenes.length} 个镜头已批准{dirty && ' · 尚未保存'}</p></header>
      <VisualSettings providers={providers} visualId={visual?.id ?? ''} setVisualId={setVisualId} busy={busy} reference={reference} onReference={setReference} />
      {(active || supportedWork(work) || work === 'cancel') && <div className="cv-receipt" role="status">
        {active && <><span>{receiptLabel[active.kind]} · {statusLabel[active.status]}</span>
          <small>远端调用 {active.calls} 次{active.model && ` · ${active.model}`}</small>
          {active.status === 'uncertain' && <p>远端结果尚未确认，请先核对服务商记录。再次生成将发起新请求。</p>}</>}
        {supportedWork(work) && !remoteRunning && <span><Loader2 size={14} className="spin" />正在处理请求…</span>}
        {work === 'cancel' && <span>正在取消…</span>}
        {!task.running && (remoteRunning || supportedWork(work)) && <button type="button" className="button secondary" disabled={!remoteRunning || work === 'cancel'}
          onClick={() => void run('cancel', () => request<CinematicDetail>('POST', `${path}/cancel`, { revision: detail.revision }))}>取消当前任务</button>}
      </div>}
      <div className="cv-scenes">{detail.scenes.map((scene, index) => {
        const scenePath = `${path}/scenes/${scene.id}`
        const selected = picked?.from === 'scene' && picked.id === scene.id
        return <div key={scene.id} ref={selected ? evidenceRef : undefined}>
          <SceneReview scene={scene} draft={drafts[index]} index={index} scenePath={scenePath} busy={busy} dirty={dirty}
            canGenerate={!!visual} label={selected ? picked.label : undefined} onLabel={label => setPicked({ from: 'scene', id: scene.id, label })}
            onOpen={cite} onEdit={(field, value) => edit(scene.id, field, value)}
            onGenerate={() => { if (visual && !dirty) void run('generate', () => task.run<CinematicDetail>(`${scenePath}/generate`, {
              revision: detail.revision, provider_id: visual.id, seconds: CLIP_SECONDS,
              ...(reference?.send && { reference_image: reference.image }),
            })) }}
            onUpload={file => run('upload', async () => task.run<CinematicDetail>(`${scenePath}/upload`,
              { revision: detail.revision, video_base64: await fileBase64(file) }))}
            onApprove={approved => { if (scene.clip && !dirty) void run('approve', () => request<CinematicDetail>('POST', `${scenePath}/approve`,
              { revision: detail.revision, clip_id: scene.clip!.id, approved })) }} /></div>
      })}</div>
      <div className="cv-actions">{dirty && <button type="button" className="text-button" disabled={busy} onClick={() => { accept(detail); setError(''); setNotice('') }}>
        <RotateCcw size={13} />撤销修改</button>}
        <button type="button" className="button secondary" disabled={busy || !dirty || !valid}
          onClick={() => void run('save', () => request<CinematicDetail>('PATCH', path, { revision: detail.revision, title: title.trim(), scenes: drafts }))}>
          <Save size={14} />保存分镜</button></div>
      {dirty && !valid && <p className="cv-error" role="status">请填写视频标题，以及每幕的标题、视觉提示、旁白和字幕。</p>}
      {notice && <p role="status">{notice}</p>}
      <section aria-label="成片渲染" className="cv-render"><label>旁白连接<select value={voice?.id ?? ''} disabled={busy || !speech.length} onChange={e => setSpeechId(e.target.value)}>
        {!voice && <option value="">{speech.length ? '请选择旁白连接' : '尚未配置 OpenAI 兼容语音连接'}</option>}
        {speech.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        {!allApproved && <p className="cv-hint">逐幕预览并批准镜头素材后，即可渲染成片。</p>}
        <button className="button primary" type="button" disabled={busy || dirty || !voice || !allApproved}
          onClick={() => void run('render', () => task.run<CinematicDetail>(`${path}/render`, { revision: detail.revision, speech_provider_id: voice?.id }))}>
          <Clapperboard size={14} />渲染成片</button>
      </section>
      {detail.render && <>{detail.render.revision !== detail.revision && <p className="cv-hint">下方成片为第 {detail.render.revision} 版，当前分镜为第 {detail.revision} 版。</p>}
        <CinematicFilmPlayer path={`${path}/media`} render={detail.render} scenes={detail.render.revision === detail.revision ? detail.scenes : []}
          disabled={dirty || busy} playhead={playhead} onEvidence={(id, label) => setPicked({ from: 'film', id, label })} />
        {filmScene && filmCitation && <div ref={evidenceRef}><StudioSourceCitation citation={filmCitation} title="成片引用快照"
          versionLabel="查看本幕编排时的解析段落" className="cv-citation"
          path={`${path}/scenes/${filmScene.id}/citations/${filmCitation.label}/resolve`} onOpen={cite} /></div>}
      </>}
    </>}
  </div>, dirty || (!!work && !task.running))
}
