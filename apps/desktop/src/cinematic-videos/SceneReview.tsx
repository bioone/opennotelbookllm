import { useRef, useState } from 'react'
import { errorMessage } from '../api'
import { StudioSourceCitation } from '../StudioSourceCitation'
import type { SavedCitationResolution, SourceCitation } from '../types'
import { CinematicClipPreview } from './CinematicMedia'
import type { CinematicScene, SceneText } from './contracts'

const fields = { title: '镜头标题', visual_prompt: '视觉提示', narration: '旁白', subtitle: '字幕' } as const
type Field = keyof typeof fields
export function SceneReview({ scene, draft, index, scenePath, busy, dirty, canGenerate, label, onLabel, onOpen, onEdit, onGenerate, onUpload, onApprove }: {
  scene: CinematicScene; draft: SceneText; index: number; scenePath: string; busy: boolean; dirty: boolean; canGenerate: boolean; label?: number
  onLabel: (label: number) => void; onOpen: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  onEdit: (field: Field, value: string) => void; onGenerate: () => void; onUpload: (file: File) => Promise<boolean>; onApprove: (approved: boolean) => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [viewed, setViewed] = useState('')
  const picker = useRef<HTMLInputElement>(null)
  const number = index + 1, clip = scene.clip
  const snapshot = scene.citations.find(citation => citation.label === label)
  const locked = busy || dirty
  function select(value?: File) {
    setFile(null); setError('')
    if (!value) return
    if (value.size === 0 || value.size > 16 * 1024 * 1024 || (!/\.mp4$/i.test(value.name) && value.type !== 'video/mp4')) {
      setError('请选择不超过 16 MiB 的非空 MP4 文件。'); return
    }
    setFile(value)
  }
  async function upload() {
    if (locked || !file) return
    try {
      if (await onUpload(file)) {
        if (picker.current) picker.current.value = ''
        setFile(null)
      }
    } catch (cause) { setError(errorMessage(cause)) }
  }
  return <section className="cv-scene" aria-label={`镜头 ${number}`}>
    <header><strong>镜头 {number}</strong><span>{clip?.approved ? '已批准' : clip ? '待审核' : '待添加素材'}</span></header>
    <div className="cv-scene-fields">{(Object.keys(fields) as Field[]).map(field => <label key={field}>{fields[field]}
      {field === 'title' ? <input value={draft[field]} disabled={busy} onChange={e => onEdit(field, e.target.value)} />
        : <textarea rows={2} value={draft[field]} disabled={busy} onChange={e => onEdit(field, e.target.value)} />}</label>)}</div>
    <div className="cv-citations">{scene.citations.map(citation => <button key={citation.label} type="button" disabled={busy}
      aria-label={`核对引用 ${citation.label} ${citation.source_title}`} aria-pressed={label === citation.label} onClick={() => onLabel(citation.label)}>
      [{citation.label}] {citation.source_title}{citation.page != null && ` · 第 ${citation.page} 页`}</button>)}</div>
    {snapshot && <StudioSourceCitation citation={snapshot} path={`${scenePath}/citations/${snapshot.label}/resolve`}
      title="镜头引用快照" versionLabel="查看设计镜头时的解析段落" className="cv-citation" onOpen={onOpen} />}
    <div className="cv-shot-inputs"><button type="button" className="button secondary" disabled={locked || !canGenerate} onClick={onGenerate}>生成镜头素材</button>
      <label>本地镜头素材<input ref={picker} type="file" accept="video/mp4,.mp4" disabled={locked} onChange={e => select(e.currentTarget.files?.[0])} /></label>
      <button type="button" className="button secondary" disabled={locked || !file} onClick={() => void upload()}>导入本地 MP4</button></div>
    {error && <p className="cv-error" role="alert">{error}</p>}
    {clip && <><p className="cv-hint">{clip.origin === 'generated' ? `模型生成 · ${clip.model ?? '视觉生成连接'}` : '本地导入'} · {clip.width} × {clip.height} · {(clip.duration_ms / 1000).toFixed(2)} 秒</p>
      <CinematicClipPreview key={clip.id + clip.sha256} path={`${scenePath}/media`} clip={clip}
        onReviewReady={id => { if (id === clip.id) setViewed(id + clip.sha256) }} />
      <button type="button" className={clip.approved ? 'text-button' : 'button secondary'} disabled={locked || (!clip.approved && viewed !== clip.id + clip.sha256)}
        onClick={() => onApprove(!clip.approved)}>{clip.approved ? '撤销批准' : '批准这个镜头'}</button>
    </>}
  </section>
}
