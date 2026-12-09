import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Loader2, ZoomIn, ZoomOut } from 'lucide-react'
import { errorMessage, nativeBridge, request } from './api'
import type { DocBlock } from './types'

// pdf.js 6 puts destroy() on the loading task, not on the document proxy. The
// proxy only has cleanup(). Calling destroy() on the proxy throws and, because
// it happens in an effect cleanup, React tears down the whole tree.
export type PdfDoc = {
  numPages: number
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number }
    render(params: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): { promise: Promise<void>; cancel(): void }
    cleanup(): void
  }>
  cleanup(): void
}
export type PdfLoadingTask = { promise: Promise<PdfDoc>; destroy(): Promise<void> }

let pdfjsPromise: Promise<{ getDocument(src: Record<string, unknown>): PdfLoadingTask }> | null = null

export async function loadPdfJs() {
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

export async function pdfOriginalDigest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// A box in normalized visible-page space: 0..1 from the top-left, y downward.
// Because it is a fraction of the drawn page, it lands in the same place at any
// zoom and any device pixel ratio.
export type PageAnchor = { page: number; x: number; y: number; width: number; height: number }

const BLOCK_KIND_LABELS: Record<DocBlock['kind'], string> = {
  title: '标题', paragraph: '段落', list_item: '列表项',
}

export function PdfViewer({ sourceId, notebookId, initialPage = 1, anchor = null, expectedSha256, onPageChange }: {
  sourceId: string; notebookId?: string; initialPage?: number | null; anchor?: PageAnchor | null
  expectedSha256?: string; onPageChange?: (page: number) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const docRef = useRef<PdfDoc | null>(null)
  const selectedRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading')
  const [error, setError] = useState('')
  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(Math.max(1, initialPage || 1))
  const [zoom, setZoom] = useState(1.15)
  const [rendering, setRendering] = useState(false)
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

  useEffect(() => {
    if (initialPage && initialPage >= 1) {
      setPage(prev => (numPages ? Math.min(numPages, initialPage) : initialPage || prev))
    }
  }, [initialPage, numPages])

  useEffect(() => {
    // A new source is a new page grid: nothing about the old blocks can carry.
    setBlocks(null)
    setBlocksError('')
    setSelected(null)
  }, [sourceId])

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  useEffect(() => {
    if (status === 'ready') onPageChange?.(page)
  }, [onPageChange, page, status])

  async function toggleBlocks() {
    if (blocks) {
      setBlocks(null)
      setSelected(null)
      return
    }
    setBlocksLoading(true)
    setBlocksError('')
    try {
      const detail = await request<{ blocks?: DocBlock[] }>('GET', `/api/sources/${sourceId}`)
      setBlocks(detail.blocks ?? [])
    } catch (cause) {
      setBlocksError(errorMessage(cause))
    } finally {
      setBlocksLoading(false)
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
        const drawn = { width: Math.floor(cssViewport.width), height: Math.floor(cssViewport.height) }
        canvas.width = Math.floor(hiViewport.width)
        canvas.height = Math.floor(hiViewport.height)
        canvas.style.width = `${drawn.width}px`
        canvas.style.height = `${drawn.height}px`
        setPageSize(drawn)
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

  const pageBlocks = (blocks ?? []).filter(block => block.page === page)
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
          <div
            className="pdf-page-frame"
            style={pageSize ? { width: `${pageSize.width}px`, height: `${pageSize.height}px` } : undefined}
          >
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
            {blocks && pageBlocks.map(block => {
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
                />
              )
            })}
          </div>
        </div>
        {blockPanelOpen && <aside
          aria-label="块结构列表"
          data-testid="pdf-blocks-panel"
          style={{
            flex: '0 0 190px', maxHeight: 548, overflow: 'auto', padding: '8px 10px',
            border: '1px solid var(--border)', borderRadius: 7, background: '#f7f9f3', fontSize: 11,
          }}
        >
          {blocksError && <div className="error-box" role="alert" data-testid="pdf-blocks-error">{blocksError}</div>}
          {blocksLoading && <div><Loader2 size={13} className="spin" /> 正在读取块结构…</div>}
          {blocks && (pageBlocks.length === 0
            ? <div data-testid="pdf-blocks-empty">
              本页没有可用的块结构。块来自 PDF 文本层，扫描页与没有文本层的页面无法给出页内框。
            </div>
            : <>
              <div style={{ marginBottom: 6, color: 'var(--muted)' }}>第 {page} 页 · {pageBlocks.length} 块 · 阅读顺序</div>
              <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {pageBlocks.map(block => {
                  const active = selected?.id === block.id
                  return (
                    <li key={block.id}>
                      <button
                        type="button"
                        data-testid="pdf-block-item"
                        data-block-id={block.id}
                        aria-pressed={active}
                        onClick={() => setSelected(block)}
                        style={{
                          display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer',
                          border: `1px solid ${active ? '#b4541f' : 'var(--border)'}`,
                          borderRadius: 6, padding: '4px 6px', fontSize: 11,
                          background: active ? '#f4e6dc' : 'var(--paper)', color: 'inherit',
                        }}
                      >
                        <span style={{ color: 'var(--muted)', marginRight: 4 }}>
                          {block.ordinal + 1}. {BLOCK_KIND_LABELS[block.kind]}{block.line_count > 1 ? ` · ${block.line_count} 行` : ''}
                        </span>
                        {block.text.length > 70 ? `${block.text.slice(0, 70)}…` : block.text}
                      </button>
                    </li>
                  )
                })}
              </ol>
            </>)}
        </aside>}
      </div>
    </div>
  )
}
