import { ArrowDown, ArrowUp } from 'lucide-react'
import { StudioSourceCitation } from '../StudioSourceCitation'
import type { SavedCitationResolution, SourceCitation } from '../types'
import type { SceneDraft } from './contracts'

export function StoryboardScene({ scene, index, count, busy, path, selectedLabel, onCitation, onOpen, onSelect, onText, onMove }: {
  scene: SceneDraft; index: number; count: number; busy: boolean; path: string; selectedLabel?: number
  onCitation: (label: number) => void; onOpen: (citation: SourceCitation, result: SavedCitationResolution) => void
  onSelect: (included: boolean) => void; onText: (key: 'narration' | 'subtitle', value: string) => void; onMove: (direction: number) => void
}) {
  const number = index + 1
  const citation = scene.citations.find(item => item.label === selectedLabel)
  return <section className="sv-scene" data-included={scene.included} aria-label={`分镜 ${number}`}>
    <header><label className="sv-include"><input type="checkbox" aria-label={`采用第 ${number} 场`} disabled={busy} checked={scene.included}
      onChange={e => onSelect(e.currentTarget.checked)} /><span>第 {number} 场</span></label>
      <strong>{scene.title}</strong><div className="sv-reorder">
        <button type="button" className="icon-button small" aria-label={`上移第 ${number} 场`} disabled={busy || index === 0} onClick={() => onMove(-1)}><ArrowUp size={15} /></button>
        <button type="button" className="icon-button small" aria-label={`下移第 ${number} 场`} disabled={busy || index === count - 1} onClick={() => onMove(1)}><ArrowDown size={15} /></button>
      </div></header>
    <p className="sv-fact"><strong>来源事实</strong> <span>{scene.fact}</span></p>
    {scene.included && <div className="sv-script">
      <label>旁白<textarea aria-label={`第 ${number} 场旁白`} rows={2} disabled={busy}
        value={scene.narration} onChange={e => onText('narration', e.target.value)} /></label>
      <label>字幕<textarea aria-label={`第 ${number} 场字幕`} rows={2} disabled={busy}
        value={scene.subtitle} onChange={e => onText('subtitle', e.target.value)} /></label>
    </div>}
    <div className="sv-citations">{scene.citations.map(item => <button key={item.label} type="button"
      aria-label={`核对引用 ${item.label} ${item.source_title}`} disabled={busy} aria-pressed={selectedLabel === item.label}
      onClick={() => onCitation(item.label)}>[{item.label}] {item.source_title}{item.page != null && ` · 第 ${item.page} 页`}</button>)}</div>
    {citation && <StudioSourceCitation key={`${scene.id}:${citation.label}`} citation={citation}
      path={`${path}/scenes/${scene.id}/citations/${citation.label}/resolve`} title="分镜引用快照" versionLabel="查看编排分镜时的解析段落"
      className="sv-citation" onOpen={onOpen} />}
  </section>
}
