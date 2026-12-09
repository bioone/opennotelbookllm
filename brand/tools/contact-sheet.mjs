// Working contact sheet: rasterizes the mark at real pixel sizes so it can be
// judged on light and dark surfaces, 16px included. Not a shipped asset -- the
// board is. This exists because the board's stress row is small on screen, and
// 16px legibility is the single claim the whole mark rests on.
import { GlobalFonts, createCanvas, loadImage } from '@napi-rs/canvas'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chrome, palette } from './palette.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const brand = resolve(here, '..')
const assets = join(brand, 'assets')

GlobalFonts.registerFromPath(join(brand, 'fonts', 'Inter-SemiBold.ttf'), 'Inter Semi')
const FAMILY = '"Inter Semi", "Segoe UI", "Microsoft YaHei"'

const rows = [
  { name: '彩色 · 浅底', file: 'symbol.svg', surface: '#FFFFFF', ink: palette.ink.hex, caption: chrome.muted },
  { name: '彩色 · 品牌纸', file: 'symbol.svg', surface: palette.paper.hex, ink: palette.ink.hex, caption: chrome.muted },
  { name: '单色 · 深底', file: 'mono-paper.svg', surface: palette.ink.hex, ink: '#DCE4DA', caption: '#A9B6AC' },
]
const ladder = [128, 64, 32, 24, 16]
const SCALE = 2
const PAD = 28
const LABEL_W = 190
const PREVIEW = 140
const ROW_H = 168

const columns = []
let cursor = LABEL_W + PAD + PREVIEW + 44
for (const size of ladder) {
  columns.push({ size, x: cursor })
  cursor += Math.max(size, 56) + 30
}
const width = cursor + PAD
const height = PAD * 2 + ROW_H * rows.length + 104

const canvas = createCanvas(width * SCALE, height * SCALE)
const ctx = canvas.getContext('2d')
ctx.scale(SCALE, SCALE)

function text(value, x, y, { size = 13, weight = '400', color = chrome.body } = {}) {
  ctx.fillStyle = color
  ctx.font = `${weight} ${size}px ${FAMILY}`
  ctx.fillText(value, x, y)
}

ctx.fillStyle = palette.paper.hex
ctx.fillRect(0, 0, width, height)

text('抽查：真实像素尺寸下的可读性', PAD, 46, { size: 22, weight: '600', color: palette.ink.hex })
text('左侧 140px 为矢量放大预览，右侧 128 / 64 / 32 / 24 / 16 为实际像素尺寸', PAD, 70, { size: 13 })

// The shipped SVGs carry only a viewBox (correct for the web); the rasterizer
// needs intrinsic dimensions, so they are injected for rendering only.
function sized(svgText, size = 512) {
  return svgText.replace(
    /<svg([^>]*?)viewBox="0 0 (\d+) (\d+)"/,
    (match, attrs, w, h) =>
      `<svg${attrs}width="${size}" height="${(size * Number(h)) / Number(w)}" viewBox="0 0 ${w} ${h}"`
  )
}

for (const [index, row] of rows.entries()) {
  const image = await loadImage(Buffer.from(sized(readFileSync(join(assets, row.file), 'utf8'))))
  const top = 104 + index * ROW_H
  ctx.fillStyle = row.surface
  ctx.fillRect(0, top, width, ROW_H)
  ctx.fillStyle = chrome.line
  ctx.fillRect(0, top, width, 1)
  ctx.fillRect(0, top + ROW_H - 1, width, 1)

  text(row.name, PAD, top + ROW_H / 2 + 5, { size: 15, weight: '600', color: row.ink })
  ctx.drawImage(image, LABEL_W + PAD, top + (ROW_H - PREVIEW) / 2, PREVIEW, PREVIEW)
  for (const { size, x } of columns) {
    ctx.drawImage(image, x, top + (ROW_H - size) / 2 - 6, size, size)
    text(`${size}`, x, top + ROW_H - 14, { size: 12, color: row.caption })
  }
}

writeFileSync(join(brand, 'build', 'contact-sheet.png'), canvas.toBuffer('image/png'))
console.log(`contact sheet written: ${width * SCALE} x ${height * SCALE}`)
