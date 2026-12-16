import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, FileText, Film, Plus, RefreshCw, Search } from 'lucide-react'
import { errorMessage, request } from './api'
import type { InteractiveArtifactSummary, InteractiveArtifactTarget, Workspace } from './types'
import { NotebookUsageLimit } from './TaskUsage'
import { ArtifactChanges } from './reports/Changes'
import { catalog, filterCatalog, groups, type Group, type StudioTarget } from './artifact-library/catalog'
import './artifact-library/library.css'

type CreateTarget =
  | { type: 'artifact' | 'slides' | 'study' }
  | { type: 'learning-overview' | 'data-table' | 'comparison' | 'mind-map' | 'quiz' | 'short-video' | 'cinematic-video' | 'infographic'; notebookId: string }

const icons = { 研究: FileText, 学习: BookOpen, 媒体: Film }

export function ArtifactLibrary({ workspace, unread, onOpen, onRefresh }: {
  workspace: Workspace
  unread: ReadonlySet<string>
  onOpen: (target: StudioTarget | CreateTarget | InteractiveArtifactTarget) => void
  onRefresh: () => Promise<void>
}) {
  const [group, setGroup] = useState<Group>('全部')
  const [query, setQuery] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [failed, setFailed] = useState(false)
  // T25: interactive artifacts live on their own route (the workspace payload
  // stays as it was); the library reads and lists them here so reopening the
  // app shows every stored page without generating anything.
  const [interactive, setInteractive] = useState<InteractiveArtifactSummary[]>([])
  const [interactiveError, setInteractiveError] = useState('')
  // R4-T19: which artifact revision currently shows its impact card.
  const [changes, setChanges] = useState<{ artifactId: string; revisionId?: string } | null>(null)
  const entries = useMemo(() => catalog(workspace), [workspace])
  const visible = useMemo(() => filterCatalog(entries, group, query), [entries, group, query])
  const interactiveVisible = useMemo(() => {
    if (group !== '全部' && group !== '研究') return []
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return interactive.filter(item => words.every(word =>
      `${item.title}\u4ea4\u4e92\u6210\u679c\u79bb\u7ebf${item.template}`.toLowerCase().includes(word)))
  }, [interactive, group, query])
  const notebookId = workspace.notebook.id
  const noSources = !workspace.sources.length
  const loadInteractive = useCallback(async () => {
    try {
      const list = await request<InteractiveArtifactSummary[]>('GET', `/api/notebooks/${notebookId}/interactive-artifacts`)
      setInteractive(list); setInteractiveError('')
    } catch (cause) { setInteractiveError(errorMessage(cause)) }
  }, [notebookId])
  useEffect(() => { void loadInteractive() }, [loadInteractive, workspace])
  async function refresh() {
    setRefreshing(true)
    setFailed(false)
    try { await Promise.all([onRefresh(), loadInteractive()]) }
    catch { setFailed(true) }
    finally { setRefreshing(false) }
  }
  const actions: [string, CreateTarget, boolean?][] = [
    ['新建数据表', { type: 'data-table', notebookId }],
    ['新建比较', { type: 'comparison', notebookId }],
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
        <small role="status">{visible.length + interactiveVisible.length} / {entries.length + interactive.length} 项</small>
        <button type="button" className="icon-button mini" title="刷新成果库" aria-label="刷新成果库"
          disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={13} className={refreshing ? 'spin' : ''} /></button>
      </div>
      {failed && <p className="task-center-error" role="alert">刷新失败，仍显示上次读取的成果。</p>}
      {interactiveError && <p className="task-center-error" role="alert">离线交互成果读取失败：{interactiveError}</p>}
      <label className="artifact-library-search">
        <Search size={14} aria-hidden="true" />
        <input type="search" aria-label="搜索成果" placeholder="搜索标题、类型或来源" value={query}
          onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="artifact-library-filters" role="group" aria-label="筛选成果">
        {groups.map(name => <button type="button" key={name} aria-pressed={group === name}
          onClick={() => setGroup(name)}>{name}</button>)}
      </div>
      {!entries.length && !interactive.length ? <p className="form-hint">生成的报告、学习资料和媒体会保存在这里。</p>
        : !visible.length && !interactiveVisible.length ? <div className="form-hint">没有匹配的成果。
          <button type="button" className="text-button" onClick={() => { setQuery(''); setGroup('全部') }}>清除筛选</button>
        </div> : <ul>
          {interactiveVisible.map(item => <li key={'interactive:' + item.id}>
            <button type="button" aria-label={`打开交互成果 ${item.title}`} data-interactive-id={item.id}
              onClick={() => onOpen({ type: 'interactive-artifact', notebookId, artifactId: item.id })}>
              <span className="artifact-library-kind"><FileText size={14} aria-hidden="true" />交互成果</span>
              <strong>{item.title}</strong>
              <span className="artifact-library-meta">
                离线 HTML · 模板 {item.template}
                <span>输入摘要 · {item.input_digest.slice(0, 8)}…</span>
              </span>
            </button>
          </li>)}
          {visible.map(entry => {
            const Icon = icons[entry.group]
            const itemKey = entry.target.type + ':' + entry.id
            const artifactTarget = entry.target.type === 'artifact' ? entry.target : null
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
              {artifactTarget && <button type="button" className="text-button small-text"
                data-testid={`changes-${entry.id}`} data-artifact-id={entry.id}
                style={{ width: 'auto', padding: '2px 0', border: 'none', background: 'none' }}
                onClick={() => setChanges({ artifactId: artifactTarget.artifactId, revisionId: artifactTarget.revisionId })}>
                查看变化
              </button>}
            </li>
          })}
        </ul>}
      {changes && <ArtifactChanges artifactId={changes.artifactId} revisionId={changes.revisionId}
        onClose={() => setChanges(null)} onChanged={onRefresh} />}
    </section>
  </div>
}
