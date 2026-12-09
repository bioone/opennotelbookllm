import { useState, type FormEvent } from 'react'
import { ClipboardList, Loader2 } from 'lucide-react'
import { StudioModelPicker, StudioSourcePicker, useStudioGenerationInputs, type StudioPreset } from '../StudioGenerationInputs'
import type { Provider, QuizKind, Source } from '../types'

const kindLabels: Record<QuizKind, string> = { single_choice: '单选题', multiple_choice: '多选题', fill_blank: '填空题' }
const kinds = Object.keys(kindLabels) as QuizKind[]
export type QuizGenerationInput = { title: string; source_ids: string[]; provider_id: string; question_count: number; kinds: QuizKind[] }

export function QuizGeneration({ sources, providers, title: existingTitle, preset, initial, busy, onGenerate, onCancel }: {
  sources: Source[]; providers: Provider[]; title?: string; preset?: StudioPreset; initial?: QuizGenerationInput
  busy: boolean; onGenerate: (input: QuizGenerationInput) => void; onCancel?: () => void
}) {
  const choices = useStudioGenerationInputs(sources, providers, initial ?? (preset && { source_ids: preset.sourceIds }))
  const [title, setTitle] = useState(existingTitle ?? preset?.title ?? '')
  const [count, setCount] = useState(String(initial?.question_count ?? 3))
  const [selected, setSelected] = useState(initial?.kinds ?? kinds)
  const total = Number(count)
  const ready = !busy && !!title.trim() && !!choices.model && !!choices.selected.length && !!selected.length &&
    Number.isInteger(total) && total >= 3 && total <= 12
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!ready || !choices.model) return
    onGenerate({ title: title.trim(), provider_id: choices.model.id, source_ids: choices.selected.map(source => source.id),
      question_count: total, kinds: selected })
  }
  return <form className="quiz-generate" onSubmit={submit}>
    {existingTitle && <header><h3>{existingTitle}</h3><p>新题将保存为新版本，以前的作答记录仍可查看。</p></header>}
    <div className="quiz-fields">
      {!existingTitle && <label>测验标题<input required disabled={busy} value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：监测数据自测" /></label>}
      <StudioModelPicker inputs={choices} label="出题模型" disabled={busy} />
      <label>题目数量<input type="number" min={3} max={12} step={1} required value={count} disabled={busy} onChange={e => setCount(e.target.value)} /></label>
    </div>
    <fieldset className="quiz-kinds" disabled={busy}><legend>题型</legend>
      {kinds.map(kind => <label key={kind}><input type="checkbox" checked={selected.includes(kind)} onChange={e => {
        const checked = e.currentTarget.checked
        setSelected(items => checked ? [...items, kind] : items.filter(item => item !== kind))
      }} />{kindLabels[kind]}</label>)}
    </fieldset>
    <StudioSourcePicker inputs={choices} disabled={busy} />
    <footer className="quiz-actions"><span>{choices.model ? `已选 ${choices.selected.length} 份来源` : '请先在「模型与设置」配置对话模型。'}</span>
      {onCancel && <button type="button" className="text-button" disabled={busy} onClick={onCancel}>取消</button>}
      <button className="button primary" disabled={!ready}>{busy ? <Loader2 className="spin" size={15} /> : <ClipboardList size={15} />}
        {busy ? '正在出题…' : existingTitle ? '生成新版本' : '生成测验'}</button>
    </footer>
  </form>
}
