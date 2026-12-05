import { useEffect, useState, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import type { SourceInsight } from './types'

export function LibraryInsights({ sourceId, insightId, renderMarkdown }: {
  sourceId: string; insightId?: string; renderMarkdown: (content: string) => ReactNode;
}) {
  const [result, setResult] = useState<{ key: string; entries?: SourceInsight[]; error?: string }>()
  const path = `/api/sources/${sourceId}/insights`
  const key = insightId ? `${path}/${insightId}` : path
  useEffect(() => {
    let live = true
    const entries = insightId ? request<SourceInsight>('GET', key).then(entry => [entry]) : request<SourceInsight[]>('GET', key)
    entries.then(items => { if (live) setResult({ key, entries: items }) })
      .catch(cause => { if (live) setResult({ key, error: errorMessage(cause) }) })
    return () => { live = false }
  }, [insightId, key])
  const current = result?.key === key ? result : undefined
  if (current?.error) return <div className="error-box" role="alert">{current.error}</div>
  if (!current?.entries) return <p role="status">正在读取洞见…</p>
  return <div className="reader-content">{current.entries.length ? current.entries.map(item => <details key={item.id} className="reader-chunk" open={insightId ? true : undefined}>
    <summary><strong>{item.title}</strong></summary>{renderMarkdown(item.content)}
  </details>) : <p className="form-hint">这份资料还没有洞见。</p>}</div>
}
