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

// R4-T12. The report plan inputs: the purpose changes what the outline is for,
// and the depth tier caps how many calls and bytes generation may spend. The
// preview is a local computation, so changing these never costs a model call.
export type ReportPurpose = 'learning' | 'decision' | 'brief'
export type ReportDepth = 'quick' | 'guided' | 'deep'
export const REPORT_PURPOSES: { value: ReportPurpose; label: string; hint: string }[] = [
  { value: 'learning', label: '学习理解', hint: '解释机制、反例与自测' },
  { value: 'decision', label: '决策判断', hint: '先给反证与风险，再给行动建议' },
  { value: 'brief', label: '快速判断', hint: '短版保留最大不确定性' },
]
export const REPORT_DEPTHS: { value: ReportDepth; label: string; hint: string }[] = [
  { value: 'quick', label: '快速判断', hint: '1 次调用，输入上限 6k' },
  { value: 'guided', label: '系统讲解', hint: '最多 3 次调用，输入上限 14k' },
  { value: 'deep', label: '深研专题', hint: '最多 8 次调用，输入上限 64k' },
]
export type ReportPlanSelections = ReturnType<typeof useReportPlanInputs>

export function useReportPlanInputs(initial?: { purpose?: ReportPurpose; depth?: ReportDepth; reader?: string; question?: string }) {
  const [purpose, setPurpose] = useState<ReportPurpose>(initial?.purpose ?? 'learning')
  const [depth, setDepth] = useState<ReportDepth>(initial?.depth ?? 'guided')
  const [reader, setReader] = useState(initial?.reader ?? '')
  const [question, setQuestion] = useState(initial?.question ?? '')
  return { purpose, depth, reader, question, setPurpose, setDepth, setReader, setQuestion }
}

export function ReportPlanInputs({ selections, disabled, noteCount, onPreview, busy }: {
  selections: ReportPlanSelections
  disabled: boolean
  noteCount: number
  onPreview: () => void
  busy: boolean
}) {
  const purpose = REPORT_PURPOSES.find(item => item.value === selections.purpose)
  const depth = REPORT_DEPTHS.find(item => item.value === selections.depth)
  return <fieldset className="studio-generation-plan" disabled={disabled}>
    <legend>报告计划</legend>
    <label>用途
      <select value={selections.purpose} disabled={disabled || busy}
        onChange={e => selections.setPurpose(e.currentTarget.value as ReportPurpose)}>
        {REPORT_PURPOSES.map(item => <option key={item.value} value={item.value}>{item.label} · {item.hint}</option>)}
      </select>
    </label>
    <label>深度
      <select value={selections.depth} disabled={disabled || busy}
        onChange={e => selections.setDepth(e.currentTarget.value as ReportDepth)}>
        {REPORT_DEPTHS.map(item => <option key={item.value} value={item.value}>{item.label} · {item.hint}</option>)}
      </select>
    </label>
    <label>读者
      <input value={selections.reader} disabled={disabled || busy} maxLength={40}
        placeholder="留空则按用途选择（如：决策者）"
        onChange={e => selections.setReader(e.currentTarget.value)} />
    </label>
    <label>要回答的问题
      <input value={selections.question} disabled={disabled || busy} maxLength={500}
        placeholder="留空则使用标题"
        onChange={e => selections.setQuestion(e.currentTarget.value)} />
    </label>
    <p data-testid="plan-inputs-hint">
      {purpose?.label} · {depth?.label}。本笔记本的 {noteCount} 条批注会作为只读证据进入计划，并标明读取/未读状态。
    </p>
    <button type="button" disabled={disabled || busy} onClick={onPreview}>
      {busy ? '正在计算计划…' : '预览并确认大纲（不调用模型）'}
    </button>
  </fieldset>
}
