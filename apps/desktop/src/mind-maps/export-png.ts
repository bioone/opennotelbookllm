import { BRANCHES, BRANCH_BUTTON, LINE_HEIGHT, NODE_FONT, NODE_PADDING, wrapLabel, type MapLayout } from './map-layout'

export async function downloadMapPng(layout: MapLayout, title: string, collapsed: ReadonlySet<string>) {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建图像画布。')
  const width = Math.max(layout.width, 340)
  const headingFont = '600 19px "Segoe UI", "Microsoft YaHei", sans-serif'
  ctx.font = headingFont
  const heading = wrapLabel(title, width - 44, value => ctx.measureText(value).width)
  const headerHeight = heading.length * 26 + 20
  const height = layout.height + headerHeight
  // Chromium and image viewers have finite texture sizes. Keep labels legible
  // and report the limit before allocating a very large bitmap.
  const scale = Math.min(2, 16384 / width, 16384 / height, Math.sqrt(24_000_000 / (width * height)))
  if (scale < 0.8) throw new Error('当前展开的导图超出图像尺寸上限，请收起部分分支后导出。')
  canvas.width = Math.ceil(width * scale)
  canvas.height = Math.ceil(height * scale)
  ctx.scale(scale, scale)
  ctx.fillStyle = '#f7f9f5'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#263a32'
  ctx.font = headingFont
  ctx.textBaseline = 'middle'
  heading.forEach((line, i) => ctx.fillText(line, 22, 22 + i * 26))
  ctx.translate(0, headerHeight)
  ctx.lineWidth = 1.5
  ctx.lineJoin = 'round'
  for (const { parent, child, middle } of layout.edges) {
    const start = parent.y + parent.height / 2, end = child.y + child.height / 2
    ctx.strokeStyle = BRANCHES[child.branch].line
    ctx.beginPath()
    ctx.moveTo(parent.x + parent.width, start); ctx.lineTo(middle, start)
    ctx.lineTo(middle, end); ctx.lineTo(child.x, end); ctx.stroke()
  }
  ctx.font = NODE_FONT
  for (const item of layout.boxes) {
    const palette = BRANCHES[item.branch], root = item.depth === 0
    ctx.fillStyle = root ? '#315b46' : palette.tint
    ctx.strokeStyle = root ? '#315b46' : palette.line
    ctx.beginPath(); ctx.roundRect(item.x, item.y, item.width, item.height, 8)
    ctx.fill(); ctx.stroke()
    ctx.fillStyle = root ? '#fff' : palette.ink
    const textTop = item.y + (item.height - item.lines.length * LINE_HEIGHT) / 2
    item.lines.forEach((line, i) => ctx.fillText(line, item.x + NODE_PADDING, textTop + (i + 0.5) * LINE_HEIGHT))
    if (item.node.children.length) {
      const x = item.x + item.width - NODE_PADDING - BRANCH_BUTTON / 2 + 4, y = item.y + item.height / 2
      ctx.strokeStyle = root ? '#fff' : palette.ink
      ctx.beginPath(); ctx.moveTo(x - 4, y); ctx.lineTo(x + 4, y)
      if (collapsed.has(item.node.id)) { ctx.moveTo(x, y - 4); ctx.lineTo(x, y + 4) }
      ctx.stroke()
    }
  }
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(result =>
    result ? resolve(result) : reject(new Error('PNG 编码失败，请重试。')), 'image/png'))
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  const name = Array.from(title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').trim()).slice(0, 100).join('').replace(/[. ]+$/, '')
  link.download = `${name || '思维导图'}.png`
  try { link.click() } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
