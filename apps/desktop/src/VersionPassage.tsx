import type { SavedCitationResolution } from './types'

// R4-T13: the article reader resolves an artifact evidence row to its saved
// snapshot. That resolution has no `version_chunk` (the answer-time parse is
// not part of the report), so the caller may pass the snapshot directly. Both
// shapes stay a plain disclosure: nothing here re-fetches or re-parses text.
export type SavedPassage = {
  content: string
  source_title: string
  page?: number | null
  status?: string
  reason?: string
}

// R4-T16: a per-concept brief folds an explanation layer. The layer is not
// deleted — this disclosure says what was omitted and renders the same static
// fallback the deeper level would show, so a limitation cannot disappear with
// the depth.
export type DepthOmission = {
  kind?: string
  fallback: string
}

export function VersionPassage({ resolution, label = '查看回答时的解析段落', passage, omission }: {
  resolution?: SavedCitationResolution | null
  label?: string
  passage?: SavedPassage | null
  omission?: DepthOmission | null
}) {
  const version = resolution?.open_version && resolution.status !== 'unavailable' ? resolution.version_chunk : undefined
  if (version) return <details className="citation-context">
    <summary>{label}</summary>
    <p>{version.source_title} · {version.page == null ? '' : `第 ${version.page} 页 · `}第 {version.ordinal + 1} 段</p>
    <blockquote>{version.content}</blockquote>
  </details>
  if (passage?.content) return <details className="citation-context" data-passage-status={passage.status ?? 'snapshot_only'}>
    <summary>{label}</summary>
    <p>{passage.source_title}{passage.page == null ? '' : ` · 第 ${passage.page} 页`}</p>
    <blockquote>{passage.content}</blockquote>
    {passage.reason && <small>{passage.reason}</small>}
  </details>
  if (omission?.fallback) return <details className="citation-context" data-depth-omission={omission.kind ?? 'explanation'}>
    <summary>{label}</summary>
    <p>{omission.fallback}</p>
  </details>
  return null
}
