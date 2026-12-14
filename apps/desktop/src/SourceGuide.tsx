import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'
import { GuideCoverage, type GuideReceipt } from './ContextCoverage'
import { ErrorBox } from './Modal'
import { sourceKind } from './SourceLibrary'

type GuideView = {
  scope: { kind: string; chars: number; chunks: number; pages: number | null; cells: number }
  guide: {
    overview: string
    questions: { question: string; evidence_excerpt: string }[]
    question_sources?: { page: number | null; ordinal: number }[] | null
    source_version_id?: string | null
    coverage?: GuideReceipt | null
    stale: boolean
  } | null
}

export function SourceGuide({ sourceId, onAsk }: { sourceId: string; onAsk?: (text: string) => void }) {
  const [view, setView] = useState<GuideView | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const ticket = useRef(0)
  const load = useCallback(async (method: 'GET' | 'POST') => {
    const id = ++ticket.current
    setBusy(true)
    setError('')
    try {
      const result = await request<GuideView>(method, `/api/sources/${sourceId}/guide`, method === 'GET' ? undefined : {})
      if (id === ticket.current) setView(result)
    } catch (cause) {
      if (id === ticket.current) setError(errorMessage(cause))
    } finally {
      if (id === ticket.current) setBusy(false)
    }
  }, [sourceId])
  useEffect(() => {
    setView(null)
    void load('GET')
    return () => { ticket.current++ }
  }, [load])

  const scope = view?.scope
  const guide = view?.guide
  return <div className="reader-content source-guide" data-testid="source-guide">
    {error && <ErrorBox>{error}</ErrorBox>}
    {!view && (busy
      ? <p className="muted" role="status">正在读取来源指南…</p>
      : <button className="button secondary" onClick={() => void load('GET')}>重新读取指南</button>)}
    {scope && <p className="form-hint" data-testid="guide-scope">
      当前资料总量 · {(sourceKind as Record<string, string>)[scope.kind] ?? scope.kind} · {scope.chars} 字符 · {scope.chunks} 个片段
      {scope.pages ? ` · 至第 ${scope.pages} 页` : ''}{scope.cells ? ` · ${scope.cells} 个单元格` : ''}
    </p>}
    {guide && <>
      {guide.stale && <p className="form-hint" data-testid="guide-stale">资料已更新。以下指南和选材范围对应旧版，追问时将检索当前资料。</p>}
      <p className="form-hint" data-testid="guide-version">生成时的来源版本 · {guide.source_version_id || '未知'}</p>
      <GuideCoverage coverage={guide.coverage} />
      <section className="guide-overview" aria-label="概览"><h3>概览</h3><p>{guide.overview}</p></section>
      <section className="guide-questions" aria-label="建议追问">
        <h3>{guide.questions.length} 个有据问题</h3>
        <ol>{guide.questions.map((item, index) => {
          const source = guide.question_sources?.[index]
          return <li key={index} data-testid="guide-question">
            <p>{item.question}</p>
            <blockquote>{item.evidence_excerpt}</blockquote>
            {source && <span className="guide-location">
              {source.page != null && `第 ${source.page} 页 · `}第 {source.ordinal + 1} 个片段
            </span>}
            {onAsk && <button className="text-button small-text" onClick={() => onAsk(item.question)}>去资料对话追问</button>}
          </li>
        })}</ol>
      </section>
      <div className="artifact-actions">
        <button className="button secondary" disabled={busy} onClick={() => void load('POST')}>{busy ? '生成中…' : '重新生成'}</button>
      </div>
    </>}
    {view && !guide && <div className="pane-empty">
      <h3>还没有来源指南</h3>
      <p>生成概览和 3 个有据问题。长资料可能只选取部分片段。</p>
      <button className="button primary" disabled={busy} onClick={() => void load('POST')}>{busy ? '生成中…' : '生成来源指南'}</button>
    </div>}
  </div>
}
