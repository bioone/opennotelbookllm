import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Loader2, ZoomIn, ZoomOut } from 'lucide-react'
import { errorMessage, nativeBridge } from './api'

// pdf.js 6 puts destroy() on the loading task, not on the document proxy. The
// proxy only has cleanup(). Calling destroy() on the proxy throws and, because
// it happens in an effect cleanup, React tears down the whole tree.
type PdfDoc = {
  numPages: number
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number }
    render(params: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): { promise: Promise<void>; cancel(): void }
    cleanup(): void
  }>
  cleanup(): void
}
type PdfLoadingTask = { promise: Promise<PdfDoc>; destroy(): Promise<void> }

let pdfjsPromise: Promise<{ getDocument(src: Record<string, unknown>): PdfLoadingTask }> | null = null

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
      // @ts-expect-error pdfjs-dist does not ship .d.ts for pdf.worker.mjs
      await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
      return pdfjs as unknown as { getDocument(src: Record<string, unknown>): PdfLoadingTask }
    })()
  }
  return pdfjsPromise
}

// A box in normalized visible-page space: 0..1 from the top-left, y downward.
// Because it is a fraction of the drawn page, it lands in the same place at any
// zoom and any device pixel ratio.
export type PageAnchor = { page: number; x: number; y: number; width: number; height: number }

export function PdfViewer({ sourceId, initialPage = 1, anchor = null }: {
  sourceId: string; initialPage?: number | null; anchor?: PageAnchor | null
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const docRef = useRef<PdfDoc | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading')
  const [error, setError] = useState('')
  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(Math.max(1, initialPage || 1))
  const [zoom, setZoom] = useState(1.15)
  const [rendering, setRendering] = useState(false)

  useEffect(() => {
    if (initialPage && initialPage >= 1) {
      setPage(prev => (numPages ? Math.min(numPages, initialPage) : initialPage || prev))
    }
  }, [initialPage, numPages])

  useEffect(() => {
    let cancelled = false
    let activeTask: PdfLoadingTask | null = null
    setStatus('loading')
    setError('')
    ;(async () => {
      try {
        let bytes: Uint8Array | null = null
        try {
          bytes = await nativeBridge().readSourcePdf(sourceId)
        } catch {
          bytes = null
        }
        if (cancelled) return
        if (!bytes || !bytes.byteLength) {
          setStatus('missing')
          return
        }
        const pdfjs = await loadPdfJs()
        const task = pdfjs.getDocument({
          data: new Uint8Array(bytes),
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
  }, [sourceId])

  useEffect(() => {
    const doc = docRef.current
    const canvas = canvasRef.current
    if (status !== 'ready' || !doc || !canvas || page < 1 || page > numPages) return
    let cancelled = false
    let renderTask: { promise: Promise<void>; cancel(): void } | null = null
    setRendering(true)
    ;(async () => {
      try {
        const pdfPage = await doc.getPage(page)
        if (cancelled) {
          pdfPage.cleanup()
          return
        }
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
        const cssViewport = pdfPage.getViewport({ scale: zoom })
        const hiViewport = pdfPage.getViewport({ scale: zoom * dpr })
        canvas.width = Math.floor(hiViewport.width)
        canvas.height = Math.floor(hiViewport.height)
        canvas.style.width = `${Math.floor(cssViewport.width)}px`
        canvas.style.height = `${Math.floor(cssViewport.height)}px`
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        renderTask = pdfPage.render({ canvasContext: ctx, viewport: hiViewport })
        await renderTask.promise
        pdfPage.cleanup()
      } catch {
        /* cancelled or superseded render */
      } finally {
        if (!cancelled) setRendering(false)
      }
    })()
    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [status, page, zoom, numPages])

  if (status === 'loading') {
    return <div className="reader-loading"><span className="loading-inline"><Loader2 size={16} className="spin" />正在加载 PDF 原版页面…</span></div>
  }
  if (status === 'missing') {
    return <div className="pdf-fallback-notice">当前资料未附带本地 PDF 原始副本（例如来自纯文本分页导入或备份恢复），请切换到「分段」或「全文」查看提取的页码文本。</div>
  }
  if (status === 'error') {
    return <div className="error-box" role="alert">无法渲染 PDF 页面：{error}</div>
  }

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
      <div className="pdf-canvas-stage">
        <div className="pdf-page-frame">
          <canvas ref={canvasRef} className="pdf-page-canvas" />
          {anchor && anchor.page === page && !rendering && <div
            className="pdf-anchor-box"
            data-testid="pdf-anchor"
            style={{
              left: `${anchor.x * 100}%`,
              top: `${anchor.y * 100}%`,
              width: `${anchor.width * 100}%`,
              height: `${anchor.height * 100}%`,
            }}
          />}
        </div>
      </div>
    </div>
  )
}
