import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createCanvas } from '@napi-rs/canvas'
import { imageSize } from 'image-size'

const require = createRequire(import.meta.url)
const MAX_INPUT_PIXELS = 20_000_000
const MAX_RENDER_PIXELS = 8_000_000
const MAX_EDGE = 4_500

export function ocrError(message, extractionFailure = 'ocr') {
  return Object.assign(new Error(message), { extractionFailure })
}

export class LocalCanvasFactory {
  create(width, height) {
    const canvas = createCanvas(width, height)
    return { canvas, context: canvas.getContext('2d') }
  }

  reset(surface, width, height) {
    surface.canvas.width = width
    surface.canvas.height = height
  }

  destroy(surface) {
    this.reset(surface, 1, 1)
    surface.canvas = null
    surface.context = null
  }

  getNoAlphaContext(canvas) {
    return canvas.getContext('2d', { alpha: false })
  }
}

export async function renderScan(page) {
  const base = page.getViewport({ scale: 1 })
  if (!(base.width > 0 && base.height > 0 && Number.isFinite(base.width * base.height))) {
    throw ocrError('扫描页尺寸无效。')
  }
  const scale = Math.min(2.8, MAX_EDGE / Math.max(base.width, base.height), Math.sqrt(MAX_RENDER_PIXELS / (base.width * base.height)))
  const viewport = page.getViewport({ scale })
  const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)))
  try {
    await page.render({ canvas, viewport, background: 'white' }).promise
    return await canvas.encode('png')
  } finally {
    canvas.width = 1
    canvas.height = 1
  }
}

export function checkScanImage(bytes) {
  let dimensions
  try { dimensions = imageSize(bytes) }
  catch { throw ocrError('扫描图片损坏，请重新保存为 PNG 或 JPEG。') }
  const { type, width, height } = dimensions
  if (!['png', 'jpg'].includes(type)) throw ocrError('扫描图片格式无效，仅支持 PNG 和 JPEG。')
  if (!(width > 0 && height > 0)) throw ocrError('扫描图片尺寸无效。')
  if (width * height > MAX_INPUT_PIXELS || Math.max(width, height) > 12_000) {
    throw ocrError('扫描图片尺寸超过上限，请缩小图片后重试。', 'too_large')
  }
}

async function openRecognizer() {
  const { createWorker, OEM } = await import('tesseract.js')
  const languages = ['eng', 'chi_sim']
  const bundled = await mkdtemp(path.join(tmpdir(), 'on-ocr-language-'))
  try {
    await Promise.all(languages.map(code => {
      const model = require(`@tesseract.js-data/${code}`)
      const name = `${code}.traineddata.gz`
      return copyFile(path.join(path.dirname(model.langPath), '4.0.0_best_int', name), path.join(bundled, name))
    }))
    // Each worker loads both bundled language files from this local directory.
    let fail
    const failure = new Promise((_, reject) => { fail = reject })
    return await Promise.race([createWorker(languages, OEM.LSTM_ONLY, {
      langPath: bundled, cacheMethod: 'none', errorHandler: fail,
    }), failure])
  } finally { await rm(bundled, { recursive: true, force: true }).catch(() => {}) }
}

export function createRecognizer() {
  let ready
  return {
    async text(image) {
      try {
        const worker = await (ready ??= openRecognizer())
        return (await worker.recognize(image)).data.text.trim()
      } catch { throw ocrError('扫描件 OCR 失败，请检查文件或重新安装桌面应用。') }
    },
    async close() {
      const worker = await ready?.catch(() => null)
      await worker?.terminate()
    },
  }
}
