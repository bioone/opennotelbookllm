import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { errorMessage, nativeBridge } from '../api'
import { loadPdfJs, type PdfDoc, type PdfLoadingTask } from '../PdfViewer'
import { MAX_PAGE_EDGE, WHOLE_PAGE, snapshotPage, validRegion } from './pdf-snapshot'
import type { PdfVisualRegion, PdfVisualSnapshot } from './pdf-snapshot'
import './pdf-visual-selection.css'

export type { PdfVisualRegion, PdfVisualSnapshot } from './pdf-snapshot'
type Props = {
  sourceId: string
  notebookId: string
  initialPage?: number | null
  disabled?: boolean
  onSnapshot: (snapshot: PdfVisualSnapshot | null) => void
}
type Point = { x: number; y: number }
const axes = [['x', '左侧'], ['y', '顶部'], ['width', '宽度'], ['height', '高度']] as const
const defaultCrop = { x: '10', y: '10', width: '80', height: '80' }
const clamp = (n: number) => Math.max(0, Math.min(1, n))
const pageNumber = (n: number | null | undefined, total: number) =>
  Math.max(1, Math.min(total, Math.floor(n && Number.isFinite(n) ? n : 1)))

function box(a: Point, b: Point): PdfVisualRegion {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
}

function pointer(e: PointerEvent<HTMLDivElement>): Point {
  const rect = e.currentTarget.getBoundingClientRect()
  return { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) }
}

export function PdfVisualSelection(props: Props) {
  return <Selection key={`${props.notebookId}:${props.sourceId}`} {...props} />
}

function Selection({ sourceId, notebookId, initialPage, disabled = false, onSnapshot }: Props) {
  const notify = useRef(onSnapshot)
  useLayoutEffect(() => { notify.current = onSnapshot }, [onSnapshot])
  const capture = useRef<AbortController | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ id: number; point: Point } | null>(null)
  const [loaded, setLoaded] = useState<{ doc: PdfDoc; sha: string } | null>(null)
  const [page, setPage] = useState(1)
  const [ready, setReady] = useState<number | null>(null)
  const [mode, setMode] = useState<'full' | 'crop'>('full')
  const [fields, setFields] = useState(defaultCrop)
  const [draft, setDraft] = useState<PdfVisualRegion | null>(null)
  const [error, setError] = useState('')
  const [encoding, setEncoding] = useState(false)
  const percent = (s: string) => s.trim() ? Number(s) / 100 : NaN
  const crop = { x: percent(fields.x), y: percent(fields.y), width: percent(fields.width), height: percent(fields.height) }
  const selection = mode === 'full' ? WHOLE_PAGE : draft ?? crop
  const valid = validRegion(selection)

  function invalidate() {
    capture.current?.abort()
    capture.current = null
    setEncoding(false)
    notify.current(null)
  }

  useLayoutEffect(() => {
    notify.current(null)
    return () => { capture.current?.abort(); notify.current(null) }
  }, [])

  useEffect(() => {
    let active = true
    let task: PdfLoadingTask | undefined
    void (async () => {
      try {
        const bytes = await nativeBridge().readSourcePdf(sourceId, notebookId)
        if (!active) return
        if (!bytes?.length) throw new Error('未找到可读取的 PDF 原件。')
        const data = new Uint8Array(bytes)
        // PDF.js can transfer the buffer to its worker. Hash these exact bytes first.
        const digest = await crypto.subtle.digest('SHA-256', data)
        if (!active) return
        const sha = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
        const pdfjs = await loadPdfJs()
        if (!active) return
        task = pdfjs.getDocument({ data, isEvalSupported: false, useWorkerFetch: false, disableAutoFetch: true })
        const doc = await task.promise
        if (active) setLoaded({ doc, sha })
      } catch (cause) { if (active) setError(errorMessage(cause)) }
    })()
    return () => { active = false; if (task) void task.destroy().catch(() => {}) }
  }, [sourceId])

  useLayoutEffect(() => {
    if (loaded) {
      invalidate()
      setPage(pageNumber(initialPage, loaded.doc.numPages))
      drag.current = null
      setDraft(null)
    }
  }, [loaded, initialPage])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!loaded || !canvas) return
    let active = true
    let rendering: { promise: Promise<void>; cancel(): void } | undefined
    setReady(null)
    setError('')
    void (async () => {
      let pdfPage: Awaited<ReturnType<PdfDoc['getPage']>> | undefined
      try {
        pdfPage = await loaded.doc.getPage(page)
        if (!active) return
        const native = pdfPage.getViewport({ scale: 1 })
        if (![native.width, native.height].every(n => Number.isFinite(n) && n > 0)) throw new Error('PDF 页面尺寸无效。')
        const viewport = pdfPage.getViewport({ scale: Math.min(2, MAX_PAGE_EDGE / Math.max(native.width, native.height)) })
        canvas.width = Math.max(1, Math.min(MAX_PAGE_EDGE, Math.ceil(viewport.width)))
        canvas.height = Math.max(1, Math.min(MAX_PAGE_EDGE, Math.ceil(viewport.height)))
        const ctx = canvas.getContext('2d', { alpha: false })
        if (!ctx) throw new Error('无法渲染 PDF 页面。')
        rendering = pdfPage.render({ canvasContext: ctx, viewport })
        await rendering.promise
        if (active) setReady(page)
      } catch (cause) { if (active) setError(errorMessage(cause)) }
      finally { pdfPage?.cleanup() }
    })()
    return () => {
      active = false
      rendering?.cancel()
      canvas.width = canvas.height = 0
    }
  }, [loaded, page])

  function go(next: number) {
    if (!loaded || next === page || !Number.isInteger(next) || next < 1 || next > loaded.doc.numPages) return
    invalidate()
    drag.current = null
    setDraft(null)
    setPage(next)
  }
  function modeChange(next: 'full' | 'crop') {
    if (next === mode) return
    invalidate()
    drag.current = null
    setDraft(null)
    setMode(next)
  }
  function pointerEnd(e: PointerEvent<HTMLDivElement>, commit: boolean) {
    if (drag.current?.id !== e.pointerId) return
    const selected = box(drag.current.point, pointer(e))
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    setDraft(null)
    if (commit && selected.width > 0 && selected.height > 0) {
      const value = (v: number) => String(Number((v * 100).toFixed(4)))
      setFields({ x: value(selected.x), y: value(selected.y), width: value(selected.width), height: value(selected.height) })
    }
  }
  async function confirm() {
    const canvas = canvasRef.current
    if (!canvas || !loaded || ready !== page || !valid || disabled || drag.current) return
    invalidate()
    const controller = new AbortController()
    capture.current = controller
    setEncoding(true)
    setError('')
    try {
      const snapshot = await snapshotPage(canvas, selection, page, loaded.sha, controller.signal)
      if (!controller.signal.aborted) notify.current(snapshot)
    } catch (cause) { if (!controller.signal.aborted) setError(errorMessage(cause)) }
    finally { if (capture.current === controller) { capture.current = null; setEncoding(false) } }
  }

  return <section className="pdf-visual" aria-label="PDF 视觉选区">
    {loaded && <div className="pdf-visual-tools">
      <button type="button" className="text-button" disabled={disabled || page <= 1} onClick={() => go(page - 1)}>上一页</button>
      <label>第 <input type="number" aria-label="PDF 页码" min={1} max={loaded.doc.numPages} value={page} disabled={disabled}
        onChange={e => go(e.currentTarget.valueAsNumber)} /> / {loaded.doc.numPages} 页</label>
      <button type="button" className="text-button" disabled={disabled || page >= loaded.doc.numPages} onClick={() => go(page + 1)}>下一页</button>
      <span className="flex-spacer" />
      <button type="button" className="text-button" disabled={disabled} aria-pressed={mode === 'full'} onClick={() => modeChange('full')}>整页</button>
      <button type="button" className="text-button" disabled={disabled} aria-pressed={mode === 'crop'} onClick={() => modeChange('crop')}>选区</button>
    </div>}
    {error && <p role="alert" className="error-box">{error}</p>}
    {!error && (!loaded || ready !== page) && <p role="status" className="form-hint">{loaded ? '正在渲染页面…' : '正在读取 PDF 原件…'}</p>}
    <div className="pdf-visual-stage" hidden={!loaded || ready !== page}>
      <div className={`pdf-visual-sheet${mode === 'crop' && !disabled ? ' is-selecting' : ''}`}
        onPointerDown={e => {
          if (mode !== 'crop' || disabled || e.button !== 0 || !e.isPrimary) return
          invalidate()
          const point = pointer(e)
          drag.current = { id: e.pointerId, point }
          setDraft(box(point, point))
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={e => { if (drag.current?.id === e.pointerId) setDraft(box(drag.current.point, pointer(e))) }}
        onPointerUp={e => pointerEnd(e, true)} onPointerCancel={e => pointerEnd(e, false)}
        onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) { drag.current = null; setDraft(null) } }}>
        <canvas key={page} ref={canvasRef} data-testid="pdf-visual-canvas" aria-label={`PDF 第 ${page} 页`} />
        {mode === 'crop' && valid && <span className="pdf-visual-box" aria-hidden="true" style={{
          left: `${selection.x * 100}%`, top: `${selection.y * 100}%`,
          width: `${selection.width * 100}%`, height: `${selection.height * 100}%`,
        }} />}
      </div>
    </div>
    {loaded && mode === 'crop' && <fieldset className="pdf-visual-fields" disabled={disabled}>
      <legend>拖动选框，或输入页面百分比</legend>
      {axes.map(([key, label]) => <label key={key}>{label} %
        <input type="number" aria-label={`选区${label}百分比`} min={0} max={100} step="any" value={fields[key]}
          onChange={e => { const v = e.currentTarget.value; invalidate(); setFields(old => ({ ...old, [key]: v })) }} />
      </label>)}
      {!valid && !drag.current && <p className="form-hint">选区须位于页内，宽和高须大于零。</p>}
    </fieldset>}
    {loaded && <button type="button" data-testid="pdf-visual-snapshot" className="button secondary"
      disabled={disabled || ready !== page || !valid || encoding || !!draft} onClick={() => void confirm()}>
      {encoding ? '正在生成快照…' : mode === 'full' ? '使用此页' : '使用此选区'}
    </button>}
  </section>
}
