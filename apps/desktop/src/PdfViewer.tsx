import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Loader2, ZoomIn, ZoomOut } from 'lucide-react'
import { errorMessage, nativeBridge, request } from './api'
import type { DocBlock } from './types'
import { BlockPanel } from './pdf/BlockPanel'
import { SelectionActions, type ReadingSelection, type SelectionAction } from './SelectionActions'
import './selection-actions.css'

// pdf.js 6 puts destroy() on the loading task, not on the document proxy. The
// proxy only has cleanup(). Calling destroy() on the proxy throws and, because
// it happens in an effect cleanup, React tears down the whole tree.
export type PdfDoc = {
  numPages: number
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number; transform: number[] }
    render(params: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): { promise: Promise<void>; cancel(): void }
    getTextContent(): Promise<unknown>
    cleanup(): void
  }>
  cleanup(): void
}
export type PdfLoadingTask = { promise: Promise<PdfDoc>; destroy(): Promise<void> }
export type PdfTextLayer = { render(): Promise<void>; cancel(): void }

type PdfJs = {
  getDocument(src: Record<string, unknown>): PdfLoadingTask
  TextLayer: new (options: { textContentSource: unknown; container: HTMLElement; viewport: unknown }) => PdfTextLayer
}

let pdfjsPromise: Promise<PdfJs> | null = null

export async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
      // @ts-expect-error pdfjs-dist does not ship .d.ts for pdf.worker.mjs
      await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
      return pdfjs as unknown as PdfJs
    })()
  }
  return pdfjsPromise
}

export async function pdfOriginalDigest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// A box in normalized visible-page space: 0..1 from the top-left, y downward.
// Because it is a fraction of the drawn page, it lands in the same place at any
// zoom and any device pixel ratio.
export type PageAnchor = { page: number; x: number; y: number; width: number; height: number }

const BLOCK_BATCH = 160
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024

export function PdfViewer({ sourceId, notebookId, initialPage = 1, anchor = null, expectedSha256, onPageChange, versionId = null, onSelectionAction, canCardSelection = false, selectionBusy }: {
  sourceId: string; notebookId?: string
  initialPage?: number | null; anchor?: PageAnchor | null
  expectedSha256?: string; onPageChange?: (page: number) => void
  versionId?: string | null
  onSelectionAction?: (selection: ReadingSelection, action: SelectionAction) => void
  canCardSelection?: boolean
  selectionBusy?: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const docRef = useRef<PdfDoc | null>(null)
  const selectedRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading')
  const [error, setError] = useState('')
  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(Math.max(1, initialPage || 1))
  const [zoom, setZoom] = useState(1.15)
  const [rendering, setRendering] = useState(false)
  const [renderError, setRenderError] = useState('')
  const [drawnPage, setDrawnPage] = useState<number | null>(null)
  // The drawn size of the current page in CSS pixels. The frame gets it too:
  // it is a flex item of the scrolling stage, so without an explicit size the
  // stage stretches it and a percentage box would be a fraction of the stretch,
  // not of the page. That only shows up on pages taller than the stage.
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null)
  // The block structure of the text layer, fetched the first time it is asked
  // for. `null` means "not asked yet", which is not the same as "none": a source
  // without a text layer really has no blocks, and that has to be said plainly.
  const [blocks, setBlocks] = useState<DocBlock[] | null>(null)
  const [blocksError, setBlocksError] = useState('')
  const [blocksLoading, setBlocksLoading] = useState(false)
  const [selected, setSelected] = useState<DocBlock | null>(null)
  const [blockLimit, setBlockLimit] = useState(BLOCK_BATCH)
  const blockRequest = useRef(0)
  // The passage selected on the current page. Page, zoom, source or chapter
  // changes clear it: a selection belongs to the view it was made in.
  const [selection, setSelection] = useState<{ quote: string; box: { x: number; y: number; width: number; height: number }; rect: { left: number; top: number } } | null>(null)
  const pageBlocks = useMemo(() => (blocks ?? []).filter(block => block.page === page), [blocks, page])
  const visibleBlocks = pageBlocks.slice(0, blockLimit)

  useEffect(() => {
    if (initialPage && initialPage >= 1) {
      setPage(prev => (numPages ? Math.min(numPages, initialPage) : initialPage || prev))
    }
  }, [initialPage, numPages])

  useEffect(() => {
    // A new source is a new page grid: nothing about the old blocks can carry.
    setBlocks(null)
    setBlocksError('')
    setBlocksLoading(false)
    setSelected(null)
    setSelection(null)
    return () => { blockRequest.current++ }
  }, [sourceId, expectedSha256])

  useEffect(() => { setBlockLimit(BLOCK_BATCH); setSelected(null); setSelection(null) }, [page, sourceId, zoom])

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [selected, drawnPage])

  useEffect(() => {
    if (status === 'ready') onPageChange?.(page)
  }, [onPageChange, page, status])

  async function toggleBlocks() {
    const ticket = ++blockRequest.current
    if (blocks) {
      setBlocks(null)
      setBlockLimit(BLOCK_BATCH)
      setSelected(null)
      return
    }
    setBlocksLoading(true)
    setBlocksError('')
    try {
      const detail = await request<{ source: { id: string; version_id?: string | null }; blocks?: DocBlock[] }>('GET', `/api/sources/${sourceId}`)
      if (ticket !== blockRequest.current) return
      if (detail.source.id !== sourceId || detail.blocks?.some(block => block.version_id && block.version_id !== detail.source.version_id)) {
        throw new Error('原件和块结构的解析版本不一致，请重新打开资料。')
      }
      setBlocks(detail.blocks ?? [])
    } catch (cause) {
      if (ticket === blockRequest.current) setBlocksError(errorMessage(cause))
    } finally {
      if (ticket === blockRequest.current) setBlocksLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    let activeTask: PdfLoadingTask | null = null
    setStatus('loading')
    setError('')
    ;(async () => {
      try {
        let bytes: Uint8Array | null = null
        try {
          bytes = await nativeBridge().readSourcePdf(sourceId, notebookId)
        } catch {
          bytes = null
        }
        if (cancelled) return
        if (!bytes || !bytes.byteLength) {
          setStatus('missing')
          return
        }
        const data = new Uint8Array(bytes)
        if (expectedSha256 && await pdfOriginalDigest(data) !== expectedSha256) {
          throw new Error('当前 PDF 与回答时保存的原件不同。返回后可查看证据快照。')
        }
        const pdfjs = await loadPdfJs()
        if (cancelled) return
        const task = pdfjs.getDocument({
          data,
          isEvalSupported: false,
          useWorkerFetch: false,
          disableAutoFetch: true,
        })
        activeTask = task
        const doc = await task.promise
        if (cancelled) {
          await task.destroy()
          return
        }
        docRef.current = doc
        setNumPages(doc.numPages)
        setPage(current => Math.min(Math.max(1, current), doc.numPages))
        setStatus('ready')
      } catch (cause) {
        if (!cancelled) {
          setError(errorMessage(cause))
          setStatus('error')
        }
      }
    })()
    return () => {
      cancelled = true
      docRef.current = null
      // Destroy the loading task, which owns the worker and the transport.
      if (activeTask) void activeTask.destroy().catch(() => {})
    }
  }, [sourceId, notebookId, expectedSha256])

  useEffect(() => {
    const doc = docRef.current
    const canvas = canvasRef.current
    if (status !== 'ready' || !doc || !canvas || page < 1 || page > numPages) return
    let cancelled = false
    let renderTask: { promise: Promise<void>; cancel(): void } | null = null
    delete canvas.dataset.renderedPage
    setRendering(true)
    setDrawnPage(null)
    setRenderError('')
    ;(async () => {
      let pdfPage: Awaited<ReturnType<PdfDoc['getPage']>> | undefined
      try {
        pdfPage = await doc.getPage(page)
        if (cancelled) return
        const cssViewport = pdfPage.getViewport({ scale: zoom })
        const { width, height } = cssViewport
        if (!(width >= 1 && height >= 1 && width <= 16_384 && height <= 16_384)) {
          throw new Error('页面尺寸超出可显示范围，请缩小页面或查看提取文字。')
        }
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)),
          16_384 / width, 16_384 / height)
        const hiViewport = pdfPage.getViewport({ scale: zoom * dpr })
        const drawn = { width: Math.floor(cssViewport.width), height: Math.floor(cssViewport.height) }
        canvas.width = Math.floor(hiViewport.width)
        canvas.height = Math.floor(hiViewport.height)
        canvas.style.width = `${drawn.width}px`
        canvas.style.height = `${drawn.height}px`
        setPageSize(drawn)
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('没有足够空间绘制此页，请缩小页面。')
        renderTask = pdfPage.render({ canvasContext: ctx, viewport: hiViewport })
        await renderTask.promise
        if (!cancelled) {
          canvas.dataset.renderedPage = String(page)
          setDrawnPage(page)
        }
      } catch (cause) {
        if (!cancelled) setRenderError(errorMessage(cause))
      } finally {
        pdfPage?.cleanup()
        if (!cancelled) setRendering(false)
      }
    })()
    return () => {
      cancelled = true
      delete canvas.dataset.renderedPage
      renderTask?.cancel()
    }
  }, [status, page, zoom, numPages])

  // The text layer turns the drawn page into selectable text. It is built from
  // the page's own viewport and sits transparently over the canvas, so a mouse
  // selection is a real passage of this page. A page without a text layer
  // simply yields an empty layer: nothing is invented for a scanned page.
  useEffect(() => {
    const doc = docRef.current
    const container = textLayerRef.current
    if (status !== 'ready' || !doc || !container || drawnPage !== page || page < 1 || page > numPages) return
    let cancelled = false
    let layer: PdfTextLayer | null = null
    container.replaceChildren()
    setSelection(null)
    ;(async () => {
      let pdfPage: Awaited<ReturnType<PdfDoc['getPage']>> | undefined
      try {
        pdfPage = await doc.getPage(page)
        const viewport = pdfPage.getViewport({ scale: zoom })
        const pdfjs = await loadPdfJs()
        if (cancelled) return
        container.style.setProperty('--total-scale-factor', String(zoom))
        container.style.width = `${Math.floor(viewport.width)}px`
        container.style.height = `${Math.floor(viewport.height)}px`
        layer = new pdfjs.TextLayer({ textContentSource: await pdfPage.getTextContent(), container, viewport })
        await layer.render()
      } catch {
        // No text layer is a fact about the page, not a render failure.
      } finally {
        pdfPage?.cleanup()
      }
    })()
    return () => {
      cancelled = true
      layer?.cancel()
      container.replaceChildren()
    }
  }, [status, page, zoom, numPages, drawnPage, sourceId])

  /** A DOM selection inside the text layer, plus the page box it covers. */
  function captureSelection() {
    const frame = frameRef.current
    const layer = textLayerRef.current
    const selection = window.getSelection()
    if (!frame || !layer || !selection || selection.isCollapsed || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (!layer.contains(range.commonAncestorContainer)) return
    const quote = selection.toString()
    if (!quote.trim()) return
    const box = range.getBoundingClientRect()
    const page = frame.getBoundingClientRect()
    if (!(page.width > 0 && page.height > 0 && box.width > 0)) return
    const clamp = (value: number) => Math.max(0, Math.min(1, value))
    setSelection({
      quote,
      box: {
        x: clamp((box.left - page.left) / page.width),
        y: clamp((box.top - page.top) / page.height),
        width: clamp(box.width / page.width),
        height: clamp(box.height / page.height),
      },
      rect: { left: box.left, top: box.bottom + 6 },
    })
  }

  // Scrolling the page moves the text under the popover: the selection is about
  // the place it was made, so scrolling or zooming retires it.
  useEffect(() => {
    if (!selection) return
    const dismiss = () => setSelection(null)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('wheel', dismiss, { passive: true })
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('wheel', dismiss)
    }
  }, [selection])

  if (status === 'loading') {
    return <div className="reader-loading"><span className="loading-inline"><Loader2 size={16} className="spin" />正在加载 PDF 原版页面…</span></div>
  }
  if (status === 'missing') {
    return <div className="pdf-fallback-notice">当前资料未附带本地 PDF 原始副本（例如来自纯文本分页导入或备份恢复），请切换到「分段」或「全文」查看提取的页码文本。</div>
  }
  if (status === 'error') {
    return <div className="error-box" role="alert">无法渲染 PDF 页面：{error}</div>
  }

  const blockPanelOpen = blocks !== null || blocksLoading || Boolean(blocksError)

  return (
    <div className="pdf-viewer" aria-label="PDF 页面阅读器">
      <div className="pdf-toolbar">
        <div className="pdf-nav-group">
          <button type="button" className="icon-button small" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>
            <ChevronLeft size={16} />
          </button>
          <span className="pdf-page-indicator">
            第{' '}
            <input
              type="number"
              aria-label="跳转页码"
              min={1}
              max={numPages}
              value={page}
              onChange={e => {
                const next = Number(e.target.value)
                if (Number.isInteger(next) && next >= 1 && next <= numPages) setPage(next)
              }}
            />{' '}
            / {numPages} 页
          </span>
          <button type="button" className="icon-button small" aria-label="下一页" disabled={page >= numPages} onClick={() => setPage(p => Math.min(numPages, p + 1))}>
            <ChevronRight size={16} />
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="text-button"
            aria-label="块结构"
            aria-pressed={blocks !== null}
            disabled={blocksLoading}
            onClick={() => void toggleBlocks()}
          >
            {blocksLoading ? <Loader2 size={13} className="spin" /> : null}块结构
          </button>
        </div>
        <div className="pdf-zoom-group">
          {rendering && <Loader2 size={13} className="spin" />}
          <button type="button" className="icon-button small" aria-label="缩小页面" disabled={zoom <= 0.75} onClick={() => setZoom(z => Math.max(0.75, Math.round((z - 0.2) * 100) / 100))}>
            <ZoomOut size={15} />
          </button>
          <button type="button" className="text-button" onClick={() => setZoom(1.15)} title="重置缩放">
            {Math.round((zoom / 1.15) * 100)}%
          </button>
          <button type="button" className="icon-button small" aria-label="放大页面" disabled={zoom >= 2.35} onClick={() => setZoom(z => Math.min(2.35, Math.round((z + 0.2) * 100) / 100))}>
            <ZoomIn size={15} />
          </button>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
        <div className="pdf-canvas-stage" style={{ flex: '1 1 auto', minWidth: 0 }}>
          {renderError && <p role="alert" className="error-box">{renderError}</p>}
          <div
            className="pdf-page-frame"
            ref={frameRef}
            onMouseUp={captureSelection}
            style={pageSize ? { width: `${pageSize.width}px`, height: `${pageSize.height}px` } : undefined}
          >
            <canvas ref={canvasRef} className="pdf-page-canvas" style={{ visibility: drawnPage === page ? 'visible' : 'hidden' }} />
            <div ref={textLayerRef} className="pdf-text-layer" data-testid="pdf-text-layer" style={{ visibility: drawnPage === page ? 'visible' : 'hidden' }} />
            {anchor && anchor.page === page && drawnPage === page && <div
              className="pdf-anchor-box"
              data-testid="pdf-anchor"
              style={{
                left: `${anchor.x * 100}%`,
                top: `${anchor.y * 100}%`,
                width: `${anchor.width * 100}%`,
                height: `${anchor.height * 100}%`,
              }}
            />}
            {drawnPage === page && visibleBlocks.map(block => {
              const active = selected?.id === block.id
              return (
                <div
                  key={block.id}
                  // The same normalized box the phrase anchor uses, so a block
                  // keeps its place on the page through zoom.
                  className="pdf-anchor-box"
                  data-testid="pdf-block"
                  data-block-id={block.id}
                  data-block-kind={block.kind}
                  data-block-ordinal={block.ordinal}
                  data-selected={active ? 'true' : 'false'}
                  ref={active ? selectedRef : undefined}
                  style={{
                    left: `${block.x * 100}%`,
                    top: `${block.y * 100}%`,
                    width: `${block.width * 100}%`,
                    height: `${block.height * 100}%`,
                    borderColor: active ? '#b4541f' : 'rgba(47, 111, 159, .55)',
                    background: active ? 'rgba(180, 84, 31, .22)' : 'rgba(47, 111, 159, .10)',
                  }}
                >
                  {/* R3 figures: a selected caption is a figure/table region.
                      The label names it on the page, so "图 2b" is a place,
                      not just a page number. */}
                  {active && block.kind === 'caption' && <span
                    data-testid="pdf-caption-label"
                    style={{
                      position: 'absolute', left: 0, top: -18, whiteSpace: 'nowrap',
                      fontSize: 11, lineHeight: '16px', padding: '0 5px', borderRadius: 3,
                      background: 'rgba(180, 84, 31, .92)', color: '#fff', pointerEvents: 'none',
                    }}
                  >{block.text}</span>}
                </div>
              )
            })}
          </div>
        </div>
        {blockPanelOpen && <BlockPanel page={page} blocks={visibleBlocks} count={pageBlocks.length}
          loading={blocksLoading} error={blocksError} selected={selected} onSelect={setSelected}
          onShowMore={() => setBlockLimit(limit => limit + BLOCK_BATCH)} />}
      </div>
      {selection && onSelectionAction && <SelectionActions
        selection={{ kind: 'pdf', source_id: sourceId, version_id: versionId ?? '', quote: selection.quote, page, box: selection.box }}
        rect={selection.rect} busy={selectionBusy} canCard={canCardSelection}
        onSave={() => onSelectionAction(selectionDTO(selection), 'save')}
        onAsk={() => onSelectionAction(selectionDTO(selection), 'ask')}
        onCard={() => onSelectionAction(selectionDTO(selection), 'card')}
        onDismiss={() => setSelection(null)} />}
    </div>
  )

  function selectionDTO(captured: { quote: string; box: { x: number; y: number; width: number; height: number } }): ReadingSelection {
    return { kind: 'pdf', source_id: sourceId, version_id: versionId ?? '', quote: captured.quote, page, box: captured.box }
  }
}
