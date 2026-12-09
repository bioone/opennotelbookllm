// The brand palette, in one place, because three consumers need the same hexes:
// build.mjs (asset variants), board.mjs (the board's own CSS) and
// verify-board.mjs (which classifies rendered pixels by colour role).
// Keeping them in one module is what stops the assets, the board and the pixel
// check from drifting apart on the next palette tweak.
//
// v2 "Morandi": the three colours that carried the weight moved; the two that
// did not, did not. What made v1 feel heavy was chroma, not darkness -- 证据琥珀
// sat at S 61.5% against a green that was already a muted S 22.3%. So:
//   品牌绿   same lightness, half the chroma  (on white 6.06 -> 6.11:1)
//   证据赭   lighter and much greyer         (fold vs page 2.43 -> 2.77:1)
//   暖白纸   a touch warmer
// Lightness was deliberately protected: 16px legibility is carried by value
// separation, so the fold is *more* visible than it was, not less.
// 正文墨色 and 浅灰绿 stay as they were -- body text has to stay dark, and the
// sidebar tile was already the muted colour in the set.

export const palette = {
  green: {
    hex: '#4E6355',
    name: '品牌绿',
    role: '主色。书页、字标强调。桌面端 --green 取同一个值',
    was: '#446B4F',
  },
  greenDeep: {
    hex: '#425548',
    name: '品牌绿 · 深',
    role: '应用图标底色渐变深端。桌面端 --green-dark 取同一个值',
    was: '#34543E',
  },
  greenLight: {
    hex: '#61786A',
    name: '品牌绿 · 浅',
    role: '应用图标底色渐变浅端',
    was: '#4E7A59',
  },
  amber: {
    hex: '#C2A57F',
    name: '证据赭',
    role: '唯一暖色，只用于「被引用的那一处」',
    was: '#D19A3E',
  },
  amberLight: {
    hex: '#D6C09C',
    name: '证据赭 · 亮',
    role: '深底上的强调文字，不要在深底直接放证据赭',
    was: '#D19A3E',
  },
  ink: {
    hex: '#263A32',
    name: '正文墨色',
    role: '字标、单色版、深底块',
    was: '#263A32',
    unchanged: true,
  },
  paper: {
    hex: '#FAF8F3',
    name: '暖白纸',
    role: '画板与图标底色；也是图标里书页的白',
    was: '#FBFCF8',
  },
  mist: {
    hex: '#E5ECDC',
    name: '浅灰绿',
    role: '侧边栏品牌区底色',
    was: '#E5ECDC',
    unchanged: true,
  },
}

// Order used by the board's swatch table and by the pixel classifier.
export const paletteOrder = ['green', 'greenDeep', 'greenLight', 'amber', 'amberLight', 'ink', 'paper', 'mist']

// Sits behind every app icon.
export const iconField = { from: palette.greenLight.hex, to: palette.greenDeep.hex }

export const hexToRgb = hex => {
  const value = parseInt(hex.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

// How the one-colour variants are told apart from the coloured ones.
export const mono = { ink: palette.ink.hex, paper: '#FFFFFF' }

// The sheet's own chrome: hairlines, secondary text, mock surfaces. board.mjs
// paints with these and verify-board.mjs classifies rendered pixels with them,
// so the pixel report cannot drift from what was actually drawn.
export const chrome = {
  line: '#E4E6DE',
  muted: '#66736A',
  body: '#55635A',
  mockSurface: '#F2F4ED',
}
