import { StudioSourceCitation } from '../StudioSourceCitation'
import type { SavedCitationResolution, SourceCitation } from '../types'
import type { InfographicCard, InfographicCell } from './contracts'
import type { CardField } from './draft'

export function CardEditor({ card, index, path, display, busy, label, onCitation, onEdit, onSource, onCell }: {
  card: InfographicCard; index: number; path: string; display: string; busy: boolean; label?: number; onCitation: (label: number) => void
  onEdit: (field: CardField, value: string) => void
  onSource: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  onCell: (cell: InfographicCell) => void
}) {
  const citation = card.citations.find(item => item.label === label)
  const metric = card.metric, cell = metric?.cell, number = index + 1
  return <section className="ig-card-editor" aria-label={`卡片 ${number}`}>
    <header><h4>卡片 {number}</h4>{card.edited && <small>人工已编辑</small>}</header>
    <label>卡片标题<input disabled={busy} value={card.heading} onChange={e => onEdit('heading', e.target.value)} /></label>
    <label>卡片正文<textarea disabled={busy} rows={2} value={card.body} onChange={e => onEdit('body', e.target.value)} /></label>
    {metric && <div className="ig-metric-edit">
      <div className="ig-metric-source"><strong>{metric.label}</strong><dl><dt>来源原值</dt><dd>{metric.value} {metric.unit}</dd></dl></div>
      <div className="ig-manual-value"><label>展示数值<input disabled={busy} type="text" inputMode="decimal" value={display}
        placeholder={metric.value} onChange={e => onEdit('display_value', e.target.value)} /></label>
        <span>{metric.unit}</span>
        {display.trim() !== '' && <><small>人工已修改</small><button type="button" className="text-button" disabled={busy}
          onClick={() => onEdit('display_value', '')}>恢复原始数值</button></>}
      </div>
      {cell && <div className="ig-cell-source"><span>原表单元格 <code>{cell.sheet}!{cell.coordinate}</code></span>
        <span>原始内容 <b>{cell.raw}</b></span>
        {cell.source_id && <button type="button" className="text-button" disabled={busy} onClick={() => onCell(cell)}>查看原表单元格</button>}
      </div>}
    </div>}
    <div className="ig-citations">{card.citations.map(item => <button key={item.label} type="button" disabled={busy}
      aria-label={`核对引用 ${item.label} ${item.source_title}`} aria-pressed={label === item.label}
      onClick={() => onCitation(item.label)}>[{item.label}] {item.source_title}{item.page != null && ` · 第 ${item.page} 页`}</button>)}</div>
    {citation && <StudioSourceCitation citation={citation} path={`${path}/cards/${card.id}/citations/${citation.label}/resolve`}
      title="卡片引用快照" versionLabel="查看生成卡片时的解析段落" className="ig-citation" onOpen={onSource} />}
  </section>
}
