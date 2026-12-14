import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Download, History, Loader2, RotateCcw, Upload } from 'lucide-react'
import { request, errorMessage } from './api'
import { useStudioTask } from './useStudioTask'
import { ArtifactSchedule, artifactNames as kindLabel, artifactRequest } from './ArtifactSchedule'
import { StudioSourcePicker, useStudioGenerationInputs } from './StudioGenerationInputs'
import type { ArtifactDetail, ArtifactKind, ArtifactSectionView, Provider, Source } from './types'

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

export function ArtifactEditor({ notebookId, providers, sources, presetSourceIds, initialArtifactId, initialRevisionId, onOpenedRevision, onOpenTaskCenter, onClose, onChanged }: {
  notebookId: string
  providers: Provider[]
  sources: Source[]
  presetSourceIds?: string[]
  initialArtifactId?: string
  initialRevisionId?: string
  onOpenedRevision?: (artifactId: string, revisionId: string) => void
  onOpenTaskCenter?: (jobId: string) => void
  onClose: () => void
  onChanged: () => void
}) {
  const task = useStudioTask(notebookId)
  const [detail, setDetail] = useState<ArtifactDetail | null>(null)
  const inputs = useStudioGenerationInputs(sources, providers, presetSourceIds?.length ? { source_ids: presetSourceIds } : undefined)
  const selectedIds = inputs.selected.map(source => source.id)
  const [kind, setKind] = useState<ArtifactKind>('report')
  const [providerId, setProviderId] = useState(providers.find(p => p.is_default)?.id ?? providers[0]?.id ?? '')
  const [editing, setEditing] = useState<string | null>(null)
  const [draftHeading, setDraftHeading] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [importText, setImportText] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [resolutions, setResolutions] = useState<Record<string, { status: string; reason?: string; content: string; open_version: boolean }>>({})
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
      setDetail(data); setEditing(null)
      opened.current?.(id, data.revision.id)
    } catch (cause) {
      if (ticket === latestRead.current) setError(errorMessage(cause))
    }
  }, [notebookId])

  async function resolveEvidence(evidenceId: string) {
    if (!detail) return
    setError('')
    try {
      const result = await request<{ status: string; reason?: string; content: string; open_version: boolean }>(
        'GET', `/api/artifacts/${detail.artifact.id}/revisions/${detail.revision.revision_number}/evidence/${evidenceId}/resolve`)
      setResolutions(current => ({ ...current, [evidenceId]: result }))
    } catch (cause) { setError(errorMessage(cause)) }
  }

  async function generate() {
    setBusy(true); setError(''); setNotice('')
    try {
      const created = await task.run<ArtifactDetail>(`/api/notebooks/${notebookId}/artifacts`, artifactRequest(kind, providerId, selectedIds))
      setDetail(created)
      setNotice(`已生成第 ${created.revision.revision_number} 版，共 ${created.sections.length} 节。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  function startEdit(section: ArtifactSectionView) {
    setEditing(section.id)
    setDraftHeading(section.heading)
    setDraftBody(section.body)
    setError(''); setNotice('')
  }

  async function saveEdit(sectionId: string) {
    if (!detail) return
    latestRead.current++
    setBusy(true); setError(''); setNotice('')
    try {
      const updated = await request<ArtifactDetail>(
        'PATCH', `/api/artifacts/${detail.artifact.id}/sections/${sectionId}`,
        { base_revision_id: detail.revision.id, heading: draftHeading, body: draftBody },
      )
      setDetail(updated)
      setEditing(null)
      setNotice(`已保存为第 ${updated.revision.revision_number} 版，其余章节与引用保持不变。`)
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

  const isCurrent = detail ? detail.revision.id === detail.artifact.current_revision_id : true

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

    {detail && <>
      <header className="artifact-header">
        <div>
          <strong>{detail.revision.title}</strong>
          <small>{kindLabel[detail.artifact.kind]} · 第 {detail.revision.revision_number} 版 · {originLabel[detail.revision.origin] ?? detail.revision.origin}{detail.revision.model_name ? ` · ${detail.revision.model_name}` : ''}{!isCurrent && ' · 历史版本（只读）'}</small>
        </div>
        <div className="artifact-actions">
          <button className="button secondary" disabled={busy} onClick={() => void exportMarkdown()}><Download size={13} />导出 Markdown</button>
          <button className="button secondary" disabled={busy} onClick={() => void exportHtml()}><Download size={13} />导出 HTML</button>
          {!isCurrent && <button className="button secondary" disabled={busy} onClick={() => void restore(detail.revision.id)}><RotateCcw size={13} />恢复此版本</button>}
          <button className="text-button" onClick={onClose}>关闭</button>
        </div>
      </header>
      <div className="artifact-layout">
        <div className="artifact-sections">
          {detail.sections.map(section => <article key={section.id} className={`artifact-section ${section.status}`}>
            {editing === section.id ? <>
              <input aria-label="章节标题" value={draftHeading} onChange={e => setDraftHeading(e.target.value)} />
              <textarea aria-label="章节正文" value={draftBody} onChange={e => setDraftBody(e.target.value)} rows={6} />
              <div className="artifact-actions">
                <button className="button primary" disabled={busy} onClick={() => void saveEdit(section.id)}>保存此节</button>
                <button className="button secondary" disabled={busy} onClick={() => setEditing(null)}>取消</button>
              </div>
            </> : <>
              <header>
                <h3>{section.heading}</h3>
                <small className={`artifact-status ${section.status}`}>{statusLabel[section.status] ?? section.status}{section.edited_by_user && ' · 已人工修改'}</small>
              </header>
              <p>{section.body}</p>
              {isCurrent && <button className="text-button small-text" onClick={() => startEdit(section)}>编辑此节</button>}
              {section.evidence.length > 0 && <ul className="artifact-evidence">
                {section.evidence.map(ev => <li key={ev.evidence_id}>
                  <strong>[{ev.label}]</strong> {ev.source_title}{ev.page ? `，第 ${ev.page} 页` : ''}
                  <blockquote>{ev.content.slice(0, 240)}</blockquote>
                  {ev.kind === 'legacy_reference' && <small>旧版引用，尚未与当前资料核验</small>}
                  {ev.kind === 'source' && <button type="button" className="text-button small-text" onClick={() => void resolveEvidence(ev.evidence_id)}>核对引用</button>}
                  {resolutions[ev.evidence_id] && <small data-testid={`resolve-${ev.evidence_id}`}>
                    {resolutionLabel[resolutions[ev.evidence_id].status] ?? resolutions[ev.evidence_id].status}
                    {resolutions[ev.evidence_id].reason ? `：${resolutions[ev.evidence_id].reason}` : ''}
                    {resolutions[ev.evidence_id].open_version ? '；报告当时的解析仍可读' : ''}
                  </small>}
                </li>)}
              </ul>}
            </>}
          </article>)}
        </div>
        <aside className="artifact-history">
          <h4><History size={13} />版本历史</h4>
          <ul>
            {detail.revisions.map(rev => <li key={rev.id}>
              <button disabled={busy} className={rev.id === detail.revision.id ? 'active' : ''}
                aria-current={rev.id === detail.revision.id ? 'true' : undefined} onClick={() => { setError(''); void openArtifact(detail.artifact.id, rev.id) }}>
                第 {rev.revision_number} 版<small>{originLabel[rev.origin] ?? rev.origin}</small>
              </button>
            </li>)}
          </ul>
        </aside>
      </div>
    </>}
  </div>
}
