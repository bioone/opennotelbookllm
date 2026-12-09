import type { SavedCitationResolution } from './types'

export function VersionPassage({ resolution, label = '查看回答时的解析段落' }: {
  resolution?: SavedCitationResolution | null
  label?: string
}) {
  const version = resolution?.open_version && resolution.status !== 'unavailable' ? resolution.version_chunk : undefined
  if (!version) return null
  return <details className="citation-context">
    <summary>{label}</summary>
    <p>{version.source_title} · {version.page == null ? '' : `第 ${version.page} 页 · `}第 {version.ordinal + 1} 段</p>
    <blockquote>{version.content}</blockquote>
  </details>
}
