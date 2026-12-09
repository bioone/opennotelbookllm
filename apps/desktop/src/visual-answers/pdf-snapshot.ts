export type PdfVisualRegion = { x: number; y: number; width: number; height: number }
export type PdfVisualSnapshot = {
  image_base64: string
  mime_type: 'image/png'
  width: number
  height: number
  original_sha256: string
  page: number
  region: PdfVisualRegion
}

export const WHOLE_PAGE: PdfVisualRegion = { x: 0, y: 0, width: 1, height: 1 }
export const MAX_PAGE_EDGE = 2048
const MAX_PNG_BYTES = 8 * 1024 * 1024

export function validRegion(region: PdfVisualRegion): boolean {
  const { x, y, width, height } = region
  return [x, y, width, height].every(Number.isFinite) && x >= 0 && y >= 0
    && width > 0 && height > 0 && x + width <= 1 + Number.EPSILON && y + height <= 1 + Number.EPSILON
}

function pixelEdge(fraction: number, pixels: number, round: (n: number) => number): number {
  const edge = fraction * pixels
  const integer = Math.round(edge)
  // E.g. 55% of 400 px is exactly row 220, although 0.55 * 400 rounds slightly upward.
  return Math.abs(edge - integer) <= 2 * pixels * Number.EPSILON ? integer : round(edge)
}

function pngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob =>
    blob?.type === 'image/png' ? resolve(blob) : reject(new Error('无法生成 PDF 选区的 PNG 图像。')), 'image/png'))
}

function readBase64(blob: Blob, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const cancel = () => reader.abort()
    signal.addEventListener('abort', cancel, { once: true })
    reader.onloadend = () => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(signal.reason)
      else if (reader.error || typeof reader.result !== 'string') reject(new Error('无法读取 PDF 选区图像。'))
      else resolve(reader.result.slice(reader.result.indexOf(',') + 1))
    }
    reader.readAsDataURL(blob)
  })
}

export async function snapshotPage(
  source: HTMLCanvasElement, selection: PdfVisualRegion, page: number, sha256: string, signal: AbortSignal,
): Promise<PdfVisualSnapshot> {
  signal.throwIfAborted()
  if (!validRegion(selection) || !source.width || !source.height) throw new Error('PDF 选区无效。')
  const left = pixelEdge(selection.x, source.width, Math.ceil)
  const top = pixelEdge(selection.y, source.height, Math.ceil)
  // Round inward. The transmitted image must contain only selected pixels.
  const right = Math.min(source.width, pixelEdge(selection.x + selection.width, source.width, Math.floor))
  const bottom = Math.min(source.height, pixelEdge(selection.y + selection.height, source.height, Math.floor))
  const cropWidth = right - left
  const cropHeight = bottom - top
  if (cropWidth < 1 || cropHeight < 1) throw new Error('选区不足一个像素，请扩大选区。')
  const region = { x: left / source.width, y: top / source.height, width: cropWidth / source.width, height: cropHeight / source.height }
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, MAX_PAGE_EDGE / Math.max(cropWidth, cropHeight))
  let width = Math.max(1, Math.floor(cropWidth * scale))
  let height = Math.max(1, Math.floor(cropHeight * scale))
  try {
    for (;;) {
      signal.throwIfAborted()
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) throw new Error('无法读取 PDF 选区。')
      ctx.drawImage(source, left, top, cropWidth, cropHeight, 0, 0, width, height)
      const blob = await pngBlob(canvas)
      signal.throwIfAborted()
      if (blob.size <= MAX_PNG_BYTES) {
        const image_base64 = await readBase64(blob, signal)
        return { image_base64, mime_type: 'image/png', width, height, page, region, original_sha256: sha256 }
      }
      const factor = 0.9 * Math.sqrt(MAX_PNG_BYTES / blob.size)
      const nextWidth = Math.max(1, Math.floor(width * factor))
      const nextHeight = Math.max(1, Math.floor(height * factor))
      if (width === nextWidth && height === nextHeight) throw new Error('PDF 选区超过 8 MiB，请缩小选区。')
      width = nextWidth
      height = nextHeight
    }
  } finally {
    canvas.width = canvas.height = 0
  }
}
