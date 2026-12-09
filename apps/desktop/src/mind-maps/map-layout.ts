import type { MindMapNode } from '../types'

export const NODE_FONT = '600 14px "Segoe UI", "Microsoft YaHei", sans-serif'
export const LINE_HEIGHT = 20
export const NODE_PADDING = 12
export const BRANCH_BUTTON = 25
export const BRANCHES = [
  { ink: '#275747', tint: '#edf6ef', line: '#78a88c' },
  { ink: '#345978', tint: '#edf4fa', line: '#7ea4c2' },
  { ink: '#795239', tint: '#fcf3e9', line: '#c79b74' },
  { ink: '#64517c', tint: '#f4eff9', line: '#aa92bb' },
]

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const words = new Intl.Segmenter(undefined, { granularity: 'word' })
type Measure = (value: string) => number

export function wrapLabel(label: string, width: number, measure: Measure): string[] {
  const lines: string[] = []
  let line = ''
  const finish = () => {
    if (line.trimEnd()) lines.push(line.trimEnd())
    line = ''
  }
  for (const { segment } of words.segment(label.trim().replace(/\s+/gu, ' '))) {
    if (line && measure(line + segment) > width) finish()
    if (!segment.trim() && !line) continue
    if (measure(segment) <= width) {
      line += segment
      continue
    }
    for (const { segment: character } of graphemes.segment(segment)) {
      if (line && measure(line + character) > width) finish()
      line += character
    }
  }
  finish()
  return lines.length ? lines : ['']
}

export type MapBox = {
  node: MindMapNode; x: number; y: number; width: number; height: number
  depth: number; branch: number; lines: string[]
}
type Branch = { box: MapBox; children: Branch[]; span: number }
export type MapEdge = { parent: MapBox; child: MapBox; middle: number }
export type MapLayout = { boxes: MapBox[]; edges: MapEdge[]; width: number; height: number }

export function layoutMap(root: MindMapNode, collapsed: ReadonlySet<string>, measure: Measure): MapLayout {
  const outer = 22, columnGap = 44, rowGap = 14
  const columnWidths: number[] = []
  const boxes: MapBox[] = [], edges: MapEdge[] = []
  function size(node: MindMapNode, depth: number, branch: number): Branch {
    const lines = wrapLabel(node.title, 150, measure)
    const labelWidth = Math.max(80, ...lines.map(measure))
    const width = Math.ceil(labelWidth) + NODE_PADDING * 2 + (node.children.length ? BRANCH_BUTTON : 0)
    const height = Math.max(44, lines.length * LINE_HEIGHT + 16)
    columnWidths[depth] = Math.max(columnWidths[depth] ?? 0, width)
    const children = collapsed.has(node.id) ? [] : node.children.map((child, index) =>
      size(child, depth + 1, depth === 0 ? index % BRANCHES.length : branch))
    const childrenHeight = children.reduce((sum, child) => sum + child.span, 0) + Math.max(0, children.length - 1) * rowGap
    return { box: { node, depth, branch, lines, width, height, x: 0, y: 0 }, children, span: Math.max(height, childrenHeight) }
  }
  const tree = size(root, 0, 0)
  const columns: number[] = []
  let right = outer
  for (const width of columnWidths) { columns.push(right); right += width + columnGap }
  function place(tree: Branch, top: number) {
    const { box, children, span } = tree
    box.x = columns[box.depth]
    box.y = Math.round(top + (span - box.height) / 2)
    boxes.push(box)
    const childHeight = children.reduce((sum, child) => sum + child.span, 0) + Math.max(0, children.length - 1) * rowGap
    let nextTop = top + (span - childHeight) / 2
    for (const child of children) {
      place(child, nextTop)
      edges.push({ parent: box, child: child.box, middle: columns[child.box.depth] - columnGap / 2 })
      nextTop += child.span + rowGap
    }
  }
  place(tree, outer)
  return { boxes, edges, width: right - columnGap + outer, height: tree.span + 2 * outer }
}
