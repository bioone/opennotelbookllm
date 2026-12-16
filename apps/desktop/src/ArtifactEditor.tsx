import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Download, History, Loader2, RotateCcw, ShieldCheck, Trash2, Upload } from 'lucide-react'
import { request, errorMessage } from './api'
import { useStudioTask } from './useStudioTask'
import { ArtifactSchedule, artifactNames as kindLabel, artifactRequest } from './ArtifactSchedule'
import { StudioSourcePicker, useStudioGenerationInputs, useReportPlanInputs, ReportPlanInputs } from './StudioGenerationInputs'
import { ReportPlanPreview, type ReportPlan } from './reports/Plan'
import { Reader } from './articles/Reader'
import { RuleReview } from './writing/RuleReview'
import type { ArtifactDetail, ArtifactEvidence, ArtifactDependencyProjection, ArtifactKind, ArtifactSectionView, Provider, Source, SourceCitation } from './types'

const originLabel: Record<string, string> = {
  generated: '模型生成', manual_edit: '人工修订', restored: '恢复自旧版本', imported_markdown: 'Markdown 导入',
}
const statusLabel: Record<string, string> = {
  supported: '有证据支持', needs_review: '待核实', manual_edited: '人工修订',
}
const resolutionLabel: Record<string, string> = {
  current_text_match: '当前原文与报告快照一致',
  snapshot_only: '只看报告保存的快照',
  unavailable: '无法核对当前原文',
}
const dependencyLabel: Record<string, string> = {
  current: '依据 · 当前',
  stale: '依据 · 已变化',
  snapshot_only: '依据 · 仅快照',
}

// R4-T18. The report purpose maps to the default genre the core consults when
// it applies the author's confirmed style rules.
const genreForPurpose = (purpose?: string) => purpose === 'brief' ? 'brief' : purpose === 'decision' ? 'decision' : 'review'

// R4-T17. Per-segment authorship is computed by the core from the stored
// revisions and the edit signals; the editor only shows it and sends back the
// author's own classification of the change. A manual edit never upgrades the
// whole piece, so the badge reports the mix, not a binary.
type AuthorshipSegment = { origin: string; revision: number; block_id: string; start: number; end: number }
type AuthorshipSummary = {
  chars: Record<string, number>
  user_written_ratio: number
  fully_user_written: boolean
  downgraded_chars: number
  verification: string
}
type AuthorshipView = {
  revision_id: string
  revision_number: number
  segments: AuthorshipSegment[]
  summary: AuthorshipSummary
  intent?: string | null
}
type SectionAuthorship = { segments: AuthorshipSegment[]; summary: AuthorshipSummary }
const authorshipOriginLabel: Record<string, string> = {
  user_original: '本人原文', ai_draft: '模型原稿', user_edit: '人工修改',
  fact_correction: '事实更正', temporary: '一次性要求', unknown: '来源不明',
}
const intentLabel: Record<string, string> = {
  user_edit: '人工修改（默认）',
  fact_correction: '事实更正（锁定，永不学成风格）',
  temporary: '一次性要求（只作用本次）',
  preference: '编辑偏好候选',
  structural: '结构调整候选',
  user_original: '这段新写的内容是我的原文（声明后才可能进样本）',
}

function dominantOrigin(summary: AuthorshipSummary | undefined) {
  const chars = summary?.chars ?? {}
  let best = 'unknown'
  let bestChars = -1
  for (const [origin, count] of Object.entries(chars)) {
    if (count > bestChars) { best = origin; bestChars = count }
  }
  return { origin: best, chars: Math.max(bestChars, 0) }
}

function authorshipLine(summary: AuthorshipSummary | undefined) {
  if (!summary) return ''
  const chars = summary.chars ?? {}
  const parts = Object.entries(chars)
    .filter(([, count]) => count > 0)
    .map(([origin, count]) => `${authorshipOriginLabel[origin] ?? origin} ${count} 字`)
  const percent = Math.round((summary.user_written_ratio ?? 0) * 100)
  return `${parts.join(' · ')}（自写比例 ${percent}%）${summary.downgraded_chars > 0 ? `；${summary.downgraded_chars} 字与模型文本重合，已按人工修改处理` : ''}`
}

// R4-T03. Per-claim checks and the limitations the report left out are computed
// by the core when the detail is read. The editor only displays them: nothing
// is stored here and the original sentence is always shown verbatim.
type ArtifactClaimCheck = {
  block: string
  span: { start: number; end: number }
  text: string
  anchors: number[]
  citation_resolved: boolean
  span_present: boolean
  fact_supported: boolean
  state: string
  reason: string
  original_excerpts?: string[]
}
type ArtifactMissingLimit = { label: number; source_title: string; phrase: string; text: string }

export function ArtifactEditor({ notebookId, providers, sources, presetSourceIds, initialArtifactId, initialRevisionId, onOpenedRevision, onOpenEvidenceSource, onOpenTaskCenter, onClose, onChanged, onDeleted }: {
  notebookId: string
  providers: Provider[]
  sources: Source[]
  presetSourceIds?: string[]
  initialArtifactId?: string
  initialRevisionId?: string
  onOpenedRevision?: (artifactId: string, revisionId: string) => void
  onOpenEvidenceSource?: (sourceId: string, chunkId: string | undefined, citation: SourceCitation, artifactId: string, revisionId: string) => void
  onOpenTaskCenter?: (jobId: string) => void
  onClose: () => void
  onChanged: () => void
  onDeleted?: (artifactId: string) => void
}) {
  const task = useStudioTask(notebookId)
  const [detail, setDetail] = useState<ArtifactDetail | null>(null)
  const inputs = useStudioGenerationInputs(sources, providers, presetSourceIds?.length ? { source_ids: presetSourceIds } : undefined)
  const selectedIds = inputs.selected.map(source => source.id)
  // R4-T12/R4-T13. The report plan inputs and the confirmed digest travel with
  // the report request; other artifact kinds keep their previous request shape.
  const planInputs = useReportPlanInputs()
  const [planPreview, setPlanPreview] = useState<ReportPlan | null>(null)
  const [planSignature, setPlanSignature] = useState('')
  const [planBusy, setPlanBusy] = useState(false)
  const [readerOpen, setReaderOpen] = useState(false)
  const readerTrigger = useRef<HTMLButtonElement | null>(null)
  const [ruleReviewOpen, setRuleReviewOpen] = useState(false)
  const ruleReviewTrigger = useRef<HTMLButtonElement | null>(null)
  // F14: version history is a disclosure that starts collapsed so long-form
  // text keeps the editor width; the list only appears when the author asks.
  const [historyOpen, setHistoryOpen] = useState(false)
  const editBodyRef = useRef<HTMLTextAreaElement | null>(null)
  const [kind, setKind] = useState<ArtifactKind>('report')
  const currentPlanSignature = JSON.stringify([kind, [...selectedIds].sort(), planInputs.purpose, planInputs.depth, planInputs.reader.trim(), planInputs.question.trim()])
  const [providerId, setProviderId] = useState(providers.find(p => p.is_default)?.id ?? providers[0]?.id ?? '')
  const [editing, setEditing] = useState<string | null>(null)
  const [focusBodyRequest, setFocusBodyRequest] = useState(0)
  // R3-T19: focus the section body from a committed render instead of a
  // double requestAnimationFrame. rAF callbacks are throttled or delayed under
  // load, which made "editing this section from the style panel focuses the
  // body" depend on frame timing; a state-driven effect runs right after the
  // textarea has been mounted.
  useEffect(() => {
    if (!focusBodyRequest || !editing) return
    setFocusBodyRequest(0)
    editBodyRef.current?.focus()
  }, [focusBodyRequest, editing])
  const [draftHeading, setDraftHeading] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftIntent, setDraftIntent] = useState('user_edit')
  const [importText, setImportText] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [resolutions, setResolutions] = useState<Record<string, { status: string; reason?: string; content: string; open_version: boolean; open_current?: boolean; source_id?: string; chunk_id?: string }>>({})
  const [projection, setProjection] = useState<ArtifactDependencyProjection | null>(null)
  const [continueFor, setContinueFor] = useState<string | null>(null)
  const [continueKind, setContinueKind] = useState<ArtifactKind>('report')
  const [continueTitle, setContinueTitle] = useState('')
  const [regenerating, setRegenerating] = useState<string | null>(null)
  const [readAttempt, setReadAttempt] = useState(0)
  const latestRead = useRef(0)
  const opened = useRef(onOpenedRevision)
  useEffect(() => { opened.current = onOpenedRevision }, [onOpenedRevision])
  useEffect(() => () => { latestRead.current++ }, [])

  const openArtifact = useCallback(async (id: string, revisionId?: string) => {
    const ticket = ++latestRead.current
    const path = revisionId
      ? `/api/artifacts/${id}/revisions/${revisionId}`
      : `/api/artifacts/${id}`
    try {
      const data = await request<ArtifactDetail & { revision: { artifact_id?: string } }>('GET', path)
      if (ticket !== latestRead.current) return
      if (data.artifact.id !== id || data.artifact.notebook_id !== notebookId || !data.revision.id ||
          (data.revision.artifact_id != null && data.revision.artifact_id !== id) ||
          data.revision.id !== (revisionId ?? data.artifact.current_revision_id)) throw new Error('作品或修订与所选记录不符，请重新读取。')
      setDetail(data); setEditing(null); setConfirmDelete(false); setReaderOpen(false); setRuleReviewOpen(false)
      opened.current?.(id, data.revision.id)
    } catch (cause) {
      if (ticket === latestRead.current) setError(errorMessage(cause))
    }
  }, [notebookId])

  async function resolveEvidence(evidenceId: string) {
    if (!detail) return
    setError('')
    try {
      const result = await request<{ status: string; reason?: string; content: string; open_version: boolean; open_current?: boolean; source_id?: string; chunk_id?: string }>(
        'GET', `/api/artifacts/${detail.artifact.id}/revisions/${detail.revision.revision_number}/evidence/${evidenceId}/resolve`)
      setResolutions(current => ({ ...current, [evidenceId]: result }))
    } catch (cause) { setError(errorMessage(cause)) }
  }

  async function openEvidenceSource(evidence: ArtifactEvidence) {
    if (!detail) return
    setError(''); setNotice('')
    try {
      const result = await request<{ status: string; reason?: string; content: string; open_version: boolean; open_current: boolean; source_id?: string; chunk_id?: string }>(
        'GET', `/api/artifacts/${detail.artifact.id}/revisions/${detail.revision.revision_number}/evidence/${evidence.evidence_id}/resolve`)
      setResolutions(current => ({ ...current, [evidence.evidence_id]: result }))
      // One resolve decides both directions: the words still match the current
      // parse, so the existing source reader opens at the chunk; otherwise the
      // saved snapshot stays on screen with the server's reason.
      if (result.open_current && result.source_id && onOpenEvidenceSource) {
        onOpenEvidenceSource(result.source_id, result.chunk_id ?? evidence.chunk_id ?? undefined, {
          label: evidence.label, content: evidence.content, content_hash: evidence.content_hash, kind: 'source',
          chunk_id: evidence.chunk_id, source_id: evidence.source_id, source_title: evidence.source_title,
          page: evidence.page, version_id: evidence.source_version_id,
        }, detail.artifact.id, detail.revision.id)
      } else {
        setNotice(`当前原文不可逐字核对：${result.reason ?? '只能查看保存的快照'}。上面显示的是生成时的快照。`)
      }
    } catch (cause) { setError(errorMessage(cause)) }
  }

  async function continueFromEvidence(evidence: ArtifactEvidence) {
    if (!detail) return
    setBusy(true); setError(''); setNotice('')
    try {
      const created = await request<ArtifactDetail>('POST', `/api/notebooks/${notebookId}/artifacts/continue`, {
        artifact_id: detail.artifact.id, revision_id: detail.revision.id, evidence_id: evidence.evidence_id,
        kind: continueKind, title: continueTitle.trim() || undefined,
      })
      setDetail(created)
      setContinueFor(null); setContinueTitle('')
      setNotice(`已从这条证据开始新的${kindLabel[continueKind]}（第 ${created.revision.revision_number} 版）。`)
      onChanged()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function regenerateSection(section: ArtifactSectionView) {
    if (!detail) return
    latestRead.current++
    setRegenerating(section.id); setError(''); setNotice('')
    try {
      const updated = await request<ArtifactDetail>('POST', `/api/artifacts/${detail.artifact.id}/sections/${section.id}/regenerate`, {
        base_revision_id: detail.revision.id, provider_id: providerId || undefined,
      })
      setDetail(updated)
      setNotice(`已只重做“${section.heading}”，其余 ${updated.sections.length - 1} 节保持原内容与引用不变（第 ${updated.revision.revision_number} 版）。`)
      onChanged()
    } catch (cause) {
      const message = errorMessage(cause)
      if (/已被更新|已变化|冲突/.test(message)) {
        setError(`${message}（已自动刷新为最新版本，请重新操作）`)
        await openArtifact(detail.artifact.id).catch(() => {})
      } else setError(message)
    } finally { setRegenerating(null) }
  }

  async function previewPlan() {
    if (!selectedIds.length) { setError('请先选择至少一份来源，再预览报告计划。'); return }
    setPlanBusy(true); setError(''); setNotice('')
    try {
      const plan = await request<ReportPlan>('POST', `/api/notebooks/${notebookId}/report-plans`, {
        kind: 'report',
        question: planInputs.question.trim() || undefined,
        source_ids: selectedIds,
        purpose: planInputs.purpose,
        depth: planInputs.depth,
        reader: planInputs.reader.trim() || undefined,
      })
      setPlanPreview(plan)
      setPlanSignature(currentPlanSignature)
      setNotice('报告计划已按当前用途与深度算好（未调用模型）；确认后生成会带上这份大纲。')
    } catch (e) { setError(errorMessage(e)) } finally { setPlanBusy(false) }
  }

  async function generate() {
    setBusy(true); setError(''); setNotice('')
    try {
      const body = kind === 'report'
        ? {
            ...artifactRequest(kind, providerId, selectedIds),
            purpose: planInputs.purpose,
            depth: planInputs.depth,
            reader: planInputs.reader.trim() || undefined,
            question: planInputs.question.trim() || undefined,
            plan_digest: planPreview && planSignature === currentPlanSignature ? planPreview.digest : undefined,
          }
        : artifactRequest(kind, providerId, selectedIds)
      const created = await task.run<ArtifactDetail>(`/api/notebooks/${notebookId}/artifacts`, body)
      setDetail(created)
      setNotice(`已生成第 ${created.revision.revision_number} 版，共 ${created.sections.length} 节。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  function startEdit(section: ArtifactSectionView) {
    setEditing(section.id)
    setDraftHeading(section.heading)
    setDraftBody(section.body)
    setDraftIntent('user_edit')
    setError(''); setNotice('')
  }

  async function saveEdit(sectionId: string) {
    if (!detail) return
    latestRead.current++
    setBusy(true); setError(''); setNotice('')
    try {
      const updated = await request<ArtifactDetail>(
        'PATCH', `/api/artifacts/${detail.artifact.id}/sections/${sectionId}`,
        { base_revision_id: detail.revision.id, heading: draftHeading, body: draftBody, intent: draftIntent },
      )
      setDetail(updated)
      setEditing(null)
      setNotice(`已保存为第 ${updated.revision.revision_number} 版，其余章节与引用保持不变。保存前的文本仍按原归因保留。`)
      onChanged()
    } catch (e) {
      const message = errorMessage(e)
      // 409：作品在编辑期间被别人或另一次生成更新，必须刷新后重做。
      if (/已被更新|已变化|冲突/.test(message)) {
        setError(`${message}（已自动刷新为最新版本，请重新编辑）`)
        await openArtifact(detail.artifact.id).catch(() => {})
        setEditing(null)
      } else {
        setError(message)
      }
    } finally { setBusy(false) }
  }

  async function restore(revisionId: string) {
    if (!detail) return
    latestRead.current++
    setBusy(true); setError(''); setNotice('')
    try {
      // The CAS base is the artifact's current head, not the revision being
      // viewed: a restore from history must not submit the historical id as if
      // it were the head (the core refuses that with 409, the button never works).
      const updated = await request<ArtifactDetail>('POST', `/api/artifacts/${detail.artifact.id}/restore`, {
        revision_id: revisionId, base_revision_id: detail.artifact.current_revision_id ?? detail.revision.id,
      })
      setDetail(updated)
      setNotice(`已恢复并保存为第 ${updated.revision.revision_number} 版。`)
      onChanged()
    } catch (e) {
      const message = errorMessage(e)
      if (/已被更新|已变化|冲突/.test(message)) {
        // Another writer moved the head. Refresh the head so a second click can
        // use it, but keep showing the user the historical revision they chose;
        // never report the refused restore as a success.
        await openArtifact(detail.artifact.id, detail.revision.id).catch(() => {})
        setError(`${message}（已刷新当前版本，请再次点按恢复）`)
      } else {
        setError(message)
      }
    } finally { setBusy(false) }
  }

  async function exportHtml() {
    if (!detail) return
    setBusy(true); setError('')
    try {
      // Pin the download to the revision on screen; reading history and
      // exporting must not silently hand out the head.
      const exported = await request<{ html: string; title: string }>('GET', `/api/artifacts/${detail.artifact.id}/revisions/${detail.revision.id}/export-html`)
      const blob = new Blob([exported.html], { type: 'text/html;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${exported.title || '作品'}.html`
      link.click()
      URL.revokeObjectURL(url)
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  async function exportMarkdown() {
    if (!detail) return
    setBusy(true); setError('')
    try {
      const exported = await request<{ markdown: string; title: string }>('GET', `/api/artifacts/${detail.artifact.id}/revisions/${detail.revision.id}/export-markdown`)
      const blob = new Blob([exported.markdown], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${exported.title || '作品'}.md`
      link.click()
      URL.revokeObjectURL(url)
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  async function deleteArtifact() {
    if (!detail) return
    setBusy(true); setError(''); setNotice('')
    try {
      await request<{ ok: boolean }>('DELETE', `/api/artifacts/${detail.artifact.id}`)
      const deletedId = detail.artifact.id
      // The library reads the workspace, so refresh before the modal closes.
      onDeleted?.(deletedId)
      onChanged()
      onClose()
    } catch (e) {
      setConfirmDelete(false)
      setError(errorMessage(e))
    } finally { setBusy(false) }
  }

  async function importMarkdown() {
    setBusy(true); setError(''); setNotice('')
    try {
      const created = await request<ArtifactDetail>('POST', `/api/notebooks/${notebookId}/artifacts/import-markdown`, {
        kind, markdown: importText,
      })
      setDetail(created)
      setShowImport(false)
      setImportText('')
      setNotice('已导入为结构化作品，无法核验的旧引用标为待核实。')
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  function editSectionFromStylePanel(sectionId: string) {
    if (!detail) return
    const section = detail.sections.find(item => item.id === sectionId)
    if (!section || detail.revision.id !== detail.artifact.current_revision_id) return
    startEdit(section)
    setDraftIntent('preference')
    setRuleReviewOpen(false)
    setError('')
    setNotice('请检查这一节的修改，把修改意图设为「编辑偏好候选」后保存；事实更正和一次性要求不会被学成风格。')
    setFocusBodyRequest(value => value + 1)
  }

  function closeRuleReview() {
    setRuleReviewOpen(false)
    requestAnimationFrame(() => ruleReviewTrigger.current?.focus())
  }

  const isCurrent = detail ? detail.revision.id === detail.artifact.current_revision_id : true
  const missingLimits = detail
    ? ((detail as ArtifactDetail & { missing_limits?: ArtifactMissingLimit[] }).missing_limits ?? [])
    : []

  // The projection re-reads on every shown revision, so history shows what was
  // true for that revision instead of the head's state.
  useEffect(() => {
    if (!detail) { setProjection(null); return }
    const revisionId = detail.revision.id
    let current = true
    request<ArtifactDependencyProjection>('GET', `/api/artifacts/${detail.artifact.id}/revisions/${revisionId}/dependencies`)
      .then(data => { if (current && data.revision_id === revisionId) setProjection(data) })
      .catch(() => { if (current) setProjection(null) })
    return () => { current = false }
  }, [detail])

  useEffect(() => {
    setDetail(null); setEditing(null); setError(''); setNotice('')
    if (!initialArtifactId) { setBusy(false); return }
    let cancelled = false
    setBusy(true)
    void openArtifact(initialArtifactId, initialRevisionId)
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true; latestRead.current++ }
  }, [initialArtifactId, initialRevisionId, openArtifact, readAttempt])

  return <div className="artifact-editor">
    {task.controls}
    {!detail && !initialArtifactId && <div className="artifact-create">
      <label>作品类型<select aria-label="作品类型" value={kind} onChange={e => setKind(e.target.value as ArtifactKind)} disabled={busy}>
        <option value="report">研究报告</option>
        <option value="study_guide">学习指南</option>
        <option value="faq">常见问题</option>
      </select></label>
      <label>生成模型<select aria-label="生成模型" value={providerId} onChange={e => setProviderId(e.target.value)} disabled={busy}>
        {providers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.chat_model}</option>)}
      </select></label>
      <StudioSourcePicker inputs={inputs} disabled={busy} />
      <p className="form-hint">{selectedIds.length ? `已选 ${selectedIds.length} 份来源，生成与预约都会用这份范围。` : '请选择至少一份来源；这里不会默认使用整本资料。'}</p>
      {kind === 'report' && <ReportPlanInputs selections={planInputs} disabled={busy} noteCount={planPreview?.notes.length ?? 0}
        busy={planBusy} onPreview={() => void previewPlan()} />}
      {kind === 'report' && planPreview && <ReportPlanPreview plan={planPreview} busy={busy || planBusy}
        onConfirm={() => void generate()} onCancel={() => { setPlanPreview(null); setPlanSignature('') }} />}
      <div className="artifact-actions">
        <button className="button primary" disabled={busy || !providerId || !selectedIds.length} onClick={() => void generate()}>{busy ? <Loader2 size={14} className="spin" /> : null}生成{kindLabel[kind]}</button>
        <button className="button secondary" disabled={busy} onClick={() => setShowImport(v => !v)}><Upload size={13} />导入 Markdown</button>
      </div>
      <ArtifactSchedule key={notebookId} notebookId={notebookId} kind={kind} providerId={providerId} sourceIds={selectedIds} inputs={inputs} disabled={busy}
        onPending={setBusy} onChanged={onChanged} onOpenTaskCenter={onOpenTaskCenter} />
      {showImport && <div className="artifact-import">
        <textarea aria-label="导入的 Markdown" value={importText} onChange={e => setImportText(e.target.value)} rows={8} placeholder={'# 标题\n\n## 第一节\n\n正文 [1]。\n\n---\n来源：\n- [1] 资料标题，第 1 页'} />
        <button className="button secondary" disabled={busy || !importText.trim()} onClick={() => void importMarkdown()}>导入为作品</button>
      </div>}
    </div>}

    {error && <p className="task-center-error" role="alert"><AlertTriangle size={13} />{error}</p>}
    {initialArtifactId && !detail && busy && <p role="status">正在读取所选作品版本…</p>}
    {initialArtifactId && !detail && error && <button type="button" className="text-button" disabled={busy}
      onClick={() => setReadAttempt(value => value + 1)}>重新读取此版本</button>}
    {notice && <p className="artifact-notice" role="status"><CheckCircle2 size={13} />{notice}</p>}
    {detail && projection && projection.revision_id === detail.revision.id && projection.status !== 'current' && <p className="artifact-dependency-banner" role="status">
      <AlertTriangle size={13} />有 {projection.units.filter(unit => unit.affected).length} 节依据已变化{isCurrent ? '，可按当前证据逐节重做。' : '（这是该历史版本的当时状态）。'}
    </p>}

    {detail && missingLimits.length > 0 && <p className="artifact-dependency-banner" role="status" data-testid="missing-limits">
      <AlertTriangle size={13} />来源里有 {missingLimits.length} 条限定没有写进报告：{missingLimits.map(item => item.text).join('；')}
    </p>}

    {detail && <>
      <header className="artifact-header">
        <div>
          <strong>{detail.revision.title}</strong>
          <small>{kindLabel[detail.artifact.kind]} · 第 {detail.revision.revision_number} 版 · {originLabel[detail.revision.origin] ?? detail.revision.origin}{detail.revision.model_name ? ` · ${detail.revision.model_name}` : ''}{!isCurrent && ' · 历史版本（只读）'}</small>
          {(detail as ArtifactDetail & { authorship?: AuthorshipView }).authorship && <small data-testid="artifact-authorship" data-fully-user-written={String((detail as ArtifactDetail & { authorship?: AuthorshipView }).authorship?.summary.fully_user_written ?? false)}>
            归因：{authorshipLine((detail as ArtifactDetail & { authorship?: AuthorshipView }).authorship?.summary)}
          </small>}
        </div>
        <div className="artifact-actions">
          {detail.artifact.kind === 'report' && <button type="button" className="button secondary" disabled={busy}
            ref={readerTrigger}
            onClick={() => { setError(''); setNotice(''); setReaderOpen(true) }}>学习阅读</button>}
          <button type="button" className="button secondary" disabled={busy} ref={ruleReviewTrigger}
            aria-expanded={ruleReviewOpen} aria-controls="rule-review-panel"
            onClick={() => { setError(''); setNotice(''); setRuleReviewOpen(value => !value) }}><ShieldCheck size={13} />风格规则与盲评</button>
          <button className="button secondary" disabled={busy} onClick={() => void exportMarkdown()}><Download size={13} />导出 Markdown</button>
          <button className="button secondary" disabled={busy} onClick={() => void exportHtml()}><Download size={13} />导出 HTML</button>
          {!isCurrent && <button className="button secondary" disabled={busy} onClick={() => void restore(detail.revision.id)}><RotateCcw size={13} />恢复此版本</button>}
          <button className="text-button" disabled={busy} onClick={() => { setError(''); setNotice(''); setConfirmDelete(true) }} aria-label="删除作品"><Trash2 size={13} />删除作品</button>
          <button className="text-button" onClick={onClose}>关闭</button>
        </div>
      </header>
      {ruleReviewOpen && <RuleReview notebookId={notebookId} artifactId={detail.artifact.id} revisionId={detail.revision.id}
        revisionNumber={detail.revision.revision_number}
        sections={detail.sections.map(section => ({ id: section.id, heading: section.heading }))}
        genre={genreForPurpose((detail as ArtifactDetail & { plan?: { purpose?: string } }).plan?.purpose)}
        providerId={providerId || undefined}
        providerLabel={(() => {
          const active = providers.find(item => item.id === providerId) ?? providers.find(item => item.is_default) ?? providers[0]
          return active ? `${active.name} · ${active.chat_model}` : undefined
        })()}
        onEditSection={editSectionFromStylePanel}
        onClose={closeRuleReview} />}
      {confirmDelete && <div role="alertdialog" aria-label="删除作品确认" className="artifact-delete-confirm">
        <p>删除“{detail.revision.title}”及其全部 {detail.revisions.length} 个版本？此操作无法撤销。</p>
        <div className="artifact-actions">
          <button className="button destructive" disabled={busy} onClick={() => void deleteArtifact()} aria-label="确认删除作品">确认删除</button>
          <button className="button secondary" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
        </div>
      </div>}
      <div className="artifact-layout" hidden={readerOpen}>
        <div className="artifact-sections">
          {detail.sections.map(section => {
            const unit = projection?.units.find(item => item.section_id === section.id)
            const claimChecks = (section as ArtifactSectionView & { claim_checks?: ArtifactClaimCheck[] }).claim_checks ?? []
            const flaggedClaims = claimChecks.filter(check => check.state !== 'supported')
            return <article key={section.id} className={`artifact-section ${section.status} ${unit ? `unit-${unit.status}` : ''}`} data-unit-status={unit?.status}>
            {editing === section.id ? <>
              <input aria-label="章节标题" value={draftHeading} onChange={e => setDraftHeading(e.target.value)} />
              <textarea ref={editBodyRef} aria-label="章节正文" value={draftBody} onChange={e => setDraftBody(e.target.value)} rows={6} />
              <label>这次修改算什么
                <select aria-label="修改意图" value={draftIntent} disabled={busy} onChange={e => setDraftIntent(e.target.value)}>
                  {Object.entries(intentLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <p className="form-hint">只改一个字的修改只算这一个字；事实更正和一次性要求不会被学成写作风格，声明为本人原文的段落还要经过与模型文本的核对。</p>
              <div className="artifact-actions">
                <button className="button primary" disabled={busy} onClick={() => void saveEdit(section.id)}>保存此节</button>
                <button className="button secondary" disabled={busy} onClick={() => setEditing(null)}>取消</button>
              </div>
            </> : <>
              <header>
                <h3>{section.heading}</h3>
                <div>
                  <small className={`artifact-status ${section.status}`}>{statusLabel[section.status] ?? section.status}{section.edited_by_user && ' · 已人工修改'}</small>
                  {unit && <small className={`artifact-unit-state unit-${unit.status}`}>{dependencyLabel[unit.status] ?? unit.status}</small>}
                  {(section as ArtifactSectionView & { authorship?: SectionAuthorship }).authorship && <small className="artifact-authorship" data-authorship-section={section.id} data-dominant={dominantOrigin((section as ArtifactSectionView & { authorship?: SectionAuthorship }).authorship?.summary).origin}>
                    {authorshipOriginLabel[dominantOrigin((section as ArtifactSectionView & { authorship?: SectionAuthorship }).authorship?.summary).origin] ?? '来源不明'}
                    {' · '}{authorshipLine((section as ArtifactSectionView & { authorship?: SectionAuthorship }).authorship?.summary)}
                  </small>}
                </div>
              </header>
              <p>{section.body}</p>
              {flaggedClaims.length > 0 && <details className="artifact-claim-checks" data-testid={`claim-checks-${section.id}`}>
                <summary><AlertTriangle size={13} />{flaggedClaims.length} 处主张待核对（原文保留）</summary>
                <ul>
                  {flaggedClaims.map((check, index) => <li key={`${check.span.start}-${index}`}>
                    <p data-testid={`claim-text-${section.id}-${index}`}>{check.text}</p>
                    <small>{check.reason}</small>
                    {(check.original_excerpts ?? []).map((excerpt, position) => <small key={position}
                      data-testid={`claim-original-${section.id}-${index}-${position}`} className="claim-original">
                      原文：{excerpt}
                    </small>)}
                    <small>{check.citation_resolved ? '编号可解析' : '编号无法解析'} · {check.span_present ? '引句可见' : '引句不在原文'} · {check.fact_supported ? '事实受支持' : '事实待核对'}</small>
                  </li>)}
                </ul>
              </details>}
              <div className="artifact-actions">
                {isCurrent && <button className="text-button small-text" onClick={() => startEdit(section)}>编辑此节</button>}
                {isCurrent && section.evidence.some(item => item.kind === 'source') && <button className="text-button small-text" disabled={busy || regenerating !== null}
                  onClick={() => void regenerateSection(section)}>{regenerating === section.id ? '正在重做…' : '按证据重做此节'}</button>}
              </div>
              {section.evidence.length > 0 && <ul className="artifact-evidence">
                {section.evidence.map(ev => <li key={ev.evidence_id}>
                  <strong>[{ev.label}]</strong> {ev.source_title}{ev.page ? `，第 ${ev.page} 页` : ''}
                  <blockquote>{ev.content.slice(0, 240)}</blockquote>
                  {ev.kind === 'legacy_reference' && <small>旧版引用，尚未与当前资料核验</small>}
                  <div className="artifact-actions">
                    {ev.kind === 'source' && <button type="button" className="text-button small-text" onClick={() => void resolveEvidence(ev.evidence_id)}>核对引用</button>}
                    {ev.kind === 'source' && <button type="button" className="text-button small-text" aria-label={`打开原文：${ev.source_title}`}
                      onClick={() => void openEvidenceSource(ev)}>打开原文</button>}
                    <button type="button" className="text-button small-text" aria-label={`用这条证据继续制作：${ev.source_title}`}
                      aria-expanded={continueFor === ev.evidence_id}
                      onClick={() => { setContinueFor(continueFor === ev.evidence_id ? null : ev.evidence_id); setContinueTitle(''); setError(''); setNotice('') }}>用这条证据继续制作</button>
                  </div>
                  {resolutions[ev.evidence_id] && <small data-testid={`resolve-${ev.evidence_id}`}>
                    {resolutionLabel[resolutions[ev.evidence_id].status] ?? resolutions[ev.evidence_id].status}
                    {resolutions[ev.evidence_id].reason ? `：${resolutions[ev.evidence_id].reason}` : ''}
                    {resolutions[ev.evidence_id].open_version ? '；报告当时的解析仍可读' : ''}
                  </small>}
                  {continueFor === ev.evidence_id && <form role="group" aria-label="用这条证据继续制作" className="artifact-continue-form"
                    onSubmit={event => { event.preventDefault(); void continueFromEvidence(ev) }}>
                    <label>新作品类型<select aria-label="新作品类型" value={continueKind} disabled={busy}
                      onChange={event => setContinueKind(event.target.value as ArtifactKind)}>
                      <option value="report">研究报告</option>
                      <option value="study_guide">学习指南</option>
                      <option value="faq">常见问题</option>
                    </select></label>
                    <label>新作品标题<input aria-label="新作品标题" value={continueTitle} maxLength={200} placeholder="选填"
                      disabled={busy} onChange={event => setContinueTitle(event.target.value)} /></label>
                    <div className="artifact-actions">
                      <button type="submit" className="button primary" disabled={busy}>开始制作</button>
                      <button type="button" className="button secondary" disabled={busy} onClick={() => setContinueFor(null)}>取消</button>
                    </div>
                  </form>}
                </li>)}
              </ul>}
            </>}
          </article>})}
        </div>
        <aside className={`artifact-history${historyOpen ? ' open' : ''}`}>
          <button type="button" className="artifact-history-toggle" aria-expanded={historyOpen} aria-controls="artifact-version-history"
            onClick={() => setHistoryOpen(value => !value)}>
            <History size={13} aria-hidden="true" />
            <span className="artifact-history-label">版本历史（{detail.revisions.length}）</span>
          </button>
          <ul id="artifact-version-history" hidden={!historyOpen}>
            {detail.revisions.map(rev => <li key={rev.id}>
              <button disabled={busy} className={rev.id === detail.revision.id ? 'active' : ''}
                aria-current={rev.id === detail.revision.id ? 'true' : undefined} onClick={() => { setError(''); void openArtifact(detail.artifact.id, rev.id) }}>
                第 {rev.revision_number} 版<small>{originLabel[rev.origin] ?? rev.origin}</small>
              </button>
            </li>)}
          </ul>
        </aside>
      </div>
      {readerOpen && <div data-testid="article-reader" className="artifact-reader-view">
        {/* R3-T18 UI: the reader is an independent view, not a section appended
            below the editor list. It owns the dialog while open and the
            trigger button gets focus back on close. */}
        <Reader artifactId={detail.artifact.id} revisionId={detail.revision.id}
          onClose={() => { setReaderOpen(false); requestAnimationFrame(() => readerTrigger.current?.focus()) }} />
      </div>}
    </>}
  </div>
}
