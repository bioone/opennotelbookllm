import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { loadImage } from '@napi-rs/canvas'
import { LocalCanvasFactory, checkScanImage, createRecognizer, ocrError, renderScan } from './ocr.mjs'

const require = createRequire(import.meta.url)
const { SCAN_EXTENSIONS } = require('./document-imports.cjs')
const MAX_BYTES = 50 * 1024 * 1024
const MAX_CHARS = 5_000_000
const MAX_MIXED_NATIVE_CHARS = 120
const MIN_SCAN_COVERAGE = 0.5

function areaScale([a, b, c, d]) { return Math.abs(a * d - b * c) }

// PDF.js reports each run in text space; transform [a,b,c,d,e,f] places it in
// PDF user space, where y grows upward from the bottom-left of the MediaBox.
function pageGeometry(page, text) {
  const [left, bottom, right, top] = page.view
  const width = right - left
  const height = top - bottom
  if (!(width > 0) || !(height > 0)) return null
  const items = []
  for (const item of text.items) {
    if (!('str' in item) || !item.str) continue
    const [a, b, c, d, e, f] = item.transform
    if (![a, b, c, d, e, f].every(Number.isFinite)) continue
    // The glyph box, in user space, translated back to the MediaBox origin.
    items.push({
      text: item.str,
      x: e - left,
      y: f - bottom,
      width: Math.abs(item.width) || Math.abs(a),
      height: Math.abs(item.height) || Math.abs(d),
    })
  }
  if (!items.length) return null
  return { rotate: page.rotate ?? 0, width, height, items }
}

async function hasPageSizedRaster(page, ops) {
  const [left, bottom, right, top] = page.view
  const minimum = (right - left) * (top - bottom) * MIN_SCAN_COVERAGE
  if (!(minimum > 0)) return false
  const { fnArray, argsArray } = await page.getOperatorList()
  const saved = []
  let scale = 1
  let area = 0
  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i]
    switch (fnArray[i]) {
      case ops.save: saved.push(scale); break
      case ops.restore:
      case ops.paintFormXObjectEnd: scale = saved.pop() ?? 1; break
      case ops.transform: scale *= areaScale(args); break
      case ops.paintFormXObjectBegin:
        saved.push(scale)
        if (args[0]) scale *= areaScale(args[0])
        break
      case ops.paintImageXObject:
      case ops.paintInlineImageXObject:
      case ops.paintImageMaskXObject: area += scale; break
      case ops.paintImageXObjectRepeat:
        area += scale * Math.abs(args[1] * args[2]) * (args[3].length / 2)
        break
      case ops.paintInlineImageXObjectGroup:
        for (const image of args[1]) area += scale * areaScale(image.transform)
        break
    }
    if (area >= minimum) return true
  }
  return false
}

function mergeScanText(native, scanned) {
  if (!native || !scanned) return native || scanned
  const normalize = line => line.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
  const existing = new Set(native.split('\n').map(normalize))
  const additional = scanned.split('\n').filter(line => line.trim() && !existing.has(normalize(line)))
  return [native, ...additional].join('\n')
}

// PDF.js otherwise chooses browser asset fetching in Electron utility processes.
class LocalPdfAssets {
  constructor({ cMapUrl, standardFontDataUrl, wasmUrl }) {
    this.directories = new Map([
      ['cMapUrl', cMapUrl], ['standardFontDataUrl', standardFontDataUrl], ['wasmUrl', wasmUrl],
    ])
  }

  async fetch({ kind, filename }) {
    const directory = this.directories.get(kind)
    if (!directory || typeof filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(filename)) {
      throw new Error('无效的 PDF 资源文件名')
    }
    return new Uint8Array(await readFile(path.join(directory, filename)))
  }
}

export async function extractFile(filename) {
  const info = await stat(filename)
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error('仅支持小于 50 MB 的文件。')
  const extension = path.extname(filename).toLowerCase()
  const image = SCAN_EXTENSIONS.includes(extension.slice(1))
  if (!image && !['.pdf', '.txt', '.md', '.markdown'].includes(extension)) throw new Error('当前支持 PDF、扫描图片、TXT 和 Markdown 文件。')
  const bytes = await readFile(filename)
  const title = path.basename(filename)
  if (image) {
    checkScanImage(bytes)
    const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    if ((extension === '.png' && !png) || (extension !== '.png' && !jpeg)) {
      throw ocrError('图片原件格式与扩展名不一致。')
    }
    // Check that the image decoder can actually open the picture. Header
    // dimensions alone cannot distinguish a valid no-word image from damage.
    try {
      const decoded = await loadImage(bytes)
      if (!(decoded.width > 0 && decoded.height > 0)) throw new Error('empty image')
    } catch {
      throw ocrError('图片原件无法解码，请重新保存为 PNG 或 JPEG。')
    }
    const ocr = createRecognizer()
    try {
      const content = await ocr.text(bytes)
      if (content.length > MAX_CHARS) throw new Error('扫描件识别文本超过 500 万字符，请拆分后导入。')
      return { title, kind: 'document', content, image_digest: createHash('sha256').update(bytes).digest('hex') }
    } finally { await ocr.close() }
  }
  if (extension !== '.pdf') {
    let content
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error('文本不是 UTF-8 编码，请另存为 UTF-8 后导入。') }
    if (!content.trim()) throw new Error('文件没有可读取的文本。')
    if (content.length > MAX_CHARS) throw new Error('文本超过 500 万字符，请拆分后导入。')
    return { title, kind: extension === '.txt' ? 'text' : 'markdown', content }
  }
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // Register PDF.js's inline worker; extraction is already isolated in the utility process.
  await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
  const pdfRoot = path.dirname(require.resolve('pdfjs-dist/package.json'))
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    disableWorkerRendering: true,
    useWorkerFetch: false,
    BinaryDataFactory: LocalPdfAssets,
    CanvasFactory: LocalCanvasFactory,
    canvasMaxAreaInBytes: 64 * 1024 * 1024,
    // PDF.js requires a literal trailing slash, even for local Windows paths.
    cMapUrl: path.join(pdfRoot, 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: path.join(pdfRoot, 'standard_fonts') + '/',
    wasmUrl: path.join(pdfRoot, 'wasm') + '/',
    verbosity: 0,
  })
  const ocr = createRecognizer()
  try {
    const doc = await task.promise
    if (doc.numPages > 1000) throw new Error('PDF 超过 1000 页，请拆分后导入。')
    const pages = []
    let total = 0
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number)
      try {
        const text = await page.getTextContent()
        const native = text.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim()
        // Keep the glyph boxes so a phrase can be anchored inside the page. A
        // scanned page has no text layer, so it simply carries no geometry.
        const geometry = pageGeometry(page, text)
        // A short text layer can be just a header or page number over a scan.
        const mixed = native && native.replace(/\s+/gu, '').length <= MAX_MIXED_NATIVE_CHARS
          && await hasPageSizedRaster(page, pdfjs.OPS)
        const content = !native || mixed
          ? mergeScanText(native, await ocr.text(await renderScan(page)))
          : native
        // Only native text has boxes. Keep the OCR supplement visible as a
        // separate quality signal, without assigning the scan a header's box.
        if (geometry && mixed && content !== native) geometry.includes_ocr = true
        total += content.length
        if (total > MAX_CHARS) throw new Error('PDF 提取文本超过 500 万字符，请拆分后导入。')
        pages.push(geometry ? { page: number, text: content, geometry } : { page: number, text: content })
      } finally { page.cleanup() }
    }
    if (!pages.some(page => page.text.trim())) throw ocrError('PDF 没有识别到正文。', 'ocr_empty')
    return { title, kind: 'pdf', pages }
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('PDF 已加密，请先解密后再导入。')
    throw error
  } finally {
    await ocr.close()
    await task.destroy()
  }
}

// Electron utility process protocol. Importing this module in tests does not start a server.
if (process.parentPort) {
  process.parentPort.once('message', async ({data}) => {
    try { process.parentPort.postMessage({ ok: true, data: await extractFile(data.filename) }) }
    catch (error) { process.parentPort.postMessage({ok:false,error:error.message || '文件提取失败。', extractionFailure: error.extractionFailure}) }
  })
}
