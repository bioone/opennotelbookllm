// A passage selected while reading. The quote and the locator are captured at
// selection time; the source id and the pinned parse version say what was read,
// so a later re-parse can be detected instead of silently re-pointing the note.
import type { EpubChapter, SourceDetail } from './types'

export type SelectionAction = 'save' | 'ask' | 'card'

export type ReadingSelection = {
  kind: 'epub' | 'pdf' | 'text'
  source_id: string
  version_id: string
  quote: string
  page?: number | null
  box?: { x: number; y: number; width: number; height: number } | null
  chapter?: EpubChapter | null
  source_start_char?: number | null
}

/** The server refuses anything longer, and a page-sized selection is not a passage. */
export const MAX_SELECTION_CHARS = 1200

/** The handoff into the existing source chat: the quote is the question context. */
export function selectionPrefill(selection: ReadingSelection) {
  return `请依据这段选段回答：“${selection.quote}”\n这段文字说明了什么？`
}

/**
 * The raw char range of `quote` in `record`, compared on non-whitespace
 * characters (the extracted text and the selected text do not agree on
 * separators). Two possible ranges are ambiguous and answer `null`.
 */
export function locateSelectionInText(record: string, quote: string): { start: number; end: number } | null {
  const needle = Array.from(quote).filter(character => !/\s/.test(character))
  if (!needle.length) return null
  const squashed: string[] = []
  const positions: number[] = []
  let index = 0
  for (const character of record) {
    if (!/\s/.test(character)) { squashed.push(character); positions.push(index) }
    index++
  }
  if (needle.length > squashed.length) return null
  let found = -1
  for (let at = 0; at + needle.length <= squashed.length; at++) {
    let same = true
    for (let offset = 0; offset < needle.length; offset++) {
      if (squashed[at + offset] !== needle[offset]) { same = false; break }
    }
    if (!same) continue
    if (found >= 0) return null
    found = at
  }
  if (found < 0) return null
  return { start: positions[found], end: positions[found + needle.length - 1] + 1 }
}

/**
 * The global char range a card generation may read: the selection's own scalar
 * position when the reader knows it, otherwise the quote located inside one of
 * the source's current chunks. `null` hides the card action rather than sending
 * an invented range.
 */
export function selectionCharRange(detail: SourceDetail, selection: ReadingSelection): { start: number; end: number } | null {
  const length = Array.from(selection.quote).length
  if (Number.isSafeInteger(selection.source_start_char) && (selection.source_start_char ?? -1) >= 0) {
    return { start: selection.source_start_char!, end: selection.source_start_char! + length }
  }
  if (selection.page == null) return null
  for (const chunk of detail.chunks) {
    if (chunk.page !== selection.page) continue
    const span = locateSelectionInText(chunk.content, selection.quote)
    if (span) return { start: chunk.start_char + span.start, end: chunk.start_char + span.end }
  }
  return null
}

/**
 * The small action set a selection offers. It is deliberately dumb: the reader
 * owns what can be done (a deck target, a chat scope) and this only presents it.
 */
export function SelectionActions({ selection, rect, busy, canCard, unreliable, disabled: blocked, onSave, onAsk, onCard, onDepth, onDismiss }: {
  selection: ReadingSelection
  rect: { left: number; top: number } | null
  busy?: string
  canCard: boolean
  unreliable?: boolean
  disabled?: boolean
  onSave: () => void
  onAsk: () => void
  onCard: () => void
  /** R4-T16: when the host knows which article concept the passage belongs to,
   *  it can offer the reversible "讲浅一点/讲深一点" action. The action only
   *  builds the choice; the host previews and applies it. */
  onDepth?: (direction: 'brief' | 'deep') => void
  onDismiss: () => void
}) {
  const characters = Array.from(selection.quote)
  const tooLong = characters.length > MAX_SELECTION_CHARS
  const disabled = tooLong || Boolean(busy) || Boolean(blocked)
  const left = rect ? Math.max(8, Math.min(rect.left, Math.max(8, window.innerWidth - 460))) : 16
  const top = rect ? Math.max(8, Math.min(rect.top, Math.max(8, window.innerHeight - 130))) : 16
  return <div className="reading-selection-actions" data-testid="reading-selection-actions" role="toolbar" aria-label="选段操作"
    style={{ left, top }}>
    <span className="selection-quote" title={selection.quote}>{characters.slice(0, 36).join('')}{characters.length > 36 ? '…' : ''}</span>
    {busy ? <span className="selection-status" role="status">{busy}</span> : <>
      <button type="button" className="button primary small" disabled={disabled} onClick={onSave}>保存为笔记</button>
      <button type="button" className="button secondary small" disabled={disabled} onClick={onAsk}>提问</button>
      {canCard && <button type="button" className="button secondary small" disabled={disabled} onClick={onCard}>生成卡片</button>}
      {onDepth && <button type="button" className="button secondary small" disabled={disabled} onClick={() => onDepth('brief')}>讲浅一点</button>}
      {onDepth && <button type="button" className="button secondary small" disabled={disabled} onClick={() => onDepth('deep')}>讲深一点</button>}
      <button type="button" className="icon-button small" aria-label="关闭选段操作" onClick={onDismiss}>×</button>
    </>}
    {unreliable && !busy && <span className="form-hint">无法精确匹配所选文字，请缩小选择范围。</span>}
    {tooLong && !busy && <span className="form-hint">选中内容过长，请缩小选择范围。</span>}
  </div>
}

/** The same string for every reader, so the paste-able question reads the same. */
export function selectionLocatorLabel(selection: ReadingSelection) {
  if (selection.chapter) return `第 ${selection.chapter.ordinal + 1} 章 · ${selection.chapter.title}`
  if (selection.page != null) return `第 ${selection.page} 页`
  if (selection.source_start_char != null) return `全文第 ${selection.source_start_char + 1} 字起`
  return '全文位置'
}
