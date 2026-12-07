import { useEffect, useState, type FormEvent } from 'react'
import { FolderOpen, Plus, Search } from 'lucide-react'
import { errorMessage, request } from './api'
import type { Notebook, Source } from './types'
import './source-library.css'

export const sourceKind = { text: '文本', pdf: 'PDF', markdown: 'Markdown', web: '网页', document: '文档', audio: '音频转录' }
export type LibraryAction = 'edit' | 'link' | 'delete' | 'reprocess'
const PAGE_SIZE = 30

type LibraryPage = { items: Source[]; next_offset: number | null }
export function SourceLibrary({ notebooks, target, revision, onImport, onOpen, onAction }: {
  notebooks: Notebook[]; target?: Notebook; revision: number; onImport: () => void;
  onOpen: (source: Source) => void; onAction: (action: LibraryAction, source: Source) => void;
}) {
  const [q, setQuery] = useState(''), [kind, setKind] = useState(''), [notebook, setNotebook] = useState('')
  const [offset, setOffset] = useState(0), [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{ key: string; page?: LibraryPage; error?: string }>()
  const query = new URLSearchParams({ q: q.trim(), limit: String(PAGE_SIZE), offset: String(offset) })
  if (kind) query.set('kind', kind)
  if (notebook) query.set('notebook_id', notebook)
  const path = `/api/sources?${query}`
  const key = `${revision}:${retry}:${path}`
  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      request<LibraryPage>('GET', path).then(page => {
        if (cancelled) return
        if (!page.items.length && offset) setOffset(Math.max(0, offset - PAGE_SIZE))
        else setResult({ key, page })
      }).catch(error => { if (!cancelled) setResult({ key, error: errorMessage(error) }) })
    }, q ? 160 : 0)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [key, path, offset, q])
  const current = result?.key === key ? result : undefined
  const byId = new Map(notebooks.map(item => [item.id, item.name]))
  return <section className="source-library" aria-labelledby="source-library-heading">
    <header className="library-header">
      <div><p className="eyebrow">我的研究空间</p><h1 id="source-library-heading">全局资料库</h1>
        <p>{target ? `选择已有资料添加到「${target.name}」。同一份资料可以同时关联多个笔记本。` : '查找和管理所有资料，包括尚未关联笔记本的资料。'}</p></div>
      <button className="button primary" onClick={onImport}><Plus size={16} />添加资料</button>
    </header>
    <div className="library-filters form">
      <label><span className="sr-only">搜索全局资料</span><div className="input-with-icon"><Search size={16} /><input aria-label="搜索全局资料" maxLength={200} placeholder="搜索标题、主题、网址或正文" value={q} onChange={event => { setQuery(event.target.value); setOffset(0) }} /></div></label>
      <label><span className="sr-only">筛选资料类型</span><select aria-label="筛选资料类型" value={kind} onChange={event => { setKind(event.target.value); setOffset(0) }}><option value="">所有类型</option>{Object.entries(sourceKind).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <label><span className="sr-only">筛选笔记本</span><select aria-label="筛选笔记本" value={notebook} onChange={event => { setNotebook(event.target.value); setOffset(0) }}><option value="">所有笔记本</option><option value="unlinked">未关联笔记本</option>{notebooks.map(book => <option key={book.id} value={book.id}>{book.name}{book.archived ? '（归档）' : ''}</option>)}</select></label>
    </div>
    <div className="library-results" aria-busy={!current}>
      {!current && <p className="muted" role="status">正在读取资料…</p>}
      {current?.error && <div className="error-box" role="alert">{current.error} <button className="button secondary" onClick={() => setRetry(value => value + 1)}>重试</button></div>}
      {current?.page?.items.length === 0 && <div className="pane-empty"><FolderOpen size={26} /><h3>没有符合条件的资料</h3><p>试试其他关键词、清除筛选，或添加一份新资料。</p></div>}
      {current?.page?.items.map(source => <article key={source.id} className="library-row" aria-label={source.title}>
        <div className="library-source-info"><button className="text-button library-title" onClick={() => onOpen(source)}>{source.title}</button>
          <small>{sourceKind[source.kind]} · {source.chunk_count} 个片段 · {source.insight_count} 条洞见</small>
          {source.url && <small title={source.url} className="library-url">{source.url}</small>}
          <div className="library-tags" aria-label="关联笔记本">{source.notebook_ids.length ? source.notebook_ids.map(id => <span key={id}>{byId.get(id) ?? '笔记本'}</span>) : <small>未关联笔记本</small>}</div>
          {source.topics.length > 0 && <div className="library-tags topic-tags" aria-label="主题">{source.topics.map(topic => <span key={topic}>{topic}</span>)}</div>}
        </div>
        <div className="library-actions">
          <button className="button secondary" onClick={() => onAction('link', source)}>添加到笔记本</button>
          <button className="button secondary" onClick={() => onAction('edit', source)}>编辑元数据</button>
          {source.kind === 'web' && source.url && <button className="button secondary" onClick={() => onAction('reprocess', source)}>重新处理链接</button>}
          <button className="text-button danger" onClick={() => onAction('delete', source)}>全局删除</button>
        </div>
      </article>)}
    </div>
    {current?.page && (offset > 0 || current.page.next_offset !== null) && <nav className="library-pagination" aria-label="资料分页">
      <button className="button secondary" disabled={!offset} onClick={() => setOffset(offset - PAGE_SIZE)}>上一页</button>
      <small>第 {1 + offset / PAGE_SIZE} 页</small>
      <button className="button secondary" disabled={current.page.next_offset === null} onClick={() => setOffset(current.page?.next_offset ?? 0)}>下一页</button>
    </nav>}
  </section>
}

export function SourceLibraryForm({ action, source, notebooks, target, busy, error, onCancel, onSubmit }: {
  action: 'edit' | 'link'; source: Source; notebooks: Notebook[]; target?: string;
  busy: boolean; error: string; onCancel: () => void; onSubmit: (body: object) => Promise<void>;
}) {
  const [title, setTitle] = useState(source.title), [topics, setTopics] = useState(source.topics.join('\n'))
  const [selected, setSelected] = useState(() => new Set(target && !source.notebook_ids.includes(target) ? [target] : []))
  const link = action === 'link'
  const entries = topics.split(/\r?\n/).map(topic => topic.trim()).filter(Boolean)
  const validTopics = entries.length <= 30 && entries.every(topic => [...topic].length <= 80)
  const valid = link ? selected.size > 0 && selected.size <= 100 : Boolean(title.trim()) && validTopics
  function submit(event: FormEvent) {
    event.preventDefault()
    if (valid && !busy) void onSubmit(link ? { notebook_ids: [...selected] } : { title: title.trim(), topics: entries })
  }
  return <form className="modal-body form" onSubmit={submit}>
    {link ? <fieldset className="library-notebook-choices" disabled={busy}><legend>选择笔记本</legend>
      {notebooks.length === 0 && <p className="form-hint">先创建一本笔记本，再将这份资料添加进去。</p>}
      {notebooks.map(notebook => {
        const linked = source.notebook_ids.includes(notebook.id)
        return <label className="check-label" key={notebook.id}>
          <input type="checkbox" disabled={linked} checked={linked || selected.has(notebook.id)} onChange={event => {
            const checked = event.target.checked
            setSelected(current => { const next = new Set(current); checked ? next.add(notebook.id) : next.delete(notebook.id); return next })
          }} />{notebook.name}{notebook.archived ? '（归档）' : ''}{linked ? '（已关联）' : ''}
        </label>
      })}
      {selected.size > 100 && <p role="alert">一次最多添加到 100 个笔记本。</p>}
    </fieldset> : <>
      <label>标题<input required maxLength={500} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>
      <label>主题<textarea rows={4} value={topics} disabled={busy} onChange={event => setTopics(event.target.value)} /></label>
      <p className="form-hint">每行一条，最多 30 条，每条最多 80 字；留空可清除主题。</p>
      {!validTopics && <p role="alert">主题超出长度或数量限制。</p>}
    </>}
    {error && <p className="error-box" role="alert">{error}</p>}
    <div className="modal-actions"><span className="flex-spacer" /><button type="button" className="button secondary" disabled={busy} onClick={onCancel}>取消</button><button className="button primary" disabled={busy || !valid}>{busy ? '正在保存…' : link ? '确认添加' : '保存元数据'}</button></div>
  </form>
}
