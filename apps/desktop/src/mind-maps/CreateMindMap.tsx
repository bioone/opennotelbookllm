import { useState, type FormEvent } from 'react'
import { GitBranch, Loader2 } from 'lucide-react'
import type { Provider, Source } from '../types'
import { STUDIO_SOURCE_LIMIT, StudioModelPicker, StudioSourcePicker, useStudioGenerationInputs, type StudioPreset } from '../StudioGenerationInputs'

export type MindMapRequest = { title: string; source_ids: string[]; provider_id: string }

export function CreateMindMap({ sources, providers, preset, busy, onGenerate }: {
  sources: Source[]; providers: Provider[]; preset?: StudioPreset; busy: boolean; onGenerate: (input: MindMapRequest) => void
}) {
  const inputs = useStudioGenerationInputs(sources, providers, preset && { source_ids: preset.sourceIds })
  const [title, setTitle] = useState(preset?.title ?? '')
  const { selected, model } = inputs
  const enabled = !!title.trim() && selected.length > 0 && !!model && !busy
  function submit(event: FormEvent) {
    event.preventDefault()
    if (enabled && model) onGenerate({ title: title.trim(), source_ids: selected.map(source => source.id), provider_id: model.id })
  }
  return <form className="mm-create" onSubmit={submit}>
    <div className="mm-form-fields">
      <label>导图标题<input required disabled={busy} value={title} onChange={e => setTitle(e.target.value)} placeholder="要梳理的主题" /></label>
      <StudioModelPicker inputs={inputs} label="生成模型" disabled={busy} />
    </div>
    <StudioSourcePicker inputs={inputs} disabled={busy} />
    <footer className="mm-form-footer"><p>{model ? `已选 ${selected.length} 份来源，最多 ${STUDIO_SOURCE_LIMIT} 份。` : '请先在「模型与设置」中配置对话模型。'}</p>
      <button className="button primary" type="submit" disabled={!enabled}>
        {busy ? <Loader2 className="spin" size={15} /> : <GitBranch size={15} />}{busy ? '正在生成…' : '生成思维导图'}
      </button>
    </footer>
  </form>
}
