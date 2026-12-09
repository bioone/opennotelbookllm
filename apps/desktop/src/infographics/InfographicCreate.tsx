import { useState, type FormEvent } from 'react'
import { ChartNoAxesCombined, Loader2 } from 'lucide-react'
import { StudioModelPicker, StudioSourcePicker, useStudioGenerationInputs } from '../StudioGenerationInputs'
import type { Provider, Source } from '../types'
import type { InfographicCreateInput, InfographicOrientation, InfographicStyle } from './contracts'
import './infographic-create.css'

export function InfographicLook({ orientation, style, disabled, onOrientation, onStyle }: {
  orientation: InfographicOrientation; style: InfographicStyle; disabled: boolean
  onOrientation: (value: InfographicOrientation) => void; onStyle: (value: InfographicStyle) => void
}) {
  return <div className="infographic-look">
    <label>画布方向<select disabled={disabled} value={orientation} onChange={e => onOrientation(e.currentTarget.value as InfographicOrientation)}>
      <option value="portrait">纵向</option><option value="landscape">横向</option><option value="square">正方形</option>
    </select></label>
    <label>视觉风格<select disabled={disabled} value={style} onChange={e => onStyle(e.currentTarget.value as InfographicStyle)}>
      <option value="editorial">杂志编排</option><option value="technical">技术图解</option><option value="warm">暖色叙事</option>
    </select></label>
  </div>
}

export function InfographicCreate({ sources, providers, busy, onCreate }: {
  sources: Source[]; providers: Provider[]; busy: boolean; onCreate: (input: InfographicCreateInput) => void
}) {
  const choices = useStudioGenerationInputs(sources, providers)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [language, setLanguage] = useState('')
  const [orientation, setOrientation] = useState<InfographicOrientation>('portrait')
  const [style, setStyle] = useState<InfographicStyle>('editorial')
  const [detail, setDetail] = useState<InfographicCreateInput['detail']>('standard')
  const ready = !busy && !!title.trim() && !!choices.model && choices.selected.length > 0
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || !choices.model) return
    const brief = prompt.trim(), locale = language.trim()
    onCreate({ title: title.trim(), provider_id: choices.model.id, source_ids: choices.selected.map(source => source.id),
      orientation, detail, style, ...(brief ? { prompt: brief } : {}), ...(locale ? { language: locale } : {}) })
  }
  return <form className="infographic-create" onSubmit={submit}>
    <label>信息图标题<input value={title} required disabled={busy} onChange={e => setTitle(e.target.value)} placeholder="例如：水质指标年度变化" /></label>
    <label>创作要求<textarea rows={2} disabled={busy} value={prompt} onChange={e => setPrompt(e.target.value)}
      placeholder="选填，例如：重点比较上游和下游的差异" /></label>
    <StudioModelPicker inputs={choices} label="生成模型" disabled={busy} />
    <div className="infographic-create-settings">
      <label>输出语言<input value={language} disabled={busy} onChange={e => setLanguage(e.target.value)} placeholder="选填，例如：简体中文" /></label>
      <label>详略<select value={detail} disabled={busy} onChange={e => setDetail(e.currentTarget.value as InfographicCreateInput['detail'])}>
        <option value="concise">简明</option><option value="standard">标准</option><option value="detailed">详细</option>
      </select></label>
    </div>
    <InfographicLook orientation={orientation} style={style} disabled={busy} onOrientation={setOrientation} onStyle={setStyle} />
    <StudioSourcePicker inputs={choices} disabled={busy} />
    <footer><span>{choices.model ? `已选 ${choices.selected.length} 份来源` : '请在「模型与设置」中配置对话模型。'}</span>
      <button type="submit" className="button primary" disabled={!ready}>
        {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <ChartNoAxesCombined size={15} aria-hidden="true" />}
        {busy ? '正在生成…' : '生成信息图'}
      </button>
    </footer>
  </form>
}
