import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Download, Minus, Plus } from 'lucide-react'
import type { MindMapNode } from '../types'
import { BRANCHES, NODE_FONT, layoutMap } from './map-layout'
import { downloadMapPng } from './export-png'
import './mind-map-canvas.css'

export type MindMapView = { collapsed: ReadonlySet<string>; zoom: number }
export const initialMindMapView: MindMapView = { collapsed: new Set(), zoom: 1 }

function containsNode(node: MindMapNode, id: string): boolean {
  return node.id === id || node.children.some(child => containsNode(child, id))
}

export function MindMapCanvas({ root, selectedId, onSelect, title, view, onViewChange, selectionLocked = false }: {
  root: MindMapNode; selectedId: string; onSelect: (id: string) => void; title: string
  view: MindMapView; onViewChange: (view: MindMapView) => void; selectionLocked?: boolean
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')
  const layout = useMemo(() => {
    const ctx = document.createElement('canvas').getContext('2d')
    if (ctx) ctx.font = NODE_FONT
    return layoutMap(root, view.collapsed, text => ctx?.measureText(text).width ?? Array.from(text).length * 14)
  }, [root, view.collapsed])

  // A tall tree starts at its root; returning from an original source also
  // reveals the surviving selection without moving the surrounding dialog.
  useLayoutEffect(() => {
    const viewport = scroll.current, box = layout.boxes.find(item => item.node.id === selectedId)
    if (!viewport || !box) return
    const x = box.x * view.zoom, y = box.y * view.zoom
    const w = box.width * view.zoom, h = box.height * view.zoom
    if (x < viewport.scrollLeft || x + w > viewport.scrollLeft + viewport.clientWidth) {
      viewport.scrollLeft = x - (viewport.clientWidth - w) / 2
    }
    if (y < viewport.scrollTop || y + h > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = y - (viewport.clientHeight - h) / 2
    }
  }, [selectedId, layout, view.zoom])

  function toggle(node: MindMapNode) {
    const next = new Set(view.collapsed)
    if (next.has(node.id)) next.delete(node.id)
    else {
      next.add(node.id)
      if (selectedId !== node.id && containsNode(node, selectedId)) onSelect(node.id)
    }
    onViewChange({ ...view, collapsed: next })
  }
  async function saveImage() {
    setExporting(true); setError('')
    try { await downloadMapPng(layout, title, view.collapsed) }
    catch (cause) { setError(cause instanceof Error ? cause.message : '图片导出失败，请重试。') }
    finally { setExporting(false) }
  }
  return <section className="mmc" aria-label="思维导图画布">
    <div className="mmc-toolbar">
      <div className="mmc-zoom" role="group" aria-label="画布缩放">
        <button type="button" disabled={view.zoom <= 0.5} aria-label="缩小" onClick={() => onViewChange({ ...view, zoom: view.zoom - 0.25 })}><Minus size={14} /></button>
        <output aria-label="缩放比例">{Math.round(view.zoom * 100)}%</output>
        <button type="button" disabled={view.zoom >= 2} aria-label="放大" onClick={() => onViewChange({ ...view, zoom: view.zoom + 0.25 })}><Plus size={14} /></button>
      </div>
      <button type="button" className="button secondary" disabled={exporting} onClick={() => void saveImage()}><Download size={14} />导出 PNG</button>
    </div>
    {error && <p className="task-center-error" role="alert">{error}</p>}
    <div ref={scroll} className="mmc-scroll">
      <div className="mmc-space" style={{ width: layout.width * view.zoom, height: layout.height * view.zoom }}>
        <div className="mmc-scene" style={{ width: layout.width, height: layout.height, transform: `scale(${view.zoom})` }}>
          {layout.edges.map(({ parent, child, middle }) => {
            const y1 = parent.y + parent.height / 2, y2 = child.y + child.height / 2
            const start = parent.x + parent.width
            return <div key={child.node.id} className="mmc-edge" aria-hidden="true" style={{ color: BRANCHES[child.branch].line }}>
              <i style={{ left: start, top: y1, width: middle - start }} />
              <i style={{ left: middle, top: Math.min(y1, y2), height: Math.abs(y2 - y1), width: 1.5 }} />
              <i style={{ left: middle, top: y2, width: child.x - middle }} />
            </div>
          })}
          {layout.boxes.map(box => {
            const node = box.node, palette = BRANCHES[box.branch], folded = view.collapsed.has(node.id)
            const style = { left: box.x, top: box.y, width: box.width, height: box.height,
              '--branch-line': palette.line, '--branch-ink': palette.ink, '--branch-tint': palette.tint } as CSSProperties
            return <div key={node.id} style={style} className={`mmc-node${box.depth === 0 ? ' mmc-root' : ''}${node.id === selectedId ? ' mmc-selected' : ''}`}>
              <button type="button" className="mmc-label" aria-label={`选择节点 ${node.title}`} aria-pressed={node.id === selectedId} disabled={selectionLocked}
                onClick={() => onSelect(node.id)}>{box.lines.map((line, i) => <span key={i}>{line}</span>)}</button>
              {node.children.length > 0 && <button type="button" className="mmc-toggle" aria-label={`${folded ? '展开' : '收起'} ${node.title}`} disabled={selectionLocked}
                aria-expanded={!folded} onClick={() => toggle(node)}>{folded ? <Plus size={12} /> : <Minus size={12} />}</button>}
            </div>
          })}
        </div>
      </div>
    </div>
  </section>
}
