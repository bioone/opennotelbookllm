import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Clapperboard, Loader2, RotateCcw, Save } from 'lucide-react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { CreateStoryboard, OrientationField } from './short-videos/CreateStoryboard'
import { StoryboardScene } from './short-videos/StoryboardScene'
import { VideoPreview } from './short-videos/VideoPreview'
import type { CreateShortVideo, Orientation, SceneDraft, ShortVideoDetail, SlideSelection } from './short-videos/contracts'
import type { Provider, SavedCitationResolution, Source, SourceCitation } from './types'
import './short-videos/studio.css'

function payload(orientation: Orientation, scenes: SceneDraft[]) {
  return { orientation, scenes: scenes.filter(scene => scene.included).map(({ id, narration, subtitle }) => ({ id, narration, subtitle })) }
}
const draftScenes = (detail: ShortVideoDetail): SceneDraft[] => detail.scenes.map(scene => ({ ...scene, included: true }))

function invalidDraft(scenes: SceneDraft[]) {
  const count = scenes.filter(scene => scene.included).length
  if (count < 2 || count > 4) return '请选择 2–4 幕。'
  for (const [index, scene] of scenes.entries()) {
    if (!scene.included) continue
    if (!scene.narration.trim() || [...scene.narration].length > 420) return `第 ${index + 1} 场旁白需填写 1–420 个字符。`
    if (!scene.subtitle.trim() || [...scene.subtitle].length > 120) return `第 ${index + 1} 场字幕需填写 1–120 个字符。`
    if (/\p{Cc}/u.test(scene.narration) || /\p{Cc}/u.test(scene.subtitle)) return `第 ${index + 1} 场旁白和字幕请使用单行文字。`
    if (scene.subtitle.includes('-->')) return `请移除第 ${index + 1} 场字幕中的时间标记。`
  }
  return ''
}

export function ShortVideoStudio({ notebookId, initialVideoId, sources, providers, initialSlideDeck, onChanged, renderEditor, renderSource }: {
  notebookId: string; initialVideoId?: string; sources: Source[]; providers?: Provider[]; initialSlideDeck?: SlideSelection
  onChanged: () => void; renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderSource: (citation: SourceCitation, result: SavedCitationResolution, onReturn: () => void) => ReactNode
}) {
  const task = useStudioTask(notebookId)
  const base = `/api/notebooks/${notebookId}/short-videos`
  const [detail, setDetail] = useState<ShortVideoDetail | null>(null)
  const [orientation, setOrientation] = useState<Orientation>('portrait')
  const [scenes, setScenes] = useState<SceneDraft[]>([])
  const [work, setWork] = useState<'load' | 'create' | 'save' | 'render' | null>(initialVideoId ? 'load' : null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)
  const [picked, setPicked] = useState<{ sceneId: string; label: number } | null>(null)
  const [reading, setReading] = useState<{ citation: SourceCitation; result: SavedCitationResolution } | null>(null)
  const selectedScene = useRef<HTMLDivElement>(null)
  const returning = useRef(false)
  const pending = useRef(false)
  const alive = useRef(false)
  const path = `${base}/${detail?.id ?? initialVideoId}`
  const busy = !!work
  const chosen = scenes.filter(scene => scene.included)
  const problem = invalidDraft(scenes)
  const dirty = !!detail && JSON.stringify(payload(orientation, scenes)) !== JSON.stringify(payload(detail.orientation, draftScenes(detail)))

  function accept(value: ShortVideoDetail) {
    setDetail(value); setOrientation(value.orientation); setScenes(draftScenes(value))
    setPicked(last => last && value.scenes.some(scene => scene.id === last.sceneId) ? last : null)
  }
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!initialVideoId) return
    let active = true
    setWork('load'); setError('')
    request<ShortVideoDetail>('GET', `${base}/${initialVideoId}`).then(value => { if (active) accept(value) })
      .catch(cause => { if (active) setError(errorMessage(cause)) }).finally(() => { if (active) setWork(null) })
    return () => { active = false }
  }, [base, initialVideoId, reload])
  useEffect(() => {
    if (!reading && returning.current) {
      returning.current = false
      selectedScene.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [reading])

  async function run(task: 'create' | 'save' | 'render' | 'load', action: () => Promise<ShortVideoDetail>) {
    if (pending.current) return
    pending.current = true; setWork(task); setError(''); setNotice('')
    try {
      const value = await action()
      if (!alive.current) return
      accept(value)
      if (task !== 'load') onChanged()
      if (task === 'save') setNotice(`已保存第 ${value.revision} 版分镜。`)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { pending.current = false; if (alive.current) setWork(null) }
  }
  function generate(body: CreateShortVideo) { void run('create', () => task.run<ShortVideoDetail>(base, body)) }
  function edit(id: string, patch: Partial<Pick<SceneDraft, 'included' | 'narration' | 'subtitle'>>) {
    setNotice('')
    setScenes(items => items.map(item => item.id === id ? { ...item, ...patch } : item))
  }
  function move(from: number, direction: number) {
    setNotice('')
    setScenes(items => {
      const to = from + direction
      if (to < 0 || to >= items.length) return items
      const reordered = [...items]
      const [scene] = reordered.splice(from, 1)
      reordered.splice(to, 0, scene)
      return reordered
    })
  }
  if (reading) return renderSource(reading.citation, reading.result, () => { returning.current = true; setReading(null) })
  return renderEditor(<div className="modal-body sv-studio">
    {task.controls}
    {error && <div className="sv-error" role="alert"><p>{error}</p>{detail
      ? <button type="button" className="text-button" disabled={busy} onClick={() => void run('load', () => request<ShortVideoDetail>('GET', path))}>
        {dirty ? '放弃修改并重新读取' : '重新读取已保存版本'}</button>
      : initialVideoId && <button type="button" className="text-button" onClick={() => setReload(n => n + 1)}>重试</button>}</div>}
    {work === 'load' && <p role="status">正在读取短视频…</p>}
    {!initialVideoId && !detail && <CreateStoryboard sources={sources} providers={providers} deck={initialSlideDeck} busy={busy} onCreate={generate} />}
    {detail && <><header className="sv-heading"><div><h3>{detail.title}</h3>
      <p>分镜第 {detail.revision} 版 · 已选 {chosen.length} / {scenes.length} 幕{dirty && ' · 尚未保存'}</p></div>
      <OrientationField value={orientation} disabled={busy} onChange={value => { setOrientation(value); setNotice('') }} /></header>
      <div className="sv-scene-list">{scenes.map((scene, index) => <div key={scene.id} ref={picked?.sceneId === scene.id ? selectedScene : undefined}>
        <StoryboardScene scene={scene} index={index} count={scenes.length} busy={busy} path={path}
          selectedLabel={picked?.sceneId === scene.id ? picked.label : undefined}
          onCitation={label => setPicked({ sceneId: scene.id, label })} onOpen={(citation, result) => setReading({ citation, result })}
          onText={(key, value) => edit(scene.id, { [key]: value })} onSelect={included => edit(scene.id, { included })} onMove={step => move(index, step)} />
      </div>)}</div>
      {chosen.length < scenes.length && <p className="sv-hint">保存后将移除未采用的 {scenes.length - chosen.length} 幕。</p>}
      {problem && <p className="sv-error" role="status">{problem}</p>}
      <div className="sv-actions">
        {dirty && <button type="button" className="text-button" disabled={busy} onClick={() => { accept(detail); setError(''); setNotice('') }}><RotateCcw size={13} />撤销修改</button>}
        <button type="button" className="button secondary" disabled={!dirty || !!problem || busy}
          onClick={() => void run('save', () => request<ShortVideoDetail>('PATCH', path, { revision: detail.revision, ...payload(orientation, scenes) }))}>
          <Save size={14} />保存分镜</button>
        <button type="button" className="button primary" disabled={dirty || !!problem || busy}
          onClick={() => void run('render', () => task.run<ShortVideoDetail>(`${path}/render`, { revision: detail.revision }))}>
          {work === 'render' ? <Loader2 size={14} className="spin" /> : <Clapperboard size={14} />}
          {work === 'render' ? '正在渲染…' : '渲染短视频'}</button>
      </div>
      {notice && <p role="status" className="sv-hint">{notice}</p>}
      {detail.render && <>{detail.render.revision !== detail.revision && <p className="sv-hint">当前分镜为第 {detail.revision} 版。下方成片来自第 {detail.render.revision} 版。</p>}
        <VideoPreview path={path} render={detail.render} orientation={detail.orientation} disabled={busy || dirty} /></>}
    </>}
  </div>, (busy && !task.running) || dirty)
}
