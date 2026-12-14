import { useEffect, useRef, useState, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { ContextCoverage, type WithContextPlan } from './ContextCoverage'
import { CreateMindMap, type MindMapRequest } from './mind-maps/CreateMindMap'
import { MindMapCanvas, initialMindMapView } from './mind-maps/MindMapCanvas'
import { NodeInspector } from './mind-maps/NodeInspector'
import type { StudioPreset } from './StudioGenerationInputs'
import type { MindMapDetail as MapDetail, MindMapNode, Provider, SavedCitationResolution, Source, SourceCitation } from './types'
import './mind-maps/studio.css'

type MindMapDetail = WithContextPlan<MapDetail>

function findNode(node: MindMapNode, id: string): MindMapNode | undefined {
  if (node.id === id) return node
  for (const branch of node.children) {
    const found = findNode(branch, id)
    if (found) return found
  }
}

export function MindMapStudio({ notebookId, initialMapId, sources, providers, preset, draftDisabled, onAsk, onChanged, onCreated, renderEditor, renderSource }: {
  notebookId: string; initialMapId?: string; sources: Source[]; providers: Provider[]; preset?: StudioPreset; draftDisabled: boolean
  onAsk: (question: string) => void; onChanged: () => void; onCreated?: (id: string) => void
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderSource: (citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void) => ReactNode
}) {
  const base = `/api/notebooks/${notebookId}/mind-maps`
  const task = useStudioTask(notebookId)
  const [map, setMap] = useState<MindMapDetail | null>(null)
  const [selectedId, setSelectedId] = useState('')
  const [label, setLabel] = useState<number | null>(null)
  const [view, setView] = useState(initialMindMapView)
  const [reading, setReading] = useState<{ citation: SourceCitation; resolution: SavedCitationResolution } | null>(null)
  const [busy, setBusy] = useState(false)
  const [titleDirty, setTitleDirty] = useState(false)
  const [loading, setLoading] = useState(Boolean(initialMapId))
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const alive = useRef(false)
  const writing = useRef(false)
  const loadedId = map?.id ?? initialMapId
  const selected = map && (findNode(map.root, selectedId) ?? map.root)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!initialMapId && !reload) return
    if (!loadedId) return
    let active = true
    setLoading(true); setError('')
    request<MindMapDetail>('GET', `${base}/${loadedId}`)
      .then(detail => { if (active) setMap(detail) })
      .catch(cause => { if (active) setError(errorMessage(cause)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [base, initialMapId, loadedId, reload])

  async function write(method: 'POST' | 'PATCH', path: string, payload: MindMapRequest | { base_revision: number; title: string }) {
    if (writing.current) return false
    writing.current = true; setBusy(true); setError('')
    try {
      const detail = method === 'POST'
        ? await task.run<MindMapDetail>(path, payload)
        : await request<MindMapDetail>('PATCH', path, payload)
      if (!alive.current) return false
      setMap(detail); onChanged()
      if (method === 'POST') onCreated?.(detail.id)
      return true
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
      return false
    } finally {
      writing.current = false
      if (alive.current) setBusy(false)
    }
  }
  function generate(input: MindMapRequest) { void write('POST', base, input) }
  function select(id: string) {
    if (busy || titleDirty || selected?.id === id) return
    setSelectedId(id); setLabel(null)
  }
  if (reading) return renderSource(reading.citation, reading.resolution, () => setReading(null))
  return renderEditor(<div className="modal-body mm-studio">
    {task.controls}
    {task.running && onCreated && <p className="mm-hint">如先关闭活动，生成的导图可稍后从 Studio 添加到章节。</p>}
    {error && <div className="mm-error" role="alert"><p>{error}</p>{loadedId &&
      <button className="text-button" type="button" disabled={busy || loading} onClick={() => setReload(n => n + 1)}>重新读取导图</button>}</div>}
    {loading && <p className="mm-hint" role="status">正在读取思维导图…</p>}
    {!map && !initialMapId && <CreateMindMap sources={sources} providers={providers} preset={preset} busy={busy} onGenerate={generate} />}
    {map && selected && <><header className="mm-heading"><h3>{map.title}</h3>
      <p>第 {map.revision} 版 · {map.node_count} 个节点</p></header>
      <ContextCoverage plan={map.context_plan} />
      <MindMapCanvas root={map.root} title={map.title} view={view} onViewChange={setView} selectedId={selected.id} onSelect={select} selectionLocked={busy || titleDirty} />
      <NodeInspector key={selected.id} node={selected} path={`${base}/${map.id}/nodes/${selected.id}`} busy={busy || loading}
        draftDisabled={draftDisabled} label={label} onLabel={setLabel} onDraftChange={setTitleDirty}
        onOpen={(citation, resolution) => setReading({ citation, resolution })}
        onRename={title => write('PATCH', `${base}/${map.id}/nodes/${selected.id}`, { base_revision: map.revision, title })}
        onAsk={() => onAsk(`请根据当前选中的资料，解释《${map.title}》中“${selected.title}”这个主题，并给出原文依据。`)} />
    </>}
  </div>, (busy && !task.running) || titleDirty)
}
