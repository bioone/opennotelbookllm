import { useEffect, useRef } from 'react'
import type { Chunk, EpubChapter, SavedCitationResolution, SourceCitation, SourceDetail, SourceExcerptCitation } from './types'
import './epub-reader.css'

export type ReaderChapter = EpubChapter & { from: number; to: number }
export type ChapterQuote = { ordinal: number; offset: number; text: string }
export type EpubLocation = { chapter: EpubChapter; versionId: string; start: number }

export function resolvedEpubLocation(resolution: SavedCitationResolution): EpubLocation | undefined {
  if (resolution.open_current && resolution.epub_chapter && resolution.current_version_id && resolution.source_start_char != null) {
    return { chapter: resolution.epub_chapter, versionId: resolution.current_version_id, start: resolution.source_start_char }
  }
}

// Core positions count Unicode scalars. DOM slices and marks use UTF-16 units.
function advance(text: string, offset: number, scalars: number) {
  if (!Number.isSafeInteger(scalars) || scalars < 0) return -1
  for (let count = 0; count < scalars; count++) {
    if (offset >= text.length) return -1
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1
  }
  return offset
}

export function indexEpub(detail: SourceDetail | null): ReaderChapter[] {
  if (!detail?.chapters?.length) return []
  const result: ReaderChapter[] = []
  let end = 0, offset = 0
  for (const chapter of detail.chapters) {
    if (chapter.ordinal !== result.length || chapter.start_char !== end || chapter.end_char <= end) return []
    const to = advance(detail.content, offset, chapter.end_char - end)
    if (to < 0) return []
    result.push({ ...chapter, from: offset, to })
    end = chapter.end_char
    offset = to
  }
  return offset === detail.content.length ? result : []
}

function exactChapter(chapter: EpubChapter, proof: EpubChapter) {
  return chapter.ordinal === proof.ordinal && chapter.title === proof.title &&
    chapter.start_char === proof.start_char && chapter.end_char === proof.end_char
}

function chapterQuote(detail: SourceDetail, chapters: ReaderChapter[], start: number, text: string, proof?: EpubChapter): ChapterQuote | null {
  const chapter = chapters.find(item => item.start_char <= start && start < item.end_char)
  if (!chapter || !text || (proof && !exactChapter(chapter, proof))) return null
  const offset = advance(detail.content, chapter.from, start - chapter.start_char)
  if (offset < 0 || offset + text.length > chapter.to || !detail.content.startsWith(text, offset)) return null
  return { ordinal: chapter.ordinal, offset, text }
}

export function chunkChapterQuote(detail: SourceDetail, chapters: ReaderChapter[], chunk: Chunk, citation?: SourceCitation, proof?: EpubLocation) {
  const start = chunk.start_char + (citation?.excerpt_anchor?.start_char ?? 0)
  if (citation && (!proof || proof.versionId !== detail.source.version_id || proof.start !== start ||
      (citation.version_id != null && citation.version_id !== proof.versionId) ||
      citation.chunk_id !== chunk.id || citation.source_id !== detail.source.id)) return null
  return chapterQuote(detail, chapters, start, citation?.content ?? chunk.content, proof?.chapter)
}

export function savedChapterQuote(detail: SourceDetail, chapters: ReaderChapter[], citation: SourceExcerptCitation, proof?: EpubLocation) {
  if (!proof || citation.source_id !== detail.source.id || !citation.version_id || citation.version_id !== detail.source.version_id ||
      proof.versionId !== citation.version_id || !citation.epub_chapter || !exactChapter(proof.chapter, citation.epub_chapter) ||
      citation.source_content_hash !== detail.source.content_hash || citation.source_start_char !== proof.start) return null
  return chapterQuote(detail, chapters, proof.start, citation.content, proof.chapter)
}

export function EpubReader({ content, chapters, current, quote, onSelect, onAsk, onReturn }: {
  content: string; chapters: ReaderChapter[]; current: ReaderChapter; quote?: ChapterQuote | null
  onSelect: (ordinal: number) => void; onAsk?: () => void; onReturn?: () => void
}) {
  const mark = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const activeQuote = quote?.ordinal === current.ordinal ? quote : null
  useEffect(() => {
    if (activeQuote) mark.current?.scrollIntoView({ block: 'nearest' })
    else heading.current?.scrollIntoView({ block: 'nearest' })
  }, [activeQuote, current.ordinal])
  return <div className="epub-reader">
    <nav aria-label="EPUB 目录" className="epub-toc">
      <h4>目录</h4>
      <ol>{chapters.map(chapter => <li key={chapter.ordinal}><button type="button"
        aria-current={chapter.ordinal === current.ordinal ? 'page' : undefined} onClick={() => onSelect(chapter.ordinal)}>
        <span aria-hidden="true">{chapter.ordinal + 1}</span>{chapter.title}
      </button></li>)}</ol>
    </nav>
    <section aria-label="章节正文" className="epub-page">
      <header><p>第 {current.ordinal + 1} 章 · 共 {chapters.length} 章</p><h3 ref={heading}>{current.title}</h3></header>
      <div className="epub-actions">
        {onAsk && <button type="button" className="button secondary" onClick={onAsk}>就本章提问</button>}
        {onReturn && <button type="button" className="text-button" onClick={onReturn}>返回资料对话</button>}
      </div>
      <div className="epub-prose">{activeQuote ? <>{content.slice(current.from, activeQuote.offset)}
        <mark ref={mark}>{activeQuote.text}</mark>{content.slice(activeQuote.offset + activeQuote.text.length, current.to)}</>
        : content.slice(current.from, current.to)}</div>
      <footer><button type="button" disabled={current.ordinal === 0} className="text-button"
        onClick={() => onSelect(current.ordinal - 1)}>上一章</button>
        <button type="button" disabled={current.ordinal + 1 >= chapters.length} className="text-button"
          onClick={() => onSelect(current.ordinal + 1)}>下一章</button></footer>
    </section>
  </div>
}
