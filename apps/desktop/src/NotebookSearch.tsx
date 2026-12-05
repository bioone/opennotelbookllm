import { useState, type FormEvent } from 'react'
import { ChevronRight, FileText, FolderOpen, Search } from 'lucide-react'
import { errorMessage, request } from './api'
import { searchFallback } from './search-messages'
import type { SearchHit } from './types'

// Keep the notebook's existing source-selection defaults separate from library search.
export function NotebookSearch({ notebookId, selectedIds, onOpen }: { notebookId: string; selectedIds: string[]; onOpen: (item: SearchHit) => void }) {
  const [query, setQuery] = useState(''), [mode, setMode] = useState<'text' | 'hybrid'>('hybrid')
  const [onlySelected, setOnlySelected] = useState(true), [includeNotes, setIncludeNotes] = useState(true)
  const [includeInsights, setIncludeInsights] = useState(false)
  const [results, setResults] = useState<SearchHit[] | null>(null), [actualMode, setActualMode] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  function clearResults() { setError(''); setActualMode(''); setResults(null) }
  async function search(event: FormEvent) {
    event.preventDefault(); if (!query.trim() || busy) return
    setBusy(true); clearResults()
    try {
      const data = await request<{ results: SearchHit[]; mode: string }>('POST', '/api/search', {
        notebook_id: notebookId, query: query.trim(), mode, include_notes: includeNotes, limit: 20,
        ...(includeInsights ? { include_insights: true } : {}),
        ...(onlySelected ? { source_ids: selectedIds } : {}),
      })
      setResults(data.results); setActualMode(data.mode)
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <div className="modal-body search-dialog">
    <form onSubmit={search}>
      <div className="search-input-row"><Search size={19} /><input autoFocus aria-label="搜索关键词" value={query} onChange={e => setQuery(e.target.value)} placeholder="输入关键词、术语或一个问题…" /><button className="button primary" disabled={busy || !query.trim()}>{busy ? '正在搜索…' : '搜索'}</button></div>
      <div className="search-options">
        <label className="check-label"><input type="checkbox" disabled={busy} checked={onlySelected} onChange={e => { setOnlySelected(e.target.checked); clearResults() }} />仅搜索已选资料（{selectedIds.length}）</label>
        <label className="check-label"><input type="checkbox" disabled={busy} checked={includeNotes} onChange={e => { setIncludeNotes(e.target.checked); clearResults() }} />包含笔记</label>
        <label className="check-label"><input type="checkbox" disabled={busy} checked={includeInsights} onChange={e => { setIncludeInsights(e.target.checked); if (e.target.checked) setMode('text'); clearResults() }} />包含洞见（仅文本）</label>
        <label><span className="sr-only">检索方式</span><select disabled={busy} value={mode} onChange={e => { const next = e.target.value as 'text' | 'hybrid'; setMode(next); if (next === 'hybrid') setIncludeInsights(false); clearResults() }}><option value="hybrid">混合检索</option><option value="text">文本检索</option></select></label>
      </div>
      {includeInsights && <p className="form-hint">洞见随资料筛选范围检索，不参与混合检索或对话。</p>}
    </form>
    {error && <div className="error-box" role="alert">{error}</div>}
    {actualMode && searchFallback[actualMode] && <p className="search-fallback">{searchFallback[actualMode]}</p>}
    {actualMode && <p className="search-summary">找到 {results?.length || 0} 条结果<span>{actualMode === 'hybrid' ? '混合检索' : '文本检索'}{includeNotes && actualMode === 'hybrid' && ' · 笔记使用文本匹配'}</span></p>}
    <div className="search-results">{results === null ? <div className="search-empty"><Search size={27} strokeWidth={1.4} /><p>从一个关键词开始，找到原文中的证据。</p></div>
      : !results.length ? <div className="search-empty"><FolderOpen size={27} strokeWidth={1.4} /><h3>没有找到相关结果</h3><p>试试不同的关键词，或扩大本笔记本内的搜索范围。</p></div>
        : results.map(item => <button className="search-result" key={item.id} onClick={() => onOpen(item)}>
          <div><FileText size={15} /><strong>{item.kind === 'insight' ? item.insight_title : item.kind === 'note' ? item.note_title : item.source_title}</strong>
            <span>{item.kind === 'insight' ? '洞见' : item.kind === 'note' ? '笔记' : `资料片段${item.page !== null ? ` · 第 ${item.page} 页` : ''}`}</span></div>
          {item.kind === 'insight' && <div>来源：{item.source_title}</div>}
          <p>{item.content}</p><small>{item.kind === 'insight' ? '打开原洞见' : item.kind === 'note' ? '打开笔记' : '查看原文'}<ChevronRight size={12} /></small>
        </button>)}</div>
  </div>
}
