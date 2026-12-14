import { RichMarkdown } from './RichMarkdown'
import type { Citation, SavedCitation, SourceExcerptCitation } from './types'

export const citationTitle = (citation: Citation | SourceExcerptCitation) => citation.kind === 'note' ? citation.note_title : citation.kind === 'insight' ? citation.insight_title : citation.source_title
export const citationTag = (citation: SavedCitation) => citation.kind === 'note' ? '笔记' : citation.kind === 'insight' ? '洞见' : citation.page === null ? '' : `第 ${citation.page} 页`

export function Markdown<C extends Citation | SourceExcerptCitation = Citation>({ children, citations = [], onCitation }: { children: string; citations?: C[]; onCitation?: (c: C) => void }) {
  return <RichMarkdown citations={citations} onCitation={onCitation} citationTitle={citationTitle}>{children}</RichMarkdown>
}
