import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ChevronRight, FileText, Search } from 'lucide-react'
import { errorMessage, request } from './api'
import type { Note, Notebook, Provider } from './types'
import { searchFallback } from './search-messages'
import { LibraryIndex } from './LibraryIndex'
import './library-search.css'

const PAGE_SIZE = 10
const MAX_NOTEBOOKS = 50
const kinds = { source: '资料', insight: '洞见', note: '笔记' } as const
const modes = { text: '文本检索', vector: '向量检索', hybrid: '混合检索' } as const
type Kind = keyof typeof kinds
type Mode = keyof typeof modes
type Hit = { id: string; title: string; content: string } & (
  { kind: 'source'; chunk_id: string; page: number | null } |
  { kind: 'insight'; source_id: string; source_title: string } |
  { kind: 'note'; notebook_id: string }
)
export type SearchTarget = { sourceId: string; insightId?: string; chunkId?: string }
export type SearchNoteTarget = { id: string; notebook_id: string }
type Query = { query: string; notebook_ids: string[]; kinds: Kind[]; mode: Mode; limit: number; offset: number; expectedRanking?: string }
type Page = { receipt?: { lexical?: { path: string; fallback?: string } | null }; mode: string; results: Hit[]; total_count: number; next_offset: number | null; ranking_id?: string }
type Reply = { query: Query; revision: number; page?: Page; error?: string; restartReason?: string }

const resultMode = (page: Page): Mode => page.mode === 'vector' || page.mode === 'hybrid' ? page.mode : 'text'
const rankingKey = (page: Page) => `${resultMode(page)}:${page.ranking_id ?? ''}`

export function LibrarySearch({ notebooks, revision, defaultProvider, onOpenSource, onOpenNote, action }: {
  notebooks: Notebook[]; revision: number; onOpenSource: (target: SearchTarget) => void; onOpenNote: (target: SearchNoteTarget) => void;
  defaultProvider?: Provider; action?: ReactNode;
}) {
  const [text, setText] = useState('')
  const [mode, setMode] = useState<Mode>('text')
  const [notebookIds, setNotebookIds] = useState<string[]>([])
  const [selection, setSelection] = useState<Kind[]>(['source', 'insight', 'note'])
  const [query, show] = useState<Query | null>(null)
  const [reply, setReply] = useState<Reply>()


  // Only text search refreshes automatically when workspace records change.
  const searchRevision = query?.mode === 'text' ? revision : 0
  const current = reply && reply.query === query && reply.revision === searchRevision ? reply : undefined
  const result = current?.page
  const waiting = Boolean(query && !current)
  const books = new Map(notebooks.map(book => [book.id, book.name]))

  useEffect(() => {
    if (!query) return
    let live = true
    const { expectedRanking, ...body } = query
    request<Page>('POST', '/api/search', body.mode === 'text' ? { ...body, explain: true } : body).then(page => {
      if (!live) return
      if (query.offset && expectedRanking && expectedRanking !== rankingKey(page)) {
        setReply({ query, revision: searchRevision, restartReason: '检索排序已改变，请从第一页重新开始。' })
      } else if (query.offset && !page.results.length && query.mode !== 'text') {
        setReply({ query, revision: searchRevision, restartReason: '搜索结果已变化，请从第一页重新开始。' })
      } else if (query.offset && !page.results.length) {
        // Deletions or unlinks may shrink the live result set between requests.
        show({ ...query, offset: Math.max(0, Math.ceil(page.total_count / PAGE_SIZE) - 1) * PAGE_SIZE })
      } else setReply({ query, revision: searchRevision, page })
    }).catch(error => { if (live) setReply({ query, revision: searchRevision, error: errorMessage(error) }) })
    return () => { live = false }
  }, [query, searchRevision])

  function submit(event: FormEvent) {
    event.preventDefault()
    if (text.trim()) show({ query: text.trim(), notebook_ids: notebookIds, kinds: selection, mode, limit: PAGE_SIZE, offset: 0 })
  }
  function open(item: Hit) {
    if (item.kind === 'note') onOpenNote({ id: item.id, notebook_id: item.notebook_id })
    else if (item.kind === 'insight') onOpenSource({ sourceId: item.source_id, insightId: item.id })
    else onOpenSource({ sourceId: item.id, chunkId: item.chunk_id })
  }

  return <section className="source-library library-search" aria-labelledby="library-search-heading">
    <header className="library-header"><div><p className="eyebrow">我的研究空间</p><h1 id="library-search-heading">全库搜索</h1>
      <p>查找资料、洞见和笔记。搜索不依赖当前笔记本的对话选择，也不会改变它。</p></div>{action}</header>
    <LibraryIndex provider={defaultProvider} />
    <form onSubmit={submit}>
      <div className="search-input-row"><Search size={19} /><input aria-label="搜索关键词" value={text} maxLength={4000}
        placeholder="输入关键词、术语或一个问题…" onChange={event => { setText(event.target.value); show(null) }} />
        <button className="button primary" disabled={!text.trim() || waiting}>搜索</button></div>
      <div className="library-search-filters">
        <fieldset><legend>结果类型</legend>{(Object.keys(kinds) as Kind[]).map(kind => <label className="check-label" key={kind}>
          <input type="checkbox" checked={selection.includes(kind)} onChange={event => {
            setSelection(event.target.checked ? [...selection, kind] : selection.filter(item => item !== kind)); show(null)
          }} />{kinds[kind]}
        </label>)}</fieldset>
        <label className="library-search-mode">检索方式 <select value={mode} onChange={event => { setMode(event.target.value as Mode); show(null) }}>
          <option value="text">{modes.text}</option><option value="vector">{modes.vector}</option><option value="hybrid">{modes.hybrid}</option>
        </select></label>
      </div>
      {mode === 'vector' && <p className="form-hint">向量检索只匹配当前向量模型已索引的正文，模型只收到搜索词。要查找未索引的记录，请切换到文本检索。</p>}
      {mode === 'hybrid' && <p className="form-hint">混合检索合并关键词匹配与已索引正文的语义匹配。向量模型只收到搜索词。</p>}
      <details className="library-search-scope">
        <summary><strong>按笔记本筛选</strong><span>{notebookIds.length ? `已选 ${notebookIds.length} 本` : '全库 · 含未关联资料'}</span></summary>
        <p className="form-hint">选择最多 50 本笔记本，匹配其中任一本；不选则搜索全库。</p>
        {notebooks.length > 0 && <div className="library-notebook-choices">{notebooks.map(book => <label className="check-label" key={book.id}>
          <input type="checkbox" checked={notebookIds.includes(book.id)} disabled={notebookIds.length >= MAX_NOTEBOOKS && !notebookIds.includes(book.id)}
            onChange={event => { setNotebookIds(event.target.checked ? [...notebookIds, book.id] : notebookIds.filter(id => id !== book.id)); show(null) }} />
          {book.name}{book.archived && '（归档）'}
        </label>)}</div>}
        {notebookIds.length > 0 && <button className="text-button" type="button" onClick={() => { setNotebookIds([]); show(null) }}>清除笔记本筛选</button>}
      </details>
    </form>
    <div aria-busy={waiting} className="library-search-results">
      {waiting && <p role="status">正在搜索…</p>}
      {current?.error && <p className="error-box" role="alert">{current.error}</p>}
      {current?.restartReason && query && <div className="error-box">
        <p role="status">{current.restartReason}</p>
        <button className="button secondary" onClick={() => show({ ...query, offset: 0, expectedRanking: undefined })}>返回第一页</button>
      </div>}
      {result && query && <>
        {result.receipt?.lexical?.path === 'scan' && <p className="search-fallback">
          {result.receipt.lexical.fallback === 'background_build'
            ? '搜索时索引仍在后台建立，本次已直接检索所选范围的原文。'
            : '搜索时索引尚未就绪，本次已直接检索所选范围的原文。'}
        </p>}
        {searchFallback[result.mode] && <p className="search-fallback">{searchFallback[result.mode]}</p>}
        <p className="search-summary" role="status"><strong>找到 {result.total_count} 条结果</strong><span>{modes[resultMode(result)]} · 按相关性</span></p>
        {!result.total_count && <div className="pane-empty"><Search size={25} /><h3>没有找到相关结果</h3><p>试试其他关键词、扩大笔记本范围或调整类型。</p></div>}
        <div className="search-results">{result.results.map(item => <button className="search-result" aria-label={item.title} key={`${item.kind}:${item.id}`}
          onClick={() => open(item)}>
          <div><FileText size={15} /><strong>{item.title}</strong><span>{kinds[item.kind]}{item.kind === 'source' && item.page !== null ? ` · 第 ${item.page} 页` : ''}</span></div>
          {item.kind === 'insight' && <div>来源：{item.source_title}</div>}
          {item.kind === 'note' && <div>笔记本：{books.get(item.notebook_id) ?? '当前工作区的笔记本'}</div>}
          <p>{item.content}</p><small>打开{item.kind === 'source' ? '原文' : kinds[item.kind]}<ChevronRight size={12} /></small>
        </button>)}</div>
        {(query.offset > 0 || result.next_offset !== null) && <nav className="library-pagination" aria-label="搜索结果分页">
          <button className="button secondary" disabled={!query.offset} onClick={() => show({ ...query, offset: Math.max(0, query.offset - PAGE_SIZE), expectedRanking: rankingKey(result) })}>上一页</button>
          <small>第 {1 + query.offset / PAGE_SIZE} / {Math.ceil(result.total_count / PAGE_SIZE)} 页</small>
          <button className="button secondary" disabled={result.next_offset === null} onClick={() => { if (result.next_offset !== null) show({ ...query, offset: result.next_offset, expectedRanking: rankingKey(result) }) }}>下一页</button>
        </nav>}
      </>}
    </div>
  </section>
}

// A cancellable modal owns the read; unmounting cannot replace a newer draft.
export function LibraryNote({ target, renderEditor, renderLoading }: {
  target: SearchNoteTarget; renderEditor: (note: Note) => ReactNode; renderLoading: (error: string) => ReactNode;
}) {
  const [result, setResult] = useState<{ note?: Note; error: string }>({ error: '' })
  useEffect(() => {
    let live = true
    request<Note>('GET', `/api/notes/${target.id}`).then(note => {
      if (!live) return
      if (note.id !== target.id || note.notebook_id !== target.notebook_id) {
        throw new Error('这条笔记的归属已改变，请重新搜索。')
      }
      setResult({ note, error: '' })
    }).catch(error => { if (live) setResult({ error: errorMessage(error) }) })
    return () => { live = false }
  }, [target])
  return result.note ? renderEditor(result.note) : renderLoading(result.error)
}
