import { useEffect, useRef, useState } from 'react'
import { ExternalLink, Quote } from 'lucide-react'
import { errorMessage, request } from './api'
import { VersionPassage } from './VersionPassage'
import type { SavedCitationResolution, SourceCitation } from './types'

type Props = {
  citation: SourceCitation
  path: string
  onOpen: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  title: string
  versionLabel: string
  className?: string
}

export function StudioSourceCitation(props: Props) {
  // Changing the evidence also discards any in-flight open and resolved version.
  return <ResolvedCitation key={props.path + snapshotIdentity(props.citation)} {...props} />
}

function snapshotIdentity(citation: SourceCitation & { version_id?: string | null }) {
  const anchor = citation.excerpt_anchor
  return JSON.stringify([citation.label, citation.source_id, citation.chunk_id, citation.version_id,
    citation.page, citation.content_hash, anchor?.record_hash, anchor?.start_char])
}

async function resolve(path: string, citation: SourceCitation) {
  const result = await request<SavedCitationResolution & { citation: SourceCitation }>('GET', path)
  if (!result.citation || snapshotIdentity(result.citation) !== snapshotIdentity(citation) || result.citation.content !== citation.content) {
    throw new Error('此引用已变更，请重新打开以核对原文。')
  }
  return result
}

function ResolvedCitation({ citation, path, onOpen, title, versionLabel, className }: Props) {
  const [result, setResult] = useState<SavedCitationResolution | null>(null)
  const [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    let live = true
    resolve(path, citation).then(value => { if (live) setResult(value) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false; active.current = false }
  }, [path, citation])
  const matches = (value: SavedCitationResolution) => value.open_current && !!citation.source_id &&
    value.source_id === citation.source_id && !!citation.chunk_id && value.chunk_id === citation.chunk_id
  async function open() {
    setOpening(true); setError('')
    try {
      const current = await resolve(path, citation)
      if (!active.current) return
      setResult(current)
      if (matches(current)) onOpen(citation, current)
    } catch (cause) {
      if (active.current) { setResult(null); setError(errorMessage(cause)) }
    } finally { if (active.current) setOpening(false) }
  }
  return <section className={className} aria-label={title}>
    <h4><Quote size={14} />{title}</h4>
    <p>{citation.source_title}{citation.page != null && ` · 第 ${citation.page} 页`}</p>
    <blockquote>{citation.content}</blockquote>
    {error && <p role="alert">{error}</p>}
    {!error && !result && <p role="status">正在核对来源…</p>}
    {result && (matches(result)
      ? <button type="button" className="button secondary" disabled={opening} onClick={() => void open()}><ExternalLink size={13} />打开当前原文</button>
      : <p className="form-hint">{result.reason || '当前资料不可核对，已保留生成时的摘录。'}</p>)}
    <VersionPassage resolution={result} label={versionLabel} />
  </section>
}
