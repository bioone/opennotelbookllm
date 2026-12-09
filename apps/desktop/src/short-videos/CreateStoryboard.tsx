import { useState, type FormEvent } from 'react'
import { Clapperboard, Loader2 } from 'lucide-react'
import type { Provider, Source } from '../types'
import { StudioModelPicker, StudioSourcePicker, useStudioGenerationInputs } from '../StudioGenerationInputs'
import type { CreateShortVideo, Orientation, SlideSelection } from './contracts'

export function OrientationField({ value, disabled, onChange }: { value: Orientation; disabled: boolean; onChange: (value: Orientation) => void }) {
  return <label>画幅<select value={value} disabled={disabled} onChange={e => onChange(e.currentTarget.value as Orientation)}>
    <option value="portrait">竖屏 9∶16</option><option value="landscape">横屏 16∶9</option>
  </select></label>
}

export function CreateStoryboard({ sources, providers, deck, busy, onCreate }: {
  sources: Source[]; providers?: Provider[]; deck?: SlideSelection; busy: boolean; onCreate: (body: CreateShortVideo) => void
}) {
  const inputs = useStudioGenerationInputs(sources, providers ?? [], deck ? { source_ids: [deck.sourceId] } : undefined)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [count, setCount] = useState('3')
  const [orientation, setOrientation] = useState<Orientation>('portrait')
  const [pageIds, setPageIds] = useState<string[]>([])
  const deckSelected = !!deck && inputs.selected.some(source => source.id === deck.sourceId)
  const picker = { ...inputs, choose: (id: string, checked: boolean) => {
    inputs.choose(id, checked)
    if (!checked && id === deck?.sourceId) setPageIds([])
  } }
  const number = Number(count)
  const canSubmit = !busy && !!title.trim() && inputs.selected.length > 0 && (!providers || !!inputs.model) &&
    Number.isInteger(number) && number >= 2 && number <= 4
  function generate(event: FormEvent) {
    event.preventDefault()
    if (!canSubmit) return
    const selectedPageIds = deck?.pages.filter(page => pageIds.includes(page.id)).map(page => page.id) ?? []
    onCreate({ title: title.trim(), source_ids: inputs.selected.map(source => source.id), orientation, scene_count: number,
      ...(prompt.trim() && { prompt: prompt.trim() }), ...(inputs.model && { provider_id: inputs.model.id }),
      ...(deck && deckSelected && selectedPageIds.length > 0 && { slide_deck_id: deck.id, slide_page_ids: selectedPageIds }) })
  }
  return <form className="sv-create" onSubmit={generate}>
    <label>短视频标题<input required disabled={busy} value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：两项观测的差异" /></label>
    <label>创作要求<textarea rows={2} value={prompt} disabled={busy} onChange={e => setPrompt(e.target.value)} placeholder="选填，说明视频要回答的问题或希望强调的发现" /></label>
    <div className="sv-form-row"><OrientationField value={orientation} onChange={setOrientation} disabled={busy} />
      <label>分镜数量<input type="number" min={2} max={4} step={1} required disabled={busy} value={count} onChange={e => setCount(e.target.value)} /></label>
      {providers && <StudioModelPicker inputs={inputs} label="分镜模型" disabled={busy} />}</div>
    <StudioSourcePicker inputs={picker} disabled={busy} />
    {deckSelected && deck && <fieldset className="sv-pages" disabled={busy}><legend>参考幻灯片</legend>
      {deck.pages.map(page => <label key={page.id}><input type="checkbox" checked={pageIds.includes(page.id)}
        disabled={pageIds.length >= 16 && !pageIds.includes(page.id)} onChange={e => {
          const checked = e.currentTarget.checked
          setPageIds(ids => checked ? [...ids, page.id] : ids.filter(id => id !== page.id))
        }} />第 {page.position} 页</label>)}
    </fieldset>}
    <footer className="sv-actions"><span>{providers && !inputs.model ? '请先在「模型与设置」中配置对话模型。' : `已选 ${inputs.selected.length} 份来源`}</span>
      <button type="submit" className="button primary" disabled={!canSubmit}>{busy ? <Loader2 size={14} className="spin" /> : <Clapperboard size={14} />}
        {busy ? '正在生成分镜…' : '生成分镜'}</button>
    </footer>
  </form>
}
