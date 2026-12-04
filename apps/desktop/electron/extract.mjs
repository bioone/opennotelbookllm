import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const MAX_BYTES = 50 * 1024 * 1024
const MAX_CHARS = 5_000_000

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
  if (!['.pdf', '.txt', '.md', '.markdown'].includes(extension)) throw new Error('当前支持 PDF、TXT 和 Markdown 文件。')
  const bytes = await readFile(filename)
  const title = path.basename(filename)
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
    // PDF.js requires a literal trailing slash, even for local Windows paths.
    cMapUrl: path.join(pdfRoot, 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: path.join(pdfRoot, 'standard_fonts') + '/',
    wasmUrl: path.join(pdfRoot, 'wasm') + '/',
    verbosity: 0,
  })
  try {
    const doc = await task.promise
    if (doc.numPages > 1000) throw new Error('PDF 超过 1000 页，请拆分后导入。')
    const pages = []
    let total = 0
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number)
      const text = await page.getTextContent()
      const content = text.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim()
      total += content.length
      if (total > MAX_CHARS) throw new Error('PDF 提取文本超过 500 万字符，请拆分后导入。')
      pages.push({ page: number, text: content })
      page.cleanup()
    }
    if (!pages.some(page => page.text.trim())) throw new Error('PDF 没有文本层，可能是扫描件。当前版本尚未接入 OCR。')
    return { title, kind: 'pdf', pages }
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('PDF 已加密，请先解密后再导入。')
    throw error
  } finally { await task.destroy() }
}

// Electron utility process protocol. Importing this module in tests does not start a server.
if (process.parentPort) {
  process.parentPort.once('message', async ({data}) => {
    try { process.parentPort.postMessage({ ok: true, data: await extractFile(data.filename) }) }
    catch (error) { process.parentPort.postMessage({ok:false,error:error.message || '文件提取失败。'}) }
  })
}
