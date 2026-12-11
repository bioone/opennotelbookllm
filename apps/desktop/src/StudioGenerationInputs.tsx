import { useState } from 'react'
import type { Provider, Source } from './types'
import './studio-generation.css'
export const STUDIO_SOURCE_LIMIT = 16
export type StudioPreset = { title: string; sourceIds: string[] }

export function useStudioGenerationInputs(sources: Source[], providers: Provider[], initial?: { source_ids: string[]; provider_id?: string }) {
  const ready = sources.filter(source => source.status === 'ready' && source.chunk_count > 0)
  const models = providers.filter(provider => provider.chat_model.trim())
  const [ids, setIds] = useState(initial?.source_ids ?? [])
  const [modelId, setModelId] = useState(initial?.provider_id ?? models.find(provider => provider.is_default)?.id ?? models[0]?.id ?? '')
  const selected = ready.filter(source => ids.includes(source.id))
  const model = models.find(provider => provider.id === modelId)
  function choose(id: string, checked: boolean) {
    setIds(previous => checked ? [...new Set([...previous, id])] : previous.filter(item => item !== id))
  }
  return { ready, selected, models, model, setModelId, choose }
}
export type GenerationInputs = ReturnType<typeof useStudioGenerationInputs>

export function StudioModelPicker({ inputs, label, disabled }: { inputs: GenerationInputs; label: string; disabled: boolean }) {
  return <label>{label}<select value={inputs.model?.id ?? ''} disabled={disabled || !inputs.models.length}
    onChange={e => inputs.setModelId(e.target.value)}>
    {!inputs.model && <option value="">{inputs.models.length ? '请选择模型' : '尚未配置对话模型'}</option>}
    {inputs.models.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.chat_model}</option>)}
  </select></label>
}

export function StudioSourcePicker({ inputs, disabled }: { inputs: GenerationInputs; disabled: boolean }) {
  return <fieldset className="studio-generation-sources" disabled={disabled}><legend>选择来源</legend>
    {inputs.ready.map(source => {
      const checked = inputs.selected.some(item => item.id === source.id)
      return <label key={source.id}><input type="checkbox" checked={checked} disabled={!checked && inputs.selected.length >= STUDIO_SOURCE_LIMIT}
        onChange={e => inputs.choose(source.id, e.currentTarget.checked)} /><span>{source.title}</span></label>
    })}
    {!inputs.ready.length && <p>请先为本笔记本添加可读取正文的资料。</p>}
  </fieldset>
}
