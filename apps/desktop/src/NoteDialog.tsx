import { useState, type FormEvent } from 'react'
import { Download, History, Save, Trash2 } from 'lucide-react'
import { errorMessage, request } from './api'
import { Markdown } from './CitationMarkdown'
import { ErrorBox, Modal, Spinner } from './Modal'
import type { ReadingSelection } from './SelectionActions'
import type { Note } from './types'

export type NoteDraft = {
  note?: Note
  initial?: string
  title?: string
  kind?: Note['kind']
  originMessageId?: string
  /** A passage selected while reading: the note is created with its own evidence. */
  selection?: ReadingSelection
}

type Props = {
  notebookId: string
  draft: NoteDraft
  onClose: () => void
  onCommitted: (note: Note, action: 'save' | 'restore') => void
  onInvalidate: () => Promise<void>
  onDelete: (note: Note) => void
}

type Revision = {
  id: string; revision: number; title: string; content: string
  origin_kind: string; created_at: string; is_current: boolean
}
type RevisionView = {
  current_revision_id: string | null
  truncated: boolean
  revisions: Revision[]
}

const originLabel = (kind: string) => kind === 'answer' ? '来自回答'
  : kind === 'insight' ? '来自洞见' : kind === 'artifact' ? '来自作品' : '手动编辑'

export function NoteDialog({ notebookId, draft, onClose, onCommitted, onInvalidate, onDelete }: Props) {
  // Keep the saved base separate from the editable draft. A workspace refresh
  // or a history read must never advance the version this editor may overwrite.
  const [base, setBase] = useState(draft.note)
  const [title, setTitle] = useState(base?.title ?? draft.title ?? '')
  const [content, setContent] = useState(base?.content ?? draft.initial ?? '')
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())
  const [history, setHistory] = useState<RevisionView>()

  async function handleWriteFailure(cause: unknown) {
    // Keep this draft and base intact on conflict. A subsequent open should
    // start from the latest version, even if the user never reloads the app.
    if (base) await onInvalidate().catch(() => {})
    setError(errorMessage(cause))
  }

  async function openHistory() {
    if (!base) return
    setBusy(true)
    setError('')
    try {
      setHistory(await request<RevisionView>('GET', `/api/notes/${base.id}/revisions`))
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function restoreRevision(item: Revision) {
    if (!base?.current_revision_id) return
    setBusy(true)
    setError('')
    try {
      const view = await request<RevisionView>('POST', `/api/notes/${base.id}/restore`, {
        revision_id: item.id, base_revision_id: base.current_revision_id,
      })
      const current = view.revisions.find(row => row.id === view.current_revision_id) ?? item
      const restored = { ...base, title: current.title, content: current.content,
        updated_at: current.created_at, current_revision_id: view.current_revision_id }
      setHistory(view)
      setBase(restored)
      setTitle(restored.title)
      setContent(restored.content)
      onCommitted(restored, 'restore')
    } catch (cause) { await handleWriteFailure(cause) } finally { setBusy(false) }
  }

  async function exportMarkdown() {
    if (!base) return
    setBusy(true)
    setError('')
    try {
      const exported = await request<{ markdown: string; title: string }>('GET', `/api/notes/${base.id}/export-markdown`)
      const url = URL.createObjectURL(new Blob([exported.markdown], { type: 'text/markdown;charset=utf-8' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `${exported.title || '笔记'}.md`
      link.click()
      URL.revokeObjectURL(url)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !content.trim() || !title.trim()) return
    setBusy(true)
    setError('')
    const fields = { title: title.trim(), content }
    let saved: Note
    try {
      if (base) {
        saved = await request<Note>('PATCH', `/api/notes/${base.id}`, { ...fields, base_revision_id: base.current_revision_id })
      } else if (draft.selection) {
        // A reading selection is its own evidence: the endpoint verifies the
        // quote, the parse and the locator before the note exists.
        saved = await request<Note>('POST', '/api/notes', {
          ...fields, notebook_id: notebookId, kind: draft.kind ?? 'manual',
          request_id: requestId, selection: draft.selection,
        })
      } else if (draft.originMessageId) {
        const result = await request<{ note: Note; replayed: boolean }>('POST', `/api/notebooks/${notebookId}/messages/${draft.originMessageId}/save-as-note`,
          { ...fields, request_id: requestId })
        saved = result.note
      } else {
        saved = await request<Note>('POST', '/api/notes', { ...fields, notebook_id: notebookId, kind: draft.kind ?? 'manual' })
      }
    } catch (cause) {
      await handleWriteFailure(cause)
      setBusy(false)
      return
    }
    onCommitted(saved, 'save')
  }

  return <Modal title={base ? '编辑笔记' : '记录一个发现'} subtitle="把思考写下来，留给未来的自己。" onClose={onClose} wide locked={busy}>
    <form className="modal-body form note-editor" onSubmit={submit}>
      <label>标题<input required disabled={busy} value={title} placeholder="笔记标题" onChange={e => setTitle(e.target.value)} /></label>
      <div className="note-editor-toolbar">
        <span>正文<span className="optional">支持 Markdown</span></span>
        <div className="segmented">
          <button type="button" className={!preview ? 'active' : ''} onClick={() => setPreview(false)}>编辑</button>
          <button type="button" className={preview ? 'active' : ''} onClick={() => setPreview(true)}>预览</button>
        </div>
      </div>
      {preview
        ? <div className="note-preview">{content ? <Markdown>{content}</Markdown> : <p className="muted">写下内容后，在这里查看预览。</p>}</div>
        : <textarea className="note-textarea" aria-label="笔记正文" required disabled={busy} value={content}
            onChange={e => setContent(e.target.value)} placeholder="一个观点、一段证据，或一个还没有答案的问题…" rows={13} />}
      {history && <div className="note-history" aria-label="版本历史">
        <div className="studio-section-title notes-title">
          <span>版本历史<span>{history.revisions.length}{history.truncated ? '+' : ''}</span></span>
          <button type="button" className="text-button small-text" disabled={busy} onClick={() => setHistory(undefined)}>收起</button>
        </div>
        <ul>{history.revisions.map(item => <li key={item.id} className={item.is_current ? 'current' : ''}>
          <div className="note-history-head">
            <strong>第 {item.revision} 版</strong>
            <small>{new Date(item.created_at).toLocaleDateString('zh-CN')} · {originLabel(item.origin_kind)}</small>
          </div>
          <p>{item.content.replace(/[#*_`>\[\]]/g, '').slice(0, 80)}</p>
          {item.is_current ? <span className="muted small-text">当前版本</span>
            : <button type="button" className="text-button small-text" disabled={busy} onClick={() => void restoreRevision(item)}>恢复此版本</button>}
        </li>)}</ul>
        <p className="form-hint">恢复会立即保存为新版本，保留所有历史版本。取消编辑不会撤销恢复。</p>
      </div>}
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="modal-actions">
        {base && <>
          <button type="button" className="text-button" onClick={() => void openHistory()} disabled={busy}><History size={15} />历史版本</button>
          <button type="button" className="text-button" onClick={() => void exportMarkdown()} disabled={busy}><Download size={15} />导出 Markdown</button>
          <button type="button" className="text-button danger" onClick={() => onDelete(base)} disabled={busy}><Trash2 size={15} />删除笔记</button>
        </>}
        <span className="flex-spacer" />
        <button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" disabled={busy || !title.trim() || !content.trim()}>
          {busy ? <Spinner label="保存中" /> : <><Save size={15} />保存笔记</>}
        </button>
      </div>
    </form>
  </Modal>
}
