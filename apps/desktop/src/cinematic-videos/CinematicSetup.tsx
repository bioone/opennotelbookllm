import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Clapperboard } from 'lucide-react'
import { errorMessage } from '../api'
import { StudioModelPicker, StudioSourcePicker, useStudioGenerationInputs } from '../StudioGenerationInputs'
import type { Provider, Source } from '../types'
import { CLIP_SECONDS, VISUAL_MODEL, fileBase64, type ReferenceImage } from './contracts'

export type NewFilm = { title: string; source_ids: string[]; prompt?: string; provider_id: string }
export function CreateFilm({ providers, sources, busy, onCreate }: {
  providers: Provider[]; sources: Source[]; busy: boolean; onCreate: (data: NewFilm) => void
}) {
  const inputs = useStudioGenerationInputs(sources, providers)
  const [title, setTitle] = useState(''), [prompt, setPrompt] = useState('')
  const ready = !busy && !!title.trim() && !!inputs.model && inputs.selected.length > 0
  function submit(e: FormEvent) {
    e.preventDefault()
    if (ready && inputs.model) onCreate({ title: title.trim(), source_ids: inputs.selected.map(item => item.id),
      provider_id: inputs.model.id, ...(prompt.trim() && { prompt: prompt.trim() }) })
  }
  return <form className="cv-create" onSubmit={submit}>
    <label>视频标题<input value={title} required disabled={busy} onChange={e => setTitle(e.target.value)} /></label>
    <StudioModelPicker inputs={inputs} label="分镜模型" disabled={busy} />
    <label>创作要求<textarea rows={2} value={prompt} disabled={busy} placeholder="选填，说明希望通过哪些场景呈现资料" onChange={e => setPrompt(e.target.value)} /></label>
    <StudioSourcePicker inputs={inputs} disabled={busy} />
    <button className="button primary" type="submit" disabled={!ready}><Clapperboard size={14} />{busy ? '正在生成分镜…' : '生成电影分镜'}</button>
  </form>
}

export type SelectedReference = { name: string; image: ReferenceImage; send: boolean }
export function VisualSettings({ providers, visualId, setVisualId, busy, reference, onReference }: {
  providers: Provider[]; visualId: string; setVisualId: (id: string) => void; busy: boolean
  reference: SelectedReference | null; onReference: (reference: SelectedReference | null) => void
}) {
  const gemini = providers.filter(provider => provider.kind === 'gemini')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const latest = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => () => { latest.current++ }, [])
  async function choose(file?: File) {
    const ticket = ++latest.current
    onReference(null); setError(''); setLoading(!!file)
    if (!file) return
    try {
      const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer())
      const png = [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => signature[index] === value)
      const jpeg = signature[0] === 255 && signature[1] === 216 && signature[2] === 255
      if (!png && !jpeg) throw new Error('请选择有效的 PNG 或 JPEG 参考图。')
      if (file.size > 2 * 1024 * 1024) throw new Error('参考图超过 2 MiB，请选择较小的图片。')
      const image: ReferenceImage = { mime_type: png ? 'image/png' : 'image/jpeg', data_base64: await fileBase64(file) }
      if (ticket === latest.current) onReference({ name: file.name, image, send: false })
    } catch (cause) { if (ticket === latest.current) setError(errorMessage(cause)) }
    finally { if (ticket === latest.current) setLoading(false) }
  }
  return <section className="cv-settings" aria-label="视觉生成设置">
    <h4>视觉生成设置</h4>
    <label>视觉生成连接<select value={visualId} disabled={busy || !gemini.length} onChange={e => {
      setVisualId(e.target.value)
      if (reference?.send) onReference({ ...reference, send: false })
    }}>
      {!visualId && <option value="">{gemini.length ? '请选择连接' : '尚未配置 Gemini 连接'}</option>}
      {gemini.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    <p>模型 <strong>{VISUAL_MODEL}</strong> · 每镜头 1 次生成请求 · <span aria-label="镜头时长">{CLIP_SECONDS} 秒</span> · 720p（16∶9）</p>
    <p className="cv-hint">点击对应镜头的生成按钮才会提交请求。实际费用以视觉服务商的账单为准。</p>
    <label>人物参考图<input ref={input} aria-label="人物参考图" type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" disabled={busy}
      onChange={e => void choose(e.currentTarget.files?.[0])} /></label>
    {loading && <p role="status">正在读取本地参考图…</p>}
    {error && <p role="alert" className="cv-error">{error}</p>}
    {reference && <div className="cv-reference"><img src={`data:${reference.image.mime_type};base64,${reference.image.data_base64}`} alt="本次选择的参考图" />
      <div><strong>{reference.name}</strong><label><input type="checkbox" aria-label="发送参考图用于生成" checked={reference.send} disabled={busy}
        onChange={e => onReference({ ...reference, send: e.currentTarget.checked })} />发送参考图用于生成</label>
        <p className="cv-hint">勾选后，本次打开工作室期间生成的镜头会随请求发送这张图片。</p>
        <button type="button" className="text-button" disabled={busy} onClick={() => { if (input.current) input.current.value = ''; void choose() }}>移除参考图</button>
      </div></div>}
  </section>
}
