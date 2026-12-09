import { useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'
import type { Note, SourceChatCitation, SourceDetail, SourceExcerptCitation, SourceInsight } from './types'

export function SaveSourceTurn({ path, onSaved }: { path: string; onSaved: (note: Note) => void }) {
  const [requestId] = useState(() => crypto.randomUUID())
  const [state, setState] = useState<'ready' | 'saving' | 'saved'>('ready')
  const [error, setError] = useState('')
  const pending = useRef(false)
  async function save() {
    if (pending.current || state === 'saved') return
    pending.current = true; setState('saving'); setError('')
    try {
      const note = await request<Note>('POST', path, { request_id: requestId })
      setState('saved'); onSaved(note)
    } catch (cause) { setError(errorMessage(cause)); setState('ready') }
    finally { pending.current = false }
  }
  return <div className="source-saved-answer">{state === 'saved' ? <span role="status">已保存为笔记</span> :
    <button type="button" className="text-button" disabled={state === 'saving'} onClick={() => void save()}>
      {state === 'saving' ? '正在保存…' : '保存为笔记'}</button>}
    {error && <small role="alert">{error}</small>}
  </div>
}

// The core counts Unicode scalars; DOM text ranges use UTF-16 offsets.
function prefix(text: string, count: number) {
  if (!Number.isSafeInteger(count) || count < 0) return null
  let n = 0, units = 0
  for (const char of text) {
    if (n === count) break
    units += char.length; n++
  }
  return n === count ? text.slice(0, units) : null
}
async function textHash(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
async function matchOffset(body: string, citation: SourceChatCitation) {
  if (!citation.content) return null
  const anchor = citation.excerpt_anchor
  if (!anchor) return body.startsWith(citation.content) ? 0 : null
  const sent = anchor.record_chars == null ? body : prefix(body, anchor.record_chars)
  if (sent == null) return null
  const before = prefix(sent, anchor.start_char)
  if (before == null || !sent.startsWith(citation.content, before.length)) return null
  return await textHash(sent) === anchor.record_hash ? before.length : null
}

async function chapterOffset(detail: SourceDetail, citation: SourceExcerptCitation) {
  const snapshot = citation.epub_chapter, anchor = citation.excerpt_anchor
  if (!snapshot || !anchor || !citation.version_id || !citation.source_content_hash ||
      detail.source.version_id !== citation.version_id || detail.source.content_hash !== citation.source_content_hash) return null
  const current = detail.chapters?.find(item => item.ordinal === snapshot.ordinal)
  if (!current || current.title !== snapshot.title || current.start_char !== snapshot.start_char || current.end_char !== snapshot.end_char) return null
  const length = current.end_char - current.start_char
  if (anchor.record_chars == null || !Number.isSafeInteger(anchor.record_chars) || anchor.record_chars <= 0 || anchor.record_chars > length ||
      !Number.isSafeInteger(citation.source_start_char) || citation.source_start_char !== current.start_char + anchor.start_char) return null
  const before = prefix(detail.content, current.start_char)
  if (before == null) return null
  const body = prefix(detail.content.slice(before.length), length)
  if (body == null || await textHash(citation.content) !== citation.content_hash) return null
  const offset = await matchOffset(body, citation)
  return offset == null ? null : before.length + offset
}

async function currentTarget(notebookId: string, sourceId: string, citation: SourceChatCitation) {
  if (!citation.source_id || citation.source_id !== sourceId) return null
  const detail = await request<SourceDetail>('GET', `/api/sources/${sourceId}`)
  if (detail.source.id !== sourceId || !detail.source.notebook_ids.includes(notebookId)) return null
  if (citation.kind === 'source_excerpt') {
    if (citation.source_content_hash && detail.source.content_hash !== citation.source_content_hash) return null
    const offset = citation.epub_chapter || citation.source_start_char != null
      ? await chapterOffset(detail, citation) : await matchOffset(detail.content, citation)
    return offset == null ? null : { detail, offset }
  }
  if (!citation.insight_id) return null
  const insight = await request<SourceInsight>('GET', `/api/notebooks/${notebookId}/sources/${sourceId}/insights/${citation.insight_id}`)
  const offset = await matchOffset(insight.content, citation)
  return offset == null ? null : { detail, offset }
}

export function SourceChatEvidence({ notebookId, sourceId, citation, onOpen, onClose }: {
  notebookId: string; sourceId: string; citation: SourceChatCitation
  onOpen: (citation: SourceChatCitation, detail: SourceDetail, offset: number) => void; onClose: () => void
}) {
  const [state, setState] = useState<'checking' | 'live' | 'snapshot'>('checking')
  const selection = useRef<symbol | null>(null)
  useEffect(() => {
    const token = Symbol()
    selection.current = token
    let current = true
    setState('checking')
    currentTarget(notebookId, sourceId, citation).then(target => { if (current) setState(target ? 'live' : 'snapshot') })
      .catch(() => { if (current) setState('snapshot') })
    return () => { current = false; selection.current = null }
  }, [notebookId, sourceId, citation])
  async function open() {
    const token = selection.current
    setState('checking')
    const target = await currentTarget(notebookId, sourceId, citation).catch(() => null)
    if (!token || selection.current !== token) return
    setState(target ? 'live' : 'snapshot')
    if (target) onOpen(citation, target.detail, target.offset)
  }
  return <aside className="source-chat-citation citation-context" aria-label="资料引用快照">
    <div><strong>引用 [{citation.label}]：{citation.kind === 'insight' ? citation.insight_title : citation.source_title}</strong><span>回答生成时的快照</span></div>
    {citation.kind === 'source_excerpt' && citation.epub_chapter && <p className="form-hint">引用章节 · {citation.epub_chapter.title}</p>}
    <blockquote>{citation.content}</blockquote>
    {state === 'snapshot' && <p className="form-hint">当前材料未能核对，已保留回答时的摘录。</p>}
    <div className="source-chat-tools">
      {state === 'live' && <button type="button" className="text-button" onClick={() => void open()}>查看{citation.kind === 'insight' ? '原洞见' : citation.epub_chapter ? '章节原文' : '完整原文'}</button>}
      <button type="button" className="text-button" onClick={onClose}>关闭引用</button>
    </div>
  </aside>
}
