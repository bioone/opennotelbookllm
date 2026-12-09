import type { InfographicCard, InfographicDetail, InfographicOrientation, InfographicStyle } from './contracts'

export type InfographicImage = { svg: string; width: number; height: number }

type Ink = { paper: string; card: string; ink: string; muted: string; accent: string; line: string; soft: string }
const inks: Record<InfographicStyle, Ink> = {
  editorial: { paper: '#f4f1e8', card: '#fffcf5', ink: '#1e3030', muted: '#49605a', accent: '#176757', line: '#c4d0c6', soft: '#e4eee5' },
  technical: { paper: '#ecf3fb', card: '#ffffff', ink: '#172942', muted: '#475d76', accent: '#245b9e', line: '#c2d2e5', soft: '#e1edf9' },
  warm: { paper: '#fff3e6', card: '#fffaf2', ink: '#34261e', muted: '#6d5142', accent: '#a34728', line: '#ead0bc', soft: '#f8e2d2' },
}
const dimensions: Record<InfographicOrientation, readonly [number, number]> = {
  portrait: [1080, 1440],
  landscape: [1440, 900],
  square: [1080, 1080],
}
const fontFamily = "'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'Segoe UI', sans-serif"
const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const chineseCopy = {
  sources: '来源',
  evidence: '依据',
  edited: '人工展示值',
  original: '原值',
  cellText: '单元格原文',
  comparisonNote: '图中标注人工展示值，原值保留在数据卡中。',
  page: (page: number) => `第 ${page} 页`,
  comparison: (unit: string) => `同单位比较 · ${unit}`,
  editedSuffix: '（人工展示值）',
  scale: (min: number, max: number, unit: string) => `刻度 ${min} 至 ${max} ${unit} · 零基线`,
}
const englishCopy: typeof chineseCopy = {
  sources: 'Sources',
  evidence: 'Evidence',
  edited: 'Edited display',
  original: 'Original value',
  cellText: 'Original cell text',
  comparisonNote: 'Edited values are marked. Original values appear on the cards.',
  page: page => `p. ${page}`,
  comparison: unit => `Values in ${unit}`,
  editedSuffix: ' (edited display)',
  scale: (min, max, unit) => `Scale ${min} to ${max} ${unit} · Zero baseline`,
}

function templateCopy(language: InfographicDetail['language']) {
  const name = language?.trim().toLowerCase().replaceAll('_', '-')
  return !name || /^(zh(?:-|$)|chinese\b|mandarin\b|中文|汉语|漢語|简体中文|繁體中文)/u.test(name)
    ? chineseCopy : englishCopy
}

function cleanXml(text: string) {
  return Array.from(text, char => {
    const cp = char.codePointAt(0) ?? 0
    return cp === 9 || cp === 10 || cp === 13 ||
      (cp >= 32 && !(cp >= 0xd800 && cp <= 0xdfff) && cp !== 0xfffe && cp !== 0xffff)
      ? char : '\ufffd'
  }).join('')
}

function xml(text: string) {
  return cleanXml(text).replace(/[&<>"']/g, char => xmlEntities[char])
}

type Measure = (value: string, size: number, weight: number) => number

function typography(): Measure {
  const context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
  return (value, size, weight) => {
    if (!context) {
      return Array.from(value).reduce((width, char) => width + (char.charCodeAt(0) < 128 ? 0.68 : 1.05) * size, 0)
    }
    context.font = `${weight} ${size}px ${fontFamily}`
    const measured = context.measureText(value)
    return Math.max(measured.width, measured.actualBoundingBoxLeft + measured.actualBoundingBoxRight)
  }
}

function wrap(value: string, width: number, measure: (line: string) => number): string[] {
  const result: string[] = []
  for (const paragraph of cleanXml(value).replace(/\r\n?/g, '\n').split('\n')) {
    const chars = Array.from(segmenter.segment(paragraph), part => part.segment)
    if (!chars.length) result.push('')
    let start = 0
    while (start < chars.length) {
      let end = start
      let space: number | undefined
      let line = ''
      for (; end < chars.length; end++) {
        const next = line + chars[end]
        if (end > start && measure(next) > width) break
        line = next
        if (/\s/.test(chars[end])) space = end
      }
      // Prefer a whole word at a space, while allowing long identifiers and
      // strings without spaces to wrap at an intact grapheme.
      const stop = end < chars.length && space !== undefined && space > start ? space : end
      result.push(chars.slice(start, stop).join('').trimEnd())
      start = stop
      while (start < chars.length && /^\s+$/.test(chars[start])) start++
    }
  }
  return result
}

class Layout {
  readonly parts: string[] = []
  constructor(readonly measure: Measure) {}

  text(value: string, x: number, top: number, width: number, size: number, weight: number, fill: string) {
    const lineHeight = Math.ceil(size * 1.37)
    const lines = wrap(value, Math.max(1, width - 4), line => this.measure(line, size, weight))
    for (const [index, line] of lines.entries()) {
      if (line) {
        const baseline = top + size + index * lineHeight
        this.parts.push(`<text x="${x}" y="${baseline}" font-size="${size}" font-weight="${weight}" fill="${fill}" xml:space="preserve">${xml(line)}</text>`)
      }
    }
    return top + lines.length * lineHeight
  }

  rect(x: number, y: number, w: number, h: number, r: number, fill: string, stroke?: string) {
    this.parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"${stroke ? ` stroke="${stroke}"` : ''}/>`)
  }
}

type SourceNote = { title: string; excerpt?: string }

function evidenceNotes(cards: InfographicCard[], detail: InfographicDetail['detail'], copy: typeof chineseCopy) {
  const notes: SourceNote[] = []
  const index = new Map<string, number>()
  const add = (title: string, excerpt?: string) => {
    const key = JSON.stringify([title, excerpt])
    const previous = index.get(key)
    if (previous !== undefined) return previous
    notes.push({ title, excerpt })
    index.set(key, notes.length)
    return notes.length
  }
  const references = cards.map(card => {
    const refs = card.citations.map(citation => add(
      citation.page === null ? citation.source_title : `${citation.source_title} · ${copy.page(citation.page)}`,
      detail === 'detailed' ? citation.content : undefined,
    ))
    const cell = card.metric?.cell
    if (cell) {
      const title = cell.source_id ? card.citations.find(citation => citation.source_id === cell.source_id)?.source_title : undefined
      refs.push(add(`${title ? `${title} · ` : ''}${cell.sheet}!${cell.coordinate}`))
    }
    return Array.from(new Set(refs))
  })
  return { notes, references }
}

function displayMetric(metric: NonNullable<InfographicCard['metric']>) {
  return metric.display_value ?? metric.value
}

function metricText(value: string, unit: string) {
  return unit ? `${value} ${unit}` : value
}

function cardPanel(card: InfographicCard, refs: number[], width: number, measure: Measure, scheme: Ink, copy: typeof chineseCopy) {
  const layout = new Layout(measure)
  const pad = 26
  const inside = width - pad * 2
  let top = 24
  top = layout.text(card.heading, pad, top, inside, 29, 700, scheme.ink)
  if (card.metric) {
    const metric = card.metric
    const edited = metric.display_value != null && metric.display_value !== metric.value
    top = layout.text(metric.label, pad, top + 9, inside, 18, 600, scheme.muted)
    top = layout.text(metricText(displayMetric(metric), metric.unit), pad, top + 1, inside, 41, 700, scheme.accent)
    if (edited) {
      top = layout.text(`${copy.edited} · ${copy.original} ${metricText(metric.value, metric.unit)}`, pad, top + 2, inside, 17, 650, scheme.ink)
    }
    if (metric.cell) {
      const original = metricText(metric.value, metric.unit)
      if (metric.cell.raw.trim() !== original.trim()) {
        top = layout.text(`${copy.cellText} ${metric.cell.raw}`, pad, top + 3, inside, 17, 500, scheme.muted)
      }
    }
  }
  if (card.body.trim()) top = layout.text(card.body, pad, top + 12, inside, 21, 400, scheme.ink)
  if (refs.length) {
    top = layout.text(`${copy.evidence} ${refs.map(ref => `[${ref}]`).join(' ')}`, pad, top + 11, inside, 17, 600, scheme.muted)
  }
  return { content: layout.parts.join(''), height: top + 23 }
}

type MetricBar = {
  id: string
  label: string
  value: number
  display: string
  original: string
  edited: boolean
}

function comparableMetrics(cards: InfographicCard[]) {
  const groups = new Map<string, MetricBar[]>()
  for (const card of cards) {
    const metric = card.metric
    if (!metric || !metric.unit.trim()) continue
    const display = displayMetric(metric)
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(display.trim())) continue
    const value = Number(display)
    if (!Number.isFinite(value)) continue
    const unit = metric.unit.trim()
    const group = groups.get(unit) ?? []
    group.push({
      id: card.id, label: card.heading, value, display, original: metric.value,
      edited: metric.display_value != null && metric.display_value !== metric.value,
    })
    groups.set(unit, group)
  }
  return Array.from(groups.entries()).filter(([, group]) => group.length > 1 && group.some(item => item.value !== 0))
}

function comparison(
  page: Layout, originX: number, top: number, width: number, unit: string, bars: MetricBar[], scheme: Ink,
  copy: typeof chineseCopy,
) {
  const min = Math.min(0, ...bars.map(item => item.value))
  const max = Math.max(0, ...bars.map(item => item.value))
  const scale = Math.max(Math.abs(min), Math.abs(max))
  const normalizedMin = min / scale
  const span = max / scale - normalizedMin
  const inner = new Layout(page.measure)
  const pad = 26
  const left = pad
  const plotWidth = width - 2 * pad
  const at = (value: number) => left + plotWidth * (value / scale - normalizedMin) / span
  const zero = at(0)
  let y = inner.text(copy.comparison(unit), pad, 16, plotWidth, 23, 700, scheme.ink)
  if (bars.some(item => item.edited)) {
    y = inner.text(copy.comparisonNote, pad, y + 2, plotWidth, 16, 500, scheme.muted)
  }
  const firstRow = y + 13
  y = firstRow
  for (const item of bars) {
    y = inner.text(`${item.label} · ${metricText(item.display, unit)}${item.edited ? copy.editedSuffix : ''}`, pad, y, plotWidth, 17, 600, scheme.ink)
    y += 3
    inner.rect(left, y, plotWidth, 12, 6, scheme.soft)
    const end = at(item.value)
    const x = Math.min(zero, end)
    const w = Math.abs(end - zero)
    inner.parts.push(`<rect data-metric-bar="${xml(item.id)}" data-value="${xml(item.display)}" data-original-value="${xml(item.original)}" data-edited="${item.edited}" x="${x.toFixed(2)}" y="${y}" width="${w.toFixed(2)}" height="12" rx="${Math.min(6, w / 2).toFixed(2)}" fill="${scheme.accent}"/>`)
    y += 22
  }
  inner.parts.push(`<line data-zero-axis="true" x1="${zero.toFixed(2)}" y1="${firstRow + 19}" x2="${zero.toFixed(2)}" y2="${y - 10}" stroke="${scheme.muted}" stroke-width="1" stroke-dasharray="3 3"/>`)
  y = inner.text(copy.scale(min, max, unit), pad, y, plotWidth, 16, 500, scheme.muted)
  const height = y + 14
  page.parts.push(`<g transform="translate(${originX} ${top})" data-comparison-unit="${xml(unit)}" data-domain-min="${min}" data-domain-max="${max}"><rect width="${width}" height="${height}" rx="16" fill="${scheme.card}" stroke="${scheme.line}"/>${inner.parts.join('')}</g>`)
  return top + height
}

export function renderInfographic(detail: InfographicDetail): InfographicImage {
  const [width, height] = dimensions[detail.orientation]
  const scheme = inks[detail.style]
  const copy = templateCopy(detail.language)
  const pad = 60
  const gap = 20
  const inside = width - pad * 2
  const columns = detail.orientation === 'portrait' && detail.cards.length <= 2 ? 1 : 2
  const cardWidth = (inside - gap * (columns - 1)) / columns
  const layout = new Layout(typography())
  const { notes, references } = evidenceNotes(detail.cards, detail.detail, copy)
  let y = 0
  layout.rect(0, y, 76, 7, 3, scheme.accent)
  y = layout.text(detail.title, 0, 22, inside, detail.orientation === 'landscape' ? 56 : 51, 750, scheme.ink)
  y += 24
  for (let offset = 0; offset < detail.cards.length; offset += columns) {
    const cards = detail.cards.slice(offset, offset + columns)
    const panels = cards.map((card, index) => cardPanel(card, references[offset + index], cardWidth, layout.measure, scheme, copy))
    const rowHeight = Math.max(...panels.map(panel => panel.height))
    for (const [index, panel] of panels.entries()) {
      const x = (cardWidth + gap) * index
      layout.parts.push(`<g data-infographic-card="${xml(cards[index].id)}" transform="translate(${x} ${y})"><rect width="${cardWidth}" height="${rowHeight}" rx="16" fill="${scheme.card}" stroke="${scheme.line}"/>${panel.content}</g>`)
    }
    y += rowHeight + gap
  }
  for (const [unit, bars] of comparableMetrics(detail.cards)) {
    y = comparison(layout, 0, y, inside, unit, bars, scheme, copy) + gap
  }
  if (notes.length) {
    layout.rect(0, y + 1, inside, 1, 0, scheme.line)
    y = layout.text(copy.sources, 0, y + 13, inside, 23, 700, scheme.ink)
    for (const [index, note] of notes.entries()) {
      y = layout.text(`[${index + 1}] ${note.title}`, 0, y + 3, inside, 16, 650, scheme.ink)
      if (note.excerpt) y = layout.text(note.excerpt, 25, y, inside - 25, 16, 400, scheme.muted)
    }
  }
  // Fit the complete content onto the selected page, keeping the original
  // text as scalable SVG glyphs at every zoom level.
  const scale = Math.min(1, (height - pad * 2) / y)
  const x = (width - inside * scale) / 2
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" font-family="${xml(fontFamily)}"><title>${xml(detail.title)}</title><rect width="${width}" height="${height}" fill="${scheme.paper}"/><g transform="translate(${x} ${pad}) scale(${scale})">${layout.parts.join('')}</g></svg>`
  return { svg, width, height }
}

export function infographicImageUrl(svg: string) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

async function png(image: InfographicImage): Promise<Blob> {
  const source = new Image()
  source.src = infographicImageUrl(image.svg)
  await source.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法创建信息图 PNG 画布。')
  context.drawImage(source, 0, 0, image.width, image.height)
  return new Promise((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error('信息图 PNG 编码失败。')),
    'image/png',
  ))
}

export async function downloadInfographic(detail: InfographicDetail, format: 'svg' | 'png') {
  const image = renderInfographic(detail)
  const blob = format === 'png' ? await png(image) : new Blob([image.svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  const title = Array.from(detail.title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').trim()).slice(0, 100).join('').replace(/[. ]+$/, '')
  link.href = url
  link.download = `${title || '信息图'}.${format}`
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
