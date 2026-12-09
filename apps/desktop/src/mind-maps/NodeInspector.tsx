import { useEffect, useState, type FormEvent } from 'react'
import { MessageSquarePlus, Pencil } from 'lucide-react'
import { StudioSourceCitation } from '../StudioSourceCitation'
import type { MindMapNode, SavedCitationResolution, SourceCitation } from '../types'

type OpenSource = (citation: SourceCitation, resolution: SavedCitationResolution) => void

export function NodeInspector({ node, path, busy, draftDisabled, label, onLabel, onRename, onOpen, onAsk, onDraftChange }: {
  node: MindMapNode; path: string; busy: boolean; draftDisabled: boolean; label: number | null
  onLabel: (label: number) => void; onRename: (title: string) => Promise<boolean>; onOpen: OpenSource; onAsk: () => void
  onDraftChange: (dirty: boolean) => void
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(node.title)
  const dirty = editing && title !== node.title
  useEffect(() => { onDraftChange(dirty) }, [dirty, onDraftChange])
  const selected = node.citations.find(citation => citation.label === label)
  async function save(event: FormEvent) {
    event.preventDefault()
    if (!title.trim() || busy) return
    if (await onRename(title.trim())) setEditing(false)
  }
  return <section className="mm-node-panel" aria-label="节点详情">
    {editing ? <form onSubmit={save} className="mm-node-form">
      <label>节点标题<input autoFocus value={title} disabled={busy} onChange={e => setTitle(e.target.value)} /></label>
      <button className="button primary" disabled={busy || !title.trim()}>保存标题</button>
      <button className="text-button" type="button" disabled={busy} onClick={() => setEditing(false)}>取消</button>
    </form> : <header><h3>{node.title}</h3>{node.edited && <span>人工已编辑</span>}
      <button className="text-button" type="button" disabled={busy} onClick={() => { setTitle(node.title); setEditing(true) }}>
        <Pencil size={13} />编辑节点标题</button>
    </header>}
    {node.summary && <p className="mm-node-summary">{node.summary}</p>}
    <div className="mm-chips">{node.citations.map(citation => <button type="button" key={citation.label}
      aria-label={`核对引用 ${citation.label} ${citation.source_title}`} aria-pressed={citation.label === label} disabled={dirty}
      onClick={() => onLabel(citation.label)}><b>[{citation.label}]</b> {citation.source_title}{citation.page != null && ` · 第 ${citation.page} 页`}</button>)}</div>
    {selected && !dirty && <StudioSourceCitation title="节点引用快照" versionLabel="查看节点生成时的解析段落" className="mm-citation" citation={selected}
      path={`${path}/citations/${selected.label}/resolve`} onOpen={onOpen} />}
    <footer><button type="button" className="button secondary" disabled={busy || editing || draftDisabled} onClick={onAsk}>
      <MessageSquarePlus size={14} />在对话中追问</button><p className="mm-hint">追问将追加到草稿，沿用对话中已选的资料。</p></footer>
  </section>
}
