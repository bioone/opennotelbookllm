import { useEffect, useMemo, useState } from 'react'
import { request } from './api'
import type { Workspace } from './types'
import { catalog, type StudioTarget } from './artifact-library/catalog'

// R3-T19 workspace home: reading and checking come before the template list.
// It only uses already-loaded workspace data plus one local core GET of the
// latest report revision (no provider call), and it never invents a review
// count: a read failure says so.

type ClaimCheck = { verificationStatus?: string }

export function WorkspaceHome({ workspace, onOpen }: {
  workspace: Workspace
  onOpen: (target: StudioTarget) => void
}) {
  const notebookId = workspace.notebook.id
  const artifacts = workspace.artifacts ?? []
  const reports = useMemo(() => artifacts
    .filter(item => item.kind === 'report' && item.current_revision_id)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id)), [artifacts])
  const lastReadId = useMemo(() => {
    try { return localStorage.getItem(`on-last-reading:${notebookId}`) } catch { return null }
    // Re-read after workspace refreshes so a newly opened artifact is honoured.
  }, [notebookId, workspace])
  const continueArtifact = reports.find(item => item.id === lastReadId) ?? reports[0]
  const recent = useMemo(() => catalog(workspace).slice(0, 3), [workspace])
  const [review, setReview] = useState<{ loading: boolean; count: number | null; error: boolean; total: number }>({
    loading: false, count: null, error: false, total: 0,
  })

  const artifactId = continueArtifact?.id ?? ''
  const revisionId = continueArtifact?.current_revision_id ?? ''
  useEffect(() => {
    if (!artifactId || !revisionId) {
      setReview({ loading: false, count: null, error: false, total: 0 })
      return
    }
    let current = true
    setReview(value => ({ ...value, loading: true, error: false }))
    request<{ article: { claims: ClaimCheck[] } }>('GET', `/api/artifacts/${artifactId}/revisions/${revisionId}/article`)
      .then(view => {
        if (!current) return
        const claims = view.article.claims ?? []
        setReview({
          loading: false, error: false, total: claims.length,
          count: claims.filter(claim => claim.verificationStatus === 'needs_review').length,
        })
      })
      .catch(() => { if (current) setReview({ loading: false, count: null, error: true, total: 0 }) })
    return () => { current = false }
  }, [artifactId, revisionId])

  const openContinue = () => {
    if (!continueArtifact) return
    onOpen({
      type: 'artifact', notebookId, artifactId: continueArtifact.id,
      revisionId: continueArtifact.current_revision_id ?? undefined,
    })
  }

  const cardStyle = { padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--reader-claim-bg)', marginBottom: 8 }
  return <section className="workspace-home" aria-label="阅读与核对" data-testid="workspace-home">
    <div style={cardStyle} data-testid="continue-reading">
      <div className="studio-section-title" style={{ margin: '0 0 6px' }}><span>继续上次阅读</span></div>
      {continueArtifact
        ? <>
          <p style={{ margin: '0 0 2px', fontSize: 13, lineHeight: 1.6, fontWeight: 600, color: 'var(--reader-claim-ink)', overflowWrap: 'anywhere' }}>{continueArtifact.title}</p>
          <p className="form-hint" style={{ margin: '0 0 8px' }}>第 {continueArtifact.revision_number} 版 · {continueArtifact.section_count} 节 · {continueArtifact.evidence_count} 条证据</p>
          <button type="button" className="button secondary small" aria-label="继续上次阅读" onClick={openContinue}>继续阅读</button>
        </>
        : <p className="form-hint" style={{ margin: 0 }}>还没有可继续阅读的报告；生成后从学习阅读进入。</p>}
    </div>
    <div style={cardStyle} data-testid="review-pending">
      <div className="studio-section-title" style={{ margin: '0 0 6px' }}><span>核对待确认结论</span></div>
      {continueArtifact
        ? <>
          <p className="form-hint" style={{ margin: '0 0 8px' }} role="status">
            {review.loading
              ? '正在读取最新报告的核实状态…'
              : review.error
                ? '核实状态读取失败；打开报告后仍可查看待核实结论。'
                : review.count && review.count > 0
                  ? `最新报告有 ${review.count} 条待核实结论（共 ${review.total} 条），引用前请先核对。`
                  : review.count === null
                    ? '打开报告后查看核实状态。'
                    : `最新报告的 ${review.total} 条结论当前均无待核实标记。`}
          </p>
          <button type="button" className="button secondary small" aria-label="核对最新报告的结论" onClick={openContinue}>打开核对</button>
        </>
        : <p className="form-hint" style={{ margin: 0 }}>生成报告后，这里会提示需要核对的结论。</p>}
    </div>
    <div style={cardStyle} data-testid="recent-results">
      <div className="studio-section-title" style={{ margin: '0 0 6px' }}><span>近期成果</span>{recent.length > 0 && <span>{recent.length} 项最新</span>}</div>
      {recent.length > 0
        ? <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
          {recent.map((entry, index) => <li key={entry.id}>
            <button type="button" className="text-button small-text"
              style={{ width: '100%', textAlign: 'left', justifyContent: 'flex-start', gap: 6, padding: '3px 0', minHeight: 24 }}
              aria-label={`打开近期成果 ${index + 1}`} aria-describedby={`workspace-recent-${index}`} onClick={() => onOpen(entry.target)}>
              <span>{entry.label}</span><span id={`workspace-recent-${index}`} style={{ overflowWrap: 'anywhere' }}>{entry.title}</span>
            </button>
          </li>)}
        </ul>
        : <p className="form-hint" style={{ margin: 0 }}>生成的报告、学习资料和媒体会出现在这里。</p>}
    </div>
  </section>
}
