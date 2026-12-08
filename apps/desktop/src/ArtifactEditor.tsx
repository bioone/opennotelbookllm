import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Download, History, Loader2, RotateCcw, Upload } from 'lucide-react'
import { request, errorMessage } from './api'
import type { ArtifactDetail, ArtifactKind, ArtifactSectionView, Provider } from './types'

const kindLabel: Record<ArtifactKind, string> = { report: '研究报告', study_guide: '学习指南', faq: '常见问题' }
const originLabel: Record<string, string> = {
  generated: '模型生成', manual_edit: '人工修订', restored: '恢复自旧版本', imported_markdown: 'Markdown 导入',
}
const statusLabel: Record<string, string> = {
  supported: '有证据支持', needs_review: '待核实', manual_edited: '人工修订',
}

export function ArtifactEditor({ notebookId, providers, initialArtifactId, onClose, onChanged }: {
  notebookId: string
  providers: Provider[]
  initialArtifactId?: string
  onClose: () => void
  onChanged: () => void
}) {
  const [detail, setDetail] = useState<ArtifactDetail | null>(null)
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

  async function openArtifact(id: string, revisionId?: string) {
    const path = revisionId
      ? `/api/artifacts/${id}/revisions/${revisionId}`
      : `/api/artifacts/${id}`
    const data = await request<ArtifactDetail>('GET', path)
    setDetail(data)
    return data
  }

  async function generate() {
    setBusy(true); setError(''); setNotice('')
    try {
      const created = await request<ArtifactDetail>('POST', `/api/notebooks/${notebookId}/artifacts`, {
        kind, provider_id: providerId || undefined,
      })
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
    setBusy(true); setError(''); setNotice('')
    try {
      const updated = await request<ArtifactDetail>('POST', `/api/artifacts/${detail.artifact.id}/restore`, {
        revision_id: revisionId, base_revision_id: detail.revision.id,
      })
      setDetail(updated)
      setNotice(`已恢复并保存为第 ${updated.revision.revision_number} 版。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  async function exportMarkdown() {
    if (!detail) return
    setBusy(true); setError('')
    try {
      const exported = await request<{ markdown: string; title: string }>('GET', `/api/artifacts/${detail.artifact.id}/export-markdown`)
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
    if (!initialArtifactId) return
    let cancelled = false
    setBusy(true)
    void openArtifact(initialArtifactId)
      .catch(e => { if (!cancelled) setError(errorMessage(e)) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [initialArtifactId])

  return <div className="artifact-editor">
    {!detail && !initialArtifactId && <div className="artifact-create">
      <label>作品类型<select aria-label="作品类型" value={kind} onChange={e => setKind(e.target.value as ArtifactKind)} disabled={busy}>
        <option value="report">研究报告</option>
        <option value="study_guide">学习指南</option>
        <option value="faq">常见问题</option>
      </select></label>
      <label>生成模型<select aria-label="生成模型" value={providerId} onChange={e => setProviderId(e.target.value)} disabled={busy}>
        {providers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.chat_model}</option>)}
      </select></label>
      <div className="artifact-actions">
        <button className="button primary" disabled={busy || !providerId} onClick={() => void generate()}>{busy ? <Loader2 size={14} className="spin" /> : null}生成{kindLabel[kind]}</button>
        <button className="button secondary" disabled={busy} onClick={() => setShowImport(v => !v)}><Upload size={13} />导入 Markdown</button>
      </div>
      {showImport && <div className="artifact-import">
        <textarea aria-label="导入的 Markdown" value={importText} onChange={e => setImportText(e.target.value)} rows={8} placeholder={'# 标题\n\n## 第一节\n\n正文 [1]。\n\n---\n来源：\n- [1] 资料标题，第 1 页'} />
        <button className="button secondary" disabled={busy || !importText.trim()} onClick={() => void importMarkdown()}>导入为作品</button>
      </div>}
    </div>}

    {error && <p className="task-center-error" role="alert"><AlertTriangle size={13} />{error}</p>}
    {notice && <p className="artifact-notice" role="status"><CheckCircle2 size={13} />{notice}</p>}

    {detail && <>
      <header className="artifact-header">
        <div>
          <strong>{detail.revision.title}</strong>
          <small>{kindLabel[detail.artifact.kind]} · 第 {detail.revision.revision_number} 版 · {originLabel[detail.revision.origin] ?? detail.revision.origin}{detail.revision.model_name ? ` · ${detail.revision.model_name}` : ''}{!isCurrent && ' · 历史版本（只读）'}</small>
        </div>
        <div className="artifact-actions">
          <button className="button secondary" disabled={busy} onClick={() => void exportMarkdown()}><Download size={13} />导出 Markdown</button>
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
                </li>)}
              </ul>}
            </>}
          </article>)}
        </div>
        <aside className="artifact-history">
          <h4><History size={13} />版本历史</h4>
          <ul>
            {detail.revisions.map(rev => <li key={rev.id}>
              <button className={rev.id === detail.revision.id ? 'active' : ''} onClick={() => void openArtifact(detail.artifact.id, rev.id)}>
                第 {rev.revision_number} 版<small>{originLabel[rev.origin] ?? rev.origin}</small>
              </button>
            </li>)}
          </ul>
        </aside>
      </div>
    </>}
  </div>
}
