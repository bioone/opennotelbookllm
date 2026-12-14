import { useMemo, useState } from 'react'
import { BookOpen, FileText, Film, Plus, RefreshCw, Search } from 'lucide-react'
import type { Workspace } from './types'
import { NotebookUsageLimit } from './TaskUsage'
import { catalog, filterCatalog, groups, type Group, type StudioTarget } from './artifact-library/catalog'
import './artifact-library/library.css'

type CreateTarget =
  | { type: 'artifact' | 'slides' | 'study' }
  | { type: 'learning-overview' | 'data-table' | 'mind-map' | 'quiz' | 'short-video' | 'cinematic-video' | 'infographic'; notebookId: string }

const icons = { 研究: FileText, 学习: BookOpen, 媒体: Film }

export function ArtifactLibrary({ workspace, unread, onOpen, onRefresh }: {
  workspace: Workspace
  unread: ReadonlySet<string>
  onOpen: (target: StudioTarget | CreateTarget) => void
  onRefresh: () => Promise<void>
}) {
  const [group, setGroup] = useState<Group>('全部')
  const [query, setQuery] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [failed, setFailed] = useState(false)
  const entries = useMemo(() => catalog(workspace), [workspace])
  const visible = useMemo(() => filterCatalog(entries, group, query), [entries, group, query])
  const notebookId = workspace.notebook.id
  const noSources = !workspace.sources.length
  async function refresh() {
    setRefreshing(true)
    setFailed(false)
    try { await onRefresh() }
    catch { setFailed(true) }
    finally { setRefreshing(false) }
  }
  const actions: [string, CreateTarget, boolean?][] = [
    ['新建数据表', { type: 'data-table', notebookId }],
    ['新建思维导图', { type: 'mind-map', notebookId }],
    ['新建学习概览', { type: 'learning-overview', notebookId }],
    ['新建测验', { type: 'quiz', notebookId }],
    ['新建信息图', { type: 'infographic', notebookId }, noSources],
    ['新建短视频', { type: 'short-video', notebookId }, noSources],
    ['新建电影式视频', { type: 'cinematic-video', notebookId }, noSources],
  ]
  return <div className="artifact-library">
    <div className="studio-section-title"><span>结构化作品</span>
      <button type="button" className="text-button small-text" disabled={noSources}
        onClick={() => onOpen({ type: 'artifact' })}><Plus size={14} />生成</button>
    </div>
    <NotebookUsageLimit notebookId={notebookId} revision={workspace.jobs.map(job => job.id + job.updated_at).join(',')} />
    <div className="artifact-create-grid">
      {actions.map(([name, target, disabled]) =>
        <button type="button" key={name} disabled={disabled} onClick={() => onOpen(target)}>{name}</button>)}
      <button type="button" aria-label="新建一组" aria-description="学习卡片" disabled={noSources} onClick={() => onOpen({ type: 'study' })}>
        <span>学习卡片</span>新建一组
      </button>
      <button type="button" aria-label="从表格生成" aria-description="幻灯片" disabled={noSources} onClick={() => onOpen({ type: 'slides' })}>
        <span>幻灯片</span>从表格生成
      </button>
    </div>
    {!workspace.slides?.length && <p className="form-hint">从带单位的表格生成一份幻灯片，关闭或重启后仍能从这里打开。</p>}
    <section className="artifact-library-results" aria-label="成果库">
      <div className="artifact-library-heading"><h3>成果库</h3>
        <small role="status">{visible.length} / {entries.length} 项</small>
        <button type="button" className="icon-button mini" title="刷新成果库" aria-label="刷新成果库"
          disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={13} className={refreshing ? 'spin' : ''} /></button>
      </div>
      {failed && <p className="task-center-error" role="alert">刷新失败，仍显示上次读取的成果。</p>}
      <label className="artifact-library-search">
        <Search size={14} aria-hidden="true" />
        <input type="search" aria-label="搜索成果" placeholder="搜索标题、类型或来源" value={query}
          onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="artifact-library-filters" role="group" aria-label="筛选成果">
        {groups.map(name => <button type="button" key={name} aria-pressed={group === name}
          onClick={() => setGroup(name)}>{name}</button>)}
      </div>
      {!entries.length ? <p className="form-hint">生成的报告、学习资料和媒体会保存在这里。</p>
        : !visible.length ? <div className="form-hint">没有匹配的成果。
          <button type="button" className="text-button" onClick={() => { setQuery(''); setGroup('全部') }}>清除筛选</button>
        </div> : <ul>
          {visible.map(entry => {
            const Icon = icons[entry.group]
            const itemKey = entry.target.type + ':' + entry.id
            return <li key={itemKey}>
              <button type="button" aria-label={`打开${entry.label} ${entry.title}`} data-result-id={entry.id}
                aria-describedby={`result-${itemKey}`} onClick={() => onOpen(entry.target)}>
                <span className="artifact-library-kind"><Icon size={14} aria-hidden="true" />{entry.label}
                  {entry.target.type === 'artifact' && unread.has(entry.id) && <span className="artifact-unread">未读版本</span>}
                </span>
                <strong>{entry.title}</strong>
                <span className="artifact-library-meta" id={`result-${itemKey}`}>
                  {entry.status}
                  {entry.source && <span>来源 · {entry.source}</span>}
                  {entry.warning && <span className="artifact-library-warning">{entry.warning}</span>}
                </span>
              </button>
            </li>
          })}
        </ul>}
    </section>
  </div>
}
