import { useState, type FormEvent } from 'react'
import { BookOpen, Loader2 } from 'lucide-react'
import { StudioModelPicker, StudioSourcePicker, useStudioGenerationInputs } from '../StudioGenerationInputs'
import type { Provider, Source } from '../types'
import './overview-generation.css'

export type OverviewGenerationInput = {
  title: string; focus?: string; source_ids: string[]; provider_id: string; chapter_count: number
}

export function OverviewGeneration({ sources, providers, busy, onGenerate }: {
  sources: Source[]; providers: Provider[]; busy: boolean; onGenerate: (input: OverviewGenerationInput) => void
}) {
  const choices = useStudioGenerationInputs(sources, providers)
  const [title, setTitle] = useState('')
  const [focus, setFocus] = useState('')
  const [count, setCount] = useState('3')
  const chapters = Number(count)
  const ready = !busy && !!title.trim() && !!choices.model && choices.selected.length > 0
    && Number.isInteger(chapters) && chapters >= 2 && chapters <= 6
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || !choices.model) return
    const topic = focus.trim()
    onGenerate({ title: title.trim(), ...(topic ? { focus: topic } : {}),
      source_ids: choices.selected.map(source => source.id), provider_id: choices.model.id, chapter_count: chapters })
  }
  return <form className="overview-generation" onSubmit={submit}>
    <label>概览标题<input required disabled={busy} value={title} placeholder="例如：水质监测入门"
      onChange={event => setTitle(event.target.value)} /></label>
    <label>学习重点<textarea rows={2} disabled={busy} value={focus} placeholder="选填，例如：比较不同检测方法的适用条件"
      onChange={event => setFocus(event.target.value)} /></label>
    <div className="overview-generation-settings">
      <StudioModelPicker inputs={choices} label="生成模型" disabled={busy} />
      <label>章节数量<input type="number" required min={2} max={6} step={1} disabled={busy} value={count}
        onChange={event => setCount(event.target.value)} /></label>
    </div>
    <StudioSourcePicker inputs={choices} disabled={busy} />
    <footer><span>{choices.model ? `已选 ${choices.selected.length} 份来源` : '请在「模型与设置」中配置对话模型。'}</span>
      <button type="submit" className="button primary" disabled={!ready}>
        {busy ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <BookOpen size={15} aria-hidden="true" />}
        {busy ? '正在生成…' : '生成学习概览'}
      </button>
    </footer>
  </form>
}
