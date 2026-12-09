// Structural check on the rendered sheet, used instead of eyeballing the PNG:
// proves the page really rasterised and reports how much of the canvas each
// colour role covers.
//
// The roles come from tools/palette.mjs rather than from thresholds baked in
// here. The earlier version keyed on ranges tuned to palette v1 ("amber" was
// r>190 && g>130 && g<190 && b<110), so moving the palette would have quietly
// reclassified every accent pixel as "other" while the table still printed
// cleanly -- the check would have passed by going blind.
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chrome, hexToRgb, palette, paletteOrder } from './palette.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const file = process.argv[2] ?? join(resolve(here, '..'), 'logo-proposal.png')
if (!existsSync(file)) {
  console.error(`no board PNG at ${file}\nrun brand/tools/board.mjs, then capture.cjs (see brand/README.md)`)
  process.exit(1)
}

const roles = [
  ['white', '#FFFFFF'],
  ...paletteOrder.map(key => [key, palette[key].hex]),
  ...Object.entries(chrome).map(([name, hex]) => [`chrome.${name}`, hex]),
]
const rgb = roles.map(([, hex]) => hexToRgb(hex))

// Nearest-role lookup over a 32³ colour cube: one pass to build, one array index
// per pixel afterwards, so a 3000 x 4000 sheet stays fast.
const NEAR = 26
const LUT = new Uint8Array(32 * 32 * 32)
for (let i = 0; i < LUT.length; i++) {
  const r = ((i >> 10) & 31) * 8 + 4
  const g = ((i >> 5) & 31) * 8 + 4
  const b = (i & 31) * 8 + 4
  let best = -1
  let bestDistance = Infinity
  for (let role = 0; role < rgb.length; role++) {
    const [rr, gg, bb] = rgb[role]
    const distance = (r - rr) ** 2 + (g - gg) ** 2 + (b - bb) ** 2
    if (distance < bestDistance) {
      bestDistance = distance
      best = role
    }
  }
  LUT[i] = bestDistance <= NEAR * NEAR ? best + 1 : 0
}

const image = await loadImage(file)
const canvas = createCanvas(image.width, image.height)
const ctx = canvas.getContext('2d')
ctx.drawImage(image, 0, 0)
const { data } = ctx.getImageData(0, 0, image.width, image.height)

const total = image.width * image.height
const BANDS = 8
const tally = new Array(roles.length + 1).fill(0)
const bandTally = Array.from({ length: BANDS }, () => new Array(roles.length + 1).fill(0))
for (let i = 0, pixel = 0; i < data.length; i += 4, pixel++) {
  const role = LUT[((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3)]
  tally[role]++
  bandTally[Math.min(BANDS - 1, Math.floor((pixel / image.width / image.height) * BANDS))][role]++
}

const share = index => tally[index] / total
const of = name => share(roles.findIndex(([role]) => role === name) + 1)
const sum = (...names) => names.reduce((acc, name) => acc + of(name), 0)
const label = index => (index === 0 ? 'mixed' : roles[index - 1][0])

console.log(`size          ${image.width} x ${image.height}`)
for (const [index, [name]] of roles.entries()) {
  console.log(`${name.padEnd(13)} ${(100 * share(index + 1)).toFixed(3)}%`)
}
console.log(`${'mixed'.padEnd(13)} ${(100 * share(0)).toFixed(3)}%   (antialiasing, gradients, anything off-palette)`)

// A blank run of bands is how a half-rendered or clipped sheet shows up, which a
// single-pixel landmark sample would happily miss.
console.log(`\nper band (${BANDS} slices, top to bottom): dominant roles`)
for (const [index, band] of bandTally.entries()) {
  const top = band
    .map((count, role) => ({ role, share: count / (total / BANDS) }))
    .sort((a, b) => b.share - a.share)
    .slice(0, 3)
    .map(({ role, share }) => `${label(role)} ${(100 * share).toFixed(0)}%`)
  console.log(`  ${String(index + 1).padStart(2)}/${BANDS}  ${top.join('   ')}`)
}

const gates = [
  ['page is mostly paper', sum('paper', 'white') > 0.2],
  ['green marks rendered', sum('green', 'greenDeep', 'greenLight') > 0.003],
  ['amber accent rendered', sum('amber', 'amberLight') > 0.00005],
  ['type rendered', of('ink') > 0.0005],
  // Every palette role is drawn somewhere on the sheet: if a tile silently
  // stopped rendering, its colour would simply vanish from the canvas.
  ['every palette role in use', paletteOrder.every(key => of(key) > 0.0002)],
]
console.log('')
for (const [name, ok] of gates) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
process.exit(gates.every(([, ok]) => ok) ? 0 : 1)
