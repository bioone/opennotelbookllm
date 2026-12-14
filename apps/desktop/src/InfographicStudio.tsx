import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Download, Minus, Plus, RotateCcw, Save } from 'lucide-react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { InfographicCanvas } from './infographics/InfographicCanvas'
import { InfographicCreate, InfographicLook } from './infographics/InfographicCreate'
import { CardEditor } from './infographics/CardEditor'
import { cardField, editableFields, patchFor, previewOf, rebaseEdits, type Edits } from './infographics/draft'
import { downloadInfographic } from './infographics/rendering'
import type { InfographicCell, InfographicCreateInput, InfographicDetail } from './infographics/contracts'
import type { Provider, SavedCitationResolution, Source, SourceCitation } from './types'
import './infographics/studio.css'

type Reading = { cardId: string } & ({ kind: 'cell'; cell: InfographicCell } |
  { kind: 'source'; citation: SourceCitation; resolution: SavedCitationResolution })
const levels = { concise: '简要', standard: '标准', detailed: '详细' }

export function InfographicStudio({ notebookId, initialInfographicId, providers, sources, onChanged, renderEditor, renderSource, renderCell }: {
  notebookId: string; initialInfographicId?: string; providers: Provider[]; sources: Source[]; onChanged: () => void
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderSource: (citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void) => ReactNode
  renderCell: (cell: InfographicCell, onReturn: () => void) => ReactNode
}) {
  const base = `/api/notebooks/${notebookId}/infographics`
  const task = useStudioTask(notebookId)
  const [graphic, setGraphic] = useState<InfographicDetail | null>(null)
  const [edits, setEdits] = useState<Edits>({})
  const [conflicts, setConflicts] = useState<string[]>([])
  const [zoom, setZoom] = useState(1)
  const [reading, setReading] = useState<Reading | null>(null)
  const [activeCard, setActiveCard] = useState('')
  const [picked, setPicked] = useState<{ id: string; label: number } | null>(null)
  const [busy, setBusy] = useState(Boolean(initialInfographicId))
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState(0)
  const activeElement = useRef<HTMLDivElement>(null)
  const returning = useRef(false)
  const pending = useRef(false)
  const live = useRef(false)
  const fields = useMemo(() => graphic ? editableFields(graphic) : new Map<string, { value: string; label: string }>(), [graphic])
  const preview = useMemo(() => graphic && previewOf(graphic, edits), [graphic, edits])
  const dirty = Object.keys(edits).length > 0
  const path = `${base}/${graphic?.id ?? initialInfographicId}`
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    if (!initialInfographicId) return
    let current = true
    setBusy(true); setError('')
    request<InfographicDetail>('GET', `${base}/${initialInfographicId}`)
      .then(data => { if (current) setGraphic(data) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
      .finally(() => { if (current) setBusy(false) })
    return () => { current = false }
  }, [base, initialInfographicId, retry])
  useEffect(() => {
    if (!reading && returning.current) {
      returning.current = false
      activeElement.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [reading])

  async function run<T>(action: () => Promise<T>, accept: (result: T) => void) {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(''); setNotice('')
    try {
      const result = await action()
      if (live.current) accept(result)
    } catch (cause) { if (live.current) setError(errorMessage(cause)) }
    finally { pending.current = false; if (live.current) setBusy(false) }
  }
  function create(body: InfographicCreateInput) {
    void run(() => task.run<InfographicDetail>(base, body), data => { setGraphic(data); onChanged() })
  }
  function undo() { setEdits({}); setConflicts([]); setError(''); setNotice('') }
  function change(key: string, value: string) {
    const stored = fields.get(key)
    if (!stored) return
    setEdits(previous => {
      const next = { ...previous }
      if (stored.value === value) delete next[key]
      else next[key] = value
      return next
    })
    setConflicts(previous => previous.filter(field => field !== key)); setNotice('')
  }
  function save() {
    if (!graphic || !dirty || conflicts.length) return
    void run(() => request<InfographicDetail>('PATCH', path, patchFor(graphic, edits)), data => {
      setGraphic(data); setEdits({}); setConflicts([]); setNotice(`已保存第 ${data.revision} 版信息图。`); onChanged()
    })
  }
  function refresh() {
    if (!graphic) return
    void run(() => request<InfographicDetail>('GET', path), data => {
      const carried = rebaseEdits(graphic, data, edits)
      setGraphic(data); setEdits(carried.edits); setConflicts(carried.conflicts)
      setNotice(`已读取第 ${data.revision} 版。${Object.keys(carried.edits).length ? '本地修改仍在草稿中。' : ''}`)
    })
  }
  function download(format: 'svg' | 'png') {
    if (graphic && !dirty) void run(() => downloadInfographic(graphic, format), () => {})
  }
  function inspect(target: Reading) { setActiveCard(target.cardId); setReading(target) }
  function returnToCard() { returning.current = true; setReading(null) }
  if (reading?.kind === 'cell') return renderCell(reading.cell, returnToCard)
  if (reading?.kind === 'source') return renderSource(reading.citation, reading.resolution, returnToCard)
  const incomplete = preview && (!preview.title.trim() || preview.cards.some(card => !card.heading.trim() || !card.body.trim()))

  return renderEditor(<div className="modal-body ig-studio">
    {task.controls}
    {error && <div role="alert" className="ig-error"><p>{error}</p>
      {graphic && <button type="button" className="text-button" disabled={busy} onClick={refresh}>{dirty ? '读取最新版本并保留草稿' : '重新读取信息图'}</button>}
      {!graphic && initialInfographicId && <button type="button" className="text-button" disabled={busy} onClick={() => setRetry(n => n + 1)}>重试</button>}
    </div>}
    {initialInfographicId && !graphic && busy && <p role="status">正在读取信息图…</p>}
    {!initialInfographicId && !graphic && <InfographicCreate sources={sources} providers={providers} busy={busy} onCreate={create} />}
    {graphic && preview && <>
      <header className="ig-top"><div><h3>{graphic.title}</h3><p>第 {graphic.revision} 版 · {levels[graphic.detail]}{graphic.language && ` · ${graphic.language}`}{dirty && ' · 尚未保存'}</p></div>
        <div className="ig-toolbar"><button type="button" className="button secondary" disabled={busy || dirty} onClick={() => download('svg')}><Download size={13} />下载 SVG</button>
          <button type="button" className="button secondary" disabled={busy || dirty} onClick={() => download('png')}><Download size={13} />下载 PNG</button></div>
      </header>
      {notice && <p role="status" className="ig-notice">{notice}</p>}
      {conflicts.length > 0 && <section className="ig-conflicts" aria-label="待核对的修改">
        <h4>请核对同时修改的字段</h4>{conflicts.map(key => <div key={key}><strong>{fields.get(key)?.label}</strong>
          <p>最新版本：{fields.get(key)?.value || '使用来源原值'}</p><p>我的草稿：{edits[key] || '使用来源原值'}</p>
          <button type="button" className="text-button" onClick={() => setConflicts(items => items.filter(item => item !== key))}>保留我的修改</button>
          <button type="button" className="text-button" onClick={() => change(key, fields.get(key)!.value)}>采用最新值</button>
        </div>)}</section>}
      <div className="ig-workarea">
        <section className="ig-preview" aria-label="信息图预览"><header><h4>{dirty ? '草稿预览' : '画布预览'}</h4>
          <div className="ig-zoom"><button type="button" aria-label="缩小" disabled={zoom <= 0.5} onClick={() => setZoom(value => Math.max(.5, value - .25))}><Minus size={14} /></button>
            <output aria-label="缩放比例">{Math.round(zoom * 100)}%</output>
            <button type="button" aria-label="放大" disabled={zoom >= 2.5} onClick={() => setZoom(value => Math.min(2.5, value + .25))}><Plus size={14} /></button></div>
        </header><InfographicCanvas detail={preview} zoom={zoom} /></section>
        <div className="ig-fields"><label>信息图标题<input value={preview.title} disabled={busy} onChange={e => change('title', e.target.value)} /></label>
          <InfographicLook orientation={preview.orientation} style={preview.style} disabled={busy}
            onOrientation={value => change('orientation', value)} onStyle={value => change('style', value)} />
          {preview.cards.map((card, i) => <div key={card.id} ref={activeCard === card.id ? activeElement : undefined}>
            <CardEditor card={card} index={i} path={path} busy={busy} label={picked?.id === card.id ? picked.label : undefined}
              display={edits[cardField(card.id, 'display_value')] ?? graphic.cards[i].metric?.display_value ?? ''}
              onEdit={(field, value) => change(cardField(card.id, field), value)}
              onCitation={label => { setPicked({ id: card.id, label }); setActiveCard(card.id) }}
              onCell={cell => inspect({ kind: 'cell', cell, cardId: card.id })}
              onSource={(citation, resolution) => inspect({ kind: 'source', citation, resolution, cardId: card.id })} /></div>)}
        </div>
      </div>
      {incomplete && <p role="status" className="ig-error">请填好信息图标题以及每张卡片的标题和正文。</p>}
      <footer className="ig-toolbar ig-save">{dirty && <button type="button" className="text-button" disabled={busy} onClick={undo}><RotateCcw size={13} />撤销修改</button>}
        <button type="button" className="button primary" disabled={busy || !dirty || !!incomplete || conflicts.length > 0} onClick={save}><Save size={14} />保存信息图</button>
      </footer>
    </>}
  </div>, (busy && !task.running) || dirty)
}
