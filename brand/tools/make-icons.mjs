// Turns the vector mark into the two container formats the OSes actually read.
//
//   assets/icon.ico   Windows: full-bleed square artwork, PNG-compressed entries
//   assets/icon.icns  macOS:   rounded artwork, ic07–ic14
//
// Why this is written by hand rather than delegated to electron-builder:
// electron-builder 26 dropped app-builder-bin and now downloads an `icons`
// toolset on first build, so icon conversion there needs the network once. The
// containers are simple enough to write directly, which keeps the packaged icon
// reproducible offline. Both formats embed the PNGs produced here verbatim.
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const assets = resolve(here, '..', 'assets')

// Rasterising needs the root element to carry width/height, so the shipped SVGs
// stay viewBox-only and get sized on the way in.
function sized(svgText, size) {
  return svgText.replace(
    /<svg([^>]*?)viewBox="0 0 (\d+) (\d+)"/,
    (match, attrs, w, h) => `<svg${attrs}width="${size}" height="${(size * Number(h)) / Number(w)}" viewBox="0 0 ${w} ${h}"`
  )
}

async function render(svgFile, size) {
  const image = await loadImage(Buffer.from(sized(readFileSync(svgFile, 'utf8'), size)))
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0, size, size)
  return canvas.toBuffer('image/png')
}

// --- ICO ----------------------------------------------------------------------
// ICONDIR (6 bytes) + one 16-byte ICONDIRENTRY per image + the PNG payloads.
// Width/height 0 is how 256 is spelled in this format.
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
const entries = []
for (const size of ICO_SIZES) {
  entries.push({ size, data: await render(join(assets, 'appicon-square.svg'), size) })
}
const ico = Buffer.alloc(6 + 16 * entries.length)
ico.writeUInt16LE(0, 0) // reserved
ico.writeUInt16LE(1, 2) // type: icon
ico.writeUInt16LE(entries.length, 4)
let offset = ico.length
for (const [index, { size, data }] of entries.entries()) {
  const at = 6 + 16 * index
  ico.writeUInt8(size >= 256 ? 0 : size, at)
  ico.writeUInt8(size >= 256 ? 0 : size, at + 1)
  ico.writeUInt8(0, at + 2) // palette size
  ico.writeUInt8(0, at + 3) // reserved
  ico.writeUInt16LE(1, at + 4) // colour planes
  ico.writeUInt16LE(32, at + 6) // bits per pixel
  ico.writeUInt32LE(data.length, at + 8)
  ico.writeUInt32LE(offset, at + 12)
  offset += data.length
}
writeFileSync(join(assets, 'icon.ico'), Buffer.concat([ico, ...entries.map(entry => entry.data)]))

// --- ICNS ---------------------------------------------------------------------
// 'icns' + total length, then type/length/payload chunks. ic07–ic10 are the 1x
// sizes, ic11–ic14 the @2x ones that Retina actually picks up.
const ICNS_TYPES = [
  ['ic11', 32], // 16pt @2x
  ['ic12', 64], // 32pt @2x
  ['ic07', 128],
  ['ic08', 256],
  ['ic13', 256], // 128pt @2x
  ['ic09', 512],
  ['ic14', 512], // 256pt @2x
  ['ic10', 1024], // 512pt @2x
]
const rendered = new Map()
const chunks = []
for (const [type, size] of ICNS_TYPES) {
  if (!rendered.has(size)) rendered.set(size, await render(join(assets, 'appicon.svg'), size))
  const data = rendered.get(size)
  const header = Buffer.alloc(8)
  header.write(type, 0, 4, 'ascii')
  header.writeUInt32BE(8 + data.length, 4)
  chunks.push(header, data)
}
const icnsBody = Buffer.concat(chunks)
const icnsHead = Buffer.alloc(8)
icnsHead.write('icns', 0, 4, 'ascii')
icnsHead.writeUInt32BE(8 + icnsBody.length, 4)
writeFileSync(join(assets, 'icon.icns'), Buffer.concat([icnsHead, icnsBody]))

// --- read both files back and prove the structure -----------------------------
// A malformed container fails silently: the OS just falls back to its default
// icon, which is exactly the bug this whole change exists to remove.
const check = readFileSync(join(assets, 'icon.ico'))
const declared = check.readUInt16LE(4)
if (check.readUInt16LE(0) !== 0 || check.readUInt16LE(2) !== 1) throw new Error('icon.ico: bad ICONDIR')
if (declared !== ICO_SIZES.length) throw new Error(`icon.ico: ${declared} entries, expected ${ICO_SIZES.length}`)
const seen = []
for (let i = 0; i < declared; i++) {
  const at = 6 + 16 * i
  const at128 = check.readUInt8(at) === 0 ? 256 : check.readUInt8(at)
  const length = check.readUInt32LE(at + 8)
  const start = check.readUInt32LE(at + 12)
  const png = check.subarray(start, start + length)
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error(`icon.ico: entry ${at128} is not a PNG`)
  if (png.readUInt32BE(16) !== at128 || png.readUInt32BE(20) !== at128) {
    throw new Error(`icon.ico: entry claims ${at128}px but carries ${png.readUInt32BE(16)}px`)
  }
  seen.push(at128)
}

const apple = readFileSync(join(assets, 'icon.icns'))
if (apple.subarray(0, 4).toString('ascii') !== 'icns') throw new Error('icon.icns: bad magic')
if (apple.readUInt32BE(4) !== apple.length) {
  throw new Error(`icon.icns: header says ${apple.readUInt32BE(4)} bytes, file is ${apple.length}`)
}
const types = []
for (let at = 8; at < apple.length;) {
  const type = apple.subarray(at, at + 4).toString('ascii')
  const length = apple.readUInt32BE(at + 4)
  if (length < 8 || at + length > apple.length) throw new Error(`icon.icns: chunk ${type} runs past the file`)
  if (apple.readUInt32BE(at + 8) !== 0x89504e47) throw new Error(`icon.icns: chunk ${type} is not a PNG`)
  // PNG payload starts at at+8, so IHDR's width/height sit 16 bytes further on.
  types.push(`${type}:${apple.readUInt32BE(at + 24)}px`)
  at += length
}

console.log(`icon.ico   ${check.length} bytes · ${seen.join(' / ')}`)
console.log(`icon.icns  ${apple.length} bytes · ${types.join(' ')}`)
