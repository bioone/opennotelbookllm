// Builds every shipped brand asset from the one hand-authored file.
//
//   assets/symbol.svg        ← the only file a human edits
//   assets/appicon.svg         rounded app icon (macOS / Linux / web)
//   assets/appicon-square.svg  full-bleed square (Windows .ico source)
//   assets/mono-ink.svg        single colour for light surfaces
//   assets/mono-paper.svg      single colour for dark surfaces
//   assets/lockup.svg          symbol + outlined wordmark
//   assets/*.png               PNG exports at the sizes a desktop app needs
//   src/BrandSymbol.tsx        generated, so the app's sidebar mark cannot drift
//
// Colours come from tools/palette.mjs, never from literals in here, so the
// assets, the board and the pixel check stay on one palette. The symbol itself
// carries the colours (it has to, it is the hand-authored artefact), so this
// script fails loudly if symbol.svg and palette.mjs disagree.
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconField, mono, palette } from './palette.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const brand = resolve(here, '..')
const root = resolve(brand, '..')
const assets = join(brand, 'assets')
const out = join(brand, 'build')

// The wordmark outline is produced by ttf-outline.py; check before reading so a
// missing file reports what to run instead of throwing ENOENT.
const wordmarkPathFile = join(out, 'wordmark-path.svg')
if (!existsSync(wordmarkPathFile)) {
  throw new Error(`missing ${wordmarkPathFile}\nrun: python brand/tools/ttf-outline.py brand/fonts/Inter-SemiBold.ttf "Open Notebook" -5 brand/build/wordmark-path.svg`)
}

// Inter 4.001, read from the font's own OS/2 table (sCapHeight 1490 / unitsPerEm
// 2048). Keeping the cap height -- rather than the nominal font size -- fixed is
// what makes the lockup survive a font swap: Segoe UI Semibold's ratio is 0.700,
// so carrying its size over would have set the wordmark 4% too tall.
const INTER_CAP_RATIO = 1490 / 2048
const SYMBOL_SIZE = 32
const CAP_HEIGHT = 0.45 * SYMBOL_SIZE // wordmark cap height = 45% of the symbol
const WORDMARK_X = 46
const BASELINE = 23.2
// The page path starts at x = 4.8 inside the 32-unit box, so the symbol carries
// its own 4.8 of left bleed; mirroring that on the right keeps the lockup even.
const BLEED = 4.8

mkdirSync(assets, { recursive: true })

const symbol = readFileSync(join(assets, 'symbol.svg'), 'utf8')

// --- guard: the hand-authored source and the palette must agree ---------------
const expected = { pg: palette.green.hex, mark: palette.amber.hex }
for (const [cls, hex] of Object.entries(expected)) {
  const rule = new RegExp(`\\.${cls}\\s*\\{[^}]*fill:\\s*(#[0-9A-Fa-f]{6})`)
  const found = rule.exec(symbol)
  if (!found) throw new Error(`assets/symbol.svg has no .${cls} fill rule; it and palette.mjs have drifted`)
  if (found[1].toUpperCase() !== hex.toUpperCase()) {
    throw new Error(`assets/symbol.svg .${cls} is ${found[1]} but palette.mjs says ${hex}; update one of them (palette.mjs is the reference)`)
  }
}

const onGreen = `.pg { fill: ${palette.paper.hex}; } .line { fill: ${palette.green.hex}; fill-opacity: 0.32; } .mark { fill: ${palette.amber.hex}; }`
const monoInkCss = `.pg { fill: ${mono.ink}; } .line { fill: ${mono.paper}; } .mark { fill: ${mono.ink}; }`
const monoPaperCss = `.pg { fill: ${mono.paper}; } .line { fill: ${mono.ink}; } .mark { fill: ${mono.paper}; }`

function restyle(svgText, css) {
  return svgText.replace(/<style>[\s\S]*?<\/style>/, `<style>\n    ${css}\n  </style>`)
}

function inner(svgText) {
  return svgText
    .replace(/<\?xml[^>]*\?>/, '')
    .replace(/<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .replace(/<title>[\s\S]*?<\/title>/, '')
    .replace(/<!--[\s\S]*?-->/, '')
}

function appIcon(svgText, css, radius) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="Open Notebook">
  <defs>
    <linearGradient id="field" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="${iconField.from}"/>
      <stop offset="1" stop-color="${iconField.to}"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="${radius}" fill="url(#field)"/>
  <g transform="translate(102.4 102.4) scale(9.6)">
  ${restyle(inner(svgText), css).trim()}
  </g>
</svg>
`
}

function rasterize(svgText, width, height = width) {
  return loadImage(Buffer.from(svgText)).catch(error => {
    writeFileSync(join(out, 'failed.svg'), svgText)
    throw new Error(`${error.message} (dumped to brand/build/failed.svg, ${svgText.length} bytes)`)
  }).then(image => {
    const canvas = createCanvas(width, height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image, 0, 0, width, height)
    return canvas.toBuffer('image/png')
  })
}

function sized(svgText, size) {
  return svgText.replace(
    /<svg([^>]*?)viewBox="0 0 (\d+) (\d+)"/,
    (match, attrs, w, h) =>
      `<svg${attrs}width="${size}" height="${(size * Number(h)) / Number(w)}" viewBox="0 0 ${w} ${h}"`
  )
}

// --- variants -----------------------------------------------------------------
const rounded = appIcon(symbol, onGreen, 115)
const square = appIcon(symbol, onGreen, 0)
writeFileSync(join(assets, 'appicon.svg'), rounded)
writeFileSync(join(assets, 'appicon-square.svg'), square)

const monoInk = restyle(symbol, monoInkCss)
const monoPaper = restyle(symbol, monoPaperCss)
writeFileSync(join(assets, 'mono-ink.svg'), monoInk)
writeFileSync(join(assets, 'mono-paper.svg'), monoPaper)

const wordmarkFile = readFileSync(wordmarkPathFile, 'utf8').trim().split('\n')
const unitsPerEm = Number(/units: (\d+)\/em/.exec(wordmarkFile[0])[1])
const advance = Number(/advance: (\d+)/.exec(wordmarkFile[0])[1])
const wordmarkPaths = wordmarkFile[1]

const fontSize = CAP_HEIGHT / INTER_CAP_RATIO
const wordmarkWidth = (advance * fontSize) / unitsPerEm
const lockupWidth = Math.round((WORDMARK_X + wordmarkWidth + BLEED) * 10) / 10
const lockup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${lockupWidth} 32" role="img" aria-label="Open Notebook">
  <g>
  ${inner(symbol).trim()}
  </g>
  <g transform="translate(${WORDMARK_X} ${BASELINE}) scale(${fontSize / unitsPerEm})" fill="${palette.ink.hex}">
    ${wordmarkPaths}
  </g>
</svg>
`
writeFileSync(join(assets, 'lockup.svg'), lockup)

// --- PNG exports --------------------------------------------------------------
const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512]
for (const size of ICON_SIZES) {
  writeFileSync(join(assets, `appicon-${size}.png`), await rasterize(sized(rounded, size), size))
}
writeFileSync(join(assets, 'symbol-256.png'), await rasterize(sized(symbol, 256), 256))
writeFileSync(join(assets, 'lockup-2x.png'), await rasterize(sized(lockup, 396), 396, (396 * 32) / lockupWidth))
writeFileSync(join(assets, 'mono-ink-256.png'), await rasterize(sized(monoInk, 256), 256))
writeFileSync(join(assets, 'mono-paper-256.png'), await rasterize(sized(monoPaper, 256), 256))

// --- the app's copy of the mark ----------------------------------------------
// React has no document-scoped <style> worth relying on here, so the symbol's
// class rules are folded into per-element attributes and the file is written as
// JSX. It is generated precisely so that a palette edit is one build run away
// from the running app.
const symbolBody = inner(symbol)
  .replace(/<style>[\s\S]*?<\/style>/, '')
  .trim()
  .replace(/class="pg"/g, `fill="${palette.green.hex}"`)
  .replace(/class="line"/g, `fill="#FFFFFF" fillOpacity={0.45}`)
  .replace(/class="mark"/g, `fill="${palette.amber.hex}"`)
if (/class=/.test(symbolBody)) {
  throw new Error('a class in assets/symbol.svg has no JSX mapping; add it to the generator')
}
const tsx = `// GENERATED FILE — do not edit by hand.
// Source: brand/assets/symbol.svg · Generator: brand/tools/build.mjs
// Colours come from brand/tools/palette.mjs. To change the mark, edit
// symbol.svg (shape) or palette.mjs (colour) and run \`node brand/tools/build.mjs\`.
export function BrandSymbol({ size = 23 }: { size?: number }) {
  return (
    <svg viewBox="0 0 ${SYMBOL_SIZE} ${SYMBOL_SIZE}" width={size} height={size} role="img" aria-label="Open Notebook" focusable="false">
${symbolBody.split('\n').map(line => line.trim()).filter(Boolean).map(line => `      ${line}`).join('\n')}
    </svg>
  )
}
`
writeFileSync(join(root, 'apps/desktop/src/BrandSymbol.tsx'), tsx)

console.log(`symbol -> ${ICON_SIZES.length} icon sizes, lockup ${lockupWidth}x32, BrandSymbol.tsx`)
console.log(`palette: green ${palette.green.hex} · amber ${palette.amber.hex} · ink ${palette.ink.hex} · paper ${palette.paper.hex}`)
