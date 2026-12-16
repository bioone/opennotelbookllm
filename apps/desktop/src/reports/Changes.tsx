import { useCallback, useEffect, useState } from 'react'
import { errorMessage, request } from '../api'

// R4-T19. The revision-impact card: which sentence has to change and why.
//
// Everything it renders comes from the dependency projection of one saved
// revision (`GET /api/artifacts/{id}/revisions/{id}/dependencies`), which now
// carries `impact` (sections, sentence claims, reader anchors, unresolved rows
// and hand-edited sections) and `merge` (the pending/decided review of a
// candidate regeneration). Regeneration itself reuses the existing section
// route with `candidate: true`: the candidate is stored and readable, the
// current revision does not move, and only an explicit decision applies it.

type ImpactClaim = {
  id: string; anchor: string; text: string; labels: number[]; evidence_ids: string[]; reason: string
}
type ImpactAnchor = {
  claim_id: string; evidence_id: string; label?: number; href: string
}
type ImpactBlock = {
  section_id: string; heading: string; state: string; reason: string; content_hash: string
  manual_edit: boolean; claims: ImpactClaim[]; anchors: ImpactAnchor[]
}
type ImpactUnresolved = {
  section_id: string; heading?: string; evidence_id: string; label?: number
  source_title?: string; state: string; reason: string
}
type ImpactManual = { section_id: string; heading: string; reason: string }
type ImpactSet = {
  from: { revision_id: string; revision_number: number }
  to: { kind: string }
  changed_blocks: ImpactBlock[]
  unresolved: ImpactUnresolved[]
  manual: ImpactManual[]
  counts: { changed_blocks: number; changed_claims: number; unresolved: number; manual: number }
}
type DiffSection = { section_id: string; heading: string; state: string; changed: boolean; manual_edit: boolean; unified: string }
type MergeView = {
  state: 'pending' | 'decided' | string
  base_revision_id: string
  candidate_id: string
  candidate?: { id: string; section_id: string; heading: string; body: string; edited_by_user: boolean }
  base_is_current?: boolean
  current_revision_id?: string | null
  section_id: string
  manual_edit: boolean
  decision: string | null
  applied?: boolean
  applied_revision_id?: string | null
  invalidated?: boolean
  diff?: { sections: DiffSection[]; stats: { changed: number; manual_conflicts: number } }
}
type DependenciesView = { revision_id: string; revision_number: number; impact: ImpactSet; merge: MergeView | null }

const stateLabels: Record<string, string> = {
  stale: '来源已换版', snapshot_only: '只能看快照', current: '一致',
}

function DiffText({ unified }: { unified: string }) {
  if (!unified) return null
  return <pre aria-label="统一差异" style={{ margin: '6px 0', padding: '8px', overflowX: 'auto', fontSize: 12, lineHeight: 1.5, background: 'var(--library-selected, #f4f4f4)', borderRadius: 6 }}>
    {unified.split('\n').map((line, index) => <div key={index} style={{
      color: line.startsWith('+') && !line.startsWith('+++') ? '#1a7f37'
        : line.startsWith('-') && !line.startsWith('---') ? '#b42318' : undefined,
      whiteSpace: 'pre-wrap', wordBreak: 'break-word',
    }}>{line}</div>)}
  </pre>
}

export function ArtifactChanges({ artifactId, revisionId, onClose, onChanged }: {
  artifactId: string
  revisionId?: string
  onClose: () => void
  onChanged?: () => Promise<void> | void
}) {
  const [view, setView] = useState<DependenciesView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    let revision = revisionId
    if (!revision) {
      const detail = await request<{ revision: { id: string } }>('GET', `/api/artifacts/${artifactId}`)
      revision = detail.revision.id
    }
    setView(await request<DependenciesView>('GET', `/api/artifacts/${artifactId}/revisions/${revision}/dependencies`))
  }, [artifactId, revisionId])

  useEffect(() => {
    let disposed = false
    setError('')
    load().catch(cause => { if (!disposed) setError(errorMessage(cause)) })
    return () => { disposed = true }
  }, [load])

  async function run(action: () => Promise<unknown>) {
    if (busy) return
    setBusy(true); setError('')
    try { await action(); await load(); await onChanged?.() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  const impact = view?.impact
  const pending = view?.merge
  const candidateSection = pending?.diff?.sections.find(section => section.section_id === pending.section_id)
  const canRewrite = (block: ImpactBlock) => block.state === 'stale'

  return <div role="region" aria-label="修订影响" data-testid="artifact-changes" data-artifact-id={artifactId}
    style={{ border: '1px solid var(--library-border, #ddd)', borderRadius: 8, padding: 12, margin: '8px 0', background: 'var(--library-panel, transparent)' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <strong>修订影响</strong>
      {impact && <small className="form-hint">第 {impact.from.revision_number} 版 · 需改写 {impact.counts.changed_blocks} 段 / {impact.counts.changed_claims} 句 · 待核对 {impact.counts.unresolved} 条</small>}
      <button type="button" className="text-button" onClick={onClose} style={{ marginLeft: 'auto' }}>关闭</button>
    </div>
    {error && <p className="error-box" role="alert">{error}</p>}
    {!view && !error && <p>正在核对该版本的来源…</p>}

    {impact && impact.changed_blocks.length === 0 && impact.unresolved.length === 0 && !pending &&
      <p data-testid="impact-clear">当前保存的正文与所引资料一致，没有需要改写的句子。</p>}

    {impact && (impact.changed_blocks.length > 0 || impact.unresolved.length > 0) &&
      <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0' }}>
        {impact.changed_blocks.map(block => <li key={block.section_id} data-testid="impact-block" data-section-id={block.section_id} style={{ marginBottom: 10 }}>
          <p style={{ margin: '2px 0' }}>
            <strong>{block.heading || block.section_id}</strong>
            <span className="artifact-library-warning" data-testid="impact-state"> · {stateLabels[block.state] ?? block.state}</span>
            {block.manual_edit && <span className="artifact-library-warning"> · 含手改，需本人确认</span>}
          </p>
          <small className="form-hint">{block.reason}</small>
          {block.claims.length > 0 && <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
            {block.claims.map(claim => <li key={claim.id} data-testid="impact-claim" data-claim-id={claim.id}>
              <span>{claim.text}</span>
              {claim.labels.length > 0 && <small className="form-hint"> [{[...claim.labels].join(', ')}]</small>}
              <a href={claim.anchor} className="form-hint" title="在阅读页定位该句"> 定位该句</a>
              <br /><small className="form-hint">{claim.reason}</small>
              {block.anchors.filter(anchor => anchor.claim_id === claim.id).map(anchor =>
                <a key={anchor.evidence_id} href={anchor.href} className="form-hint" title="跳转到证据原文"> #{anchor.evidence_id.slice(0, 12)}</a>)}
            </li>)}
          </ul>}
          {canRewrite(block) && !pending &&
            <button type="button" className="text-button" disabled={busy} data-testid="impact-regenerate"
              onClick={() => void run(() => request('POST', `/api/artifacts/${artifactId}/sections/${block.section_id}/regenerate`, {
                base_revision_id: view.revision_id, candidate: true,
              }))}>按当前来源生成候选修订（先审再采用）</button>}
        </li>)}
      </ul>}

    {impact && impact.manual.length > 0 &&
      <p className="form-hint" data-testid="impact-manual">手改章节：{impact.manual.map(item => item.heading || item.section_id).join('、')}；候选修订不会自动覆盖，需要逐段确认。</p>}

    {impact && impact.unresolved.length > 0 &&
      <details data-testid="impact-unresolved">
        <summary>待核对：{impact.unresolved.length} 条无法自动重绑的证据</summary>
        <ul>{impact.unresolved.map(item => <li key={item.evidence_id + item.section_id}>
          {item.source_title ?? item.evidence_id}{item.label ? ` [${item.label}]` : ''} · {item.reason}
        </li>)}</ul>
      </details>}

    {pending && <section aria-label="候选修订" data-testid="merge-review" data-state={pending.state}
      style={{ borderTop: '1px solid var(--library-border, #ddd)', marginTop: 8, paddingTop: 8 }}>
      <p><strong>{pending.state === 'pending' ? '候选修订待审' : pending.decision === 'accept' ? '已采用候选' : '已保留手改'}</strong>
        {pending.manual_edit && <span className="artifact-library-warning"> · 该段有手改，默认不会被覆盖</span>}
        {pending.invalidated && <span className="artifact-library-warning"> · 作品已有新修订，本次候选已失效</span>}
        {pending.state === 'decided' && pending.decision === 'accept' && pending.applied_revision_id !== pending.current_revision_id &&
          <span className="artifact-library-warning"> · 本次采用已被后续修订取代或已撤销</span>}</p>
      {candidateSection && <DiffText unified={candidateSection.unified} />}
      {pending.state === 'pending' && !pending.invalidated && <>
        <button type="button" className="text-button" disabled={busy} data-testid="merge-accept"
          onClick={() => void run(() => request('POST', `/api/artifacts/${artifactId}/sections/${pending.section_id}/regenerate`, {
            base_revision_id: pending.base_revision_id, candidate_id: pending.candidate_id, decision: 'accept',
          }))}>采用这一段候选</button>
        <button type="button" className="text-button" disabled={busy} data-testid="merge-keep"
          onClick={() => void run(() => request('POST', `/api/artifacts/${artifactId}/sections/${pending.section_id}/regenerate`, {
            base_revision_id: pending.base_revision_id, candidate_id: pending.candidate_id, decision: 'keep',
          }))}>保留手改</button>
      </>}
      {pending.state === 'decided' && pending.decision === 'accept' && pending.applied_revision_id === pending.current_revision_id && <>
        <button type="button" className="text-button" disabled={busy} data-testid="merge-undo"
          onClick={() => void run(async () => {
            await request('POST', `/api/artifacts/${artifactId}/restore`, { revision_id: pending.base_revision_id })
          })}>撤销本次采用</button>
      </>}
    </section>}
  </div>
}
