import { Loader2 } from 'lucide-react'
import type { DocBlock } from '../types'
import './block-panel.css'

const roles: Record<DocBlock['kind'], string> = {
  title: '标题', paragraph: '段落', list_item: '列表项', caption: '图表标题', equation: '公式', table_row: '表格行',
}

function heading(block: DocBlock) {
  const fields = [roles[block.kind]]
  if (block.table?.continued) fields.push(`续自第 ${block.table.start_page} 页`)
  if (block.table?.repeated_header) fields.push('重复表头')
  if (block.line_count > 1) fields.push(`${block.line_count} 行`)
  return fields.join(' · ') + (block.inferred_role ? '（推测）' : '')
}

function Locator({ block }: { block: DocBlock }) {
  const ranges = block.text_ranges
  if (!block.version_id || !ranges?.length) return <small>未记录可核对的字符范围，仅显示页面位置。</small>
  return <small data-testid="pdf-block-location">解析版本 {block.version_id.slice(0, 8)} · 页内字符{' '}
    {ranges.slice(0, 4).map(([start, end]) => `${start + 1}–${end}`).join('、')}
    {ranges.length > 4 && ` 等 ${ranges.length} 段`}
  </small>
}

export function BlockPanel({ page, blocks, count, loading, error, selected, onSelect, onShowMore }: {
  page: number; blocks: DocBlock[]; count: number; loading: boolean; error: string
  selected: DocBlock | null; onSelect: (block: DocBlock) => void; onShowMore: () => void
}) {
  return <aside className="pdf-structure" aria-label="块结构列表" data-testid="pdf-blocks-panel">
    {error ? <div className="error-box" role="alert" data-testid="pdf-blocks-error">{error}</div>
      : loading ? <div><Loader2 size={13} className="spin" /> 正在读取块结构…</div>
        : !count ? <div data-testid="pdf-blocks-empty">
          本页没有可用的块结构。扫描页的 OCR 文字没有可靠的页内框，数字和单位请对照原件核实。
        </div> : <>
          <p>第 {page} 页 · {count} 块 · 阅读顺序</p>
          {blocks.some(block => block.includes_ocr) && <p role="status" data-testid="pdf-blocks-ocr">
            本页含 OCR 补充文字。仅原生文字可定位，扫描部分的数字和单位请核对原件。
          </p>}
          <ol>{blocks.map(block => {
            const active = selected?.id === block.id
            return <li key={block.id}>
              <button type="button" data-testid="pdf-block-item" data-block-id={block.id}
                aria-pressed={active} onClick={() => onSelect(block)}>
                <span>{block.ordinal + 1}. {heading(block)}</span>
                {active || block.text.length <= 70 ? block.text : `${Array.from(block.text.slice(0, 140)).slice(0, 70).join('')}…`}
                {active && <Locator block={block} />}
              </button>
            </li>
          })}</ol>
          {blocks.length < count && <button type="button" className="text-button" onClick={onShowMore}>显示更多块</button>}
        </>}
  </aside>
}
