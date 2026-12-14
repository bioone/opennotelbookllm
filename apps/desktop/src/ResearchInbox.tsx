import { useRef, useState } from 'react'
import { errorMessage, request } from './api'
import { EgressBlockedNotice, isEgressRefusal } from './egress-policy'
import type { Notebook } from './types'

type Candidate = {
  id: string; url: string; title: string; excerpt: string; state: string; source_id: string | null
  page_text?: string; body_hash?: string
}
type Run = {
  id: string; notebook_id: string; status: string; query: string; mode: string
  origin: string; provider: string
  budget: number; queries_used: number; queries_available: number
  counts: { candidates: number; approved: number; imported: number }
  candidates: Candidate[]
}
const stateLabel: Record<string, string> = {
  discovered: '已发现', read: '已读', rejected: '已拒绝', imported: '已导入', unreadable: '无法阅读',
}

// The core's own default, shown instead of hidden behind an empty field: this
// interface always sends the endpoint it displays, so what it says is what was
// searched. Editing it points later runs at another endpoint — a self-hosted or
// another-language MediaWiki answers the same protocol — and the core remembers
// a choice that worked.
const DEFAULT_ENDPOINT = 'https://zh.wikipedia.org'

export function ResearchInbox({ notebooks, onImported }: { notebooks: Notebook[]; onImported: () => void }) {
  const targets = notebooks.filter(item => !item.archived)
  const [selection, setSelection] = useState(targets[0]?.id ?? '')
  const notebookId = targets.some(item => item.id === selection) ? selection : ''
  const [query, setQuery] = useState('')
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINT)
  const [searched, setSearched] = useState('')
  const [result, setRun] = useState<Run | null>(null)
  const run = result?.notebook_id === notebookId ? result : null
  const [approved, setApproved] = useState('')
  const reviewedHash = run?.candidates.find(item =>
    item.id === approved && item.state === 'read' && item.page_text,
  )?.body_hash
  const [busy, setBusy] = useState(false)
  const operation = useRef(0)
  // The raw error, not its text: the typed `egress_blocked` code survives the
  // bridge, and a refusal has to reach the notice that explains it.
  const [error, setError] = useState<unknown>(null)

  const canSearch = Boolean(notebookId) && query.trim().length > 0 && endpoint.trim().length > 0

  function selectNotebook(id: string) {
    if (id === selection) return
    operation.current += 1
    setSelection(id)
    setRun(null)
    setApproved('')
    setBusy(false)
    setError(null)
  }

  async function updateRun(load: () => Promise<Run>, accept: (next: Run) => void = setRun) {
    const pending = ++operation.current
    setBusy(true)
    setError(null)
    try {
      const next = await load()
      if (operation.current !== pending) return
      if (next.notebook_id !== notebookId) throw new Error('检索结果属于另一本笔记本，请重新检索。')
      accept(next)
    } catch (cause) {
      if (operation.current === pending) setError(cause)
    } finally {
      if (operation.current === pending) setBusy(false)
    }
  }

  function search() {
    if (!canSearch || busy) return
    const target = endpoint.trim()
    return updateRun(() => request<Run>('POST', `/api/notebooks/${notebookId}/research-runs`, {
      query: query.trim(), mode: 'fast', budget: 1, search_base_url: target,
    }), created => {
      setRun(created)
      setSearched(target)
      setApproved(created.candidates.find(item => item.state !== 'unreadable')?.id ?? '')
    })
  }

  function read(candidate: Candidate) {
    if (!run || busy) return
    return updateRun(() => request<Run>('POST', `/api/research-runs/${run.id}/candidates/${candidate.id}/read`))
  }

  function decide() {
    if (!run || !reviewedHash || busy) return
    return updateRun(async () => {
      const next = await request<Run>('POST', `/api/research-runs/${run.id}/decide`, {
        approved: [approved],
        rejected: run.candidates.filter(item => item.id !== approved).map(item => item.id),
        expected_body_hashes: { [approved]: reviewedHash },
      })
      // An import that the user confirmed still changes the library after a switch.
      onImported()
      return next
    })
  }

  return <section className="source-library research-inbox">
    <header className="library-heading"><div><h2>外部检索</h2><p>检索问题就是发送给检索源的查询词，候选来自检索源真实返回的结果。只有读过并勾选的一条会导入，其余保持在库外。</p></div></header>
    <form className="library-search-form" onSubmit={event => { event.preventDefault(); void search() }}>
      <label>放入笔记本<select aria-label="放入笔记本" value={notebookId} onChange={event => selectNotebook(event.target.value)}>
        {!notebookId && <option value="" disabled>请选择笔记本</option>}
        {targets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <input aria-label="研究问题" value={query} placeholder="要检索什么？" onChange={event => setQuery(event.target.value)} />
      <label>检索源（MediaWiki 接口）<input aria-label="检索源" value={endpoint} onChange={event => setEndpoint(event.target.value)} /></label>
      <button className="button primary" type="submit" disabled={busy || !canSearch}>联网检索</button>
    </form>
    <p className="form-hint">检索问题会作为查询词发送到上面的检索源，因此受「数据外发策略」约束：默认的「仅本机」策略会在发出任何请求之前拒绝远程检索；指向本机检索服务的地址始终允许。</p>
    {error !== null && (isEgressRefusal(error)
      ? <EgressBlockedNotice error={error} />
      : <p className="task-center-error" role="alert">{errorMessage(error)}</p>)}
    {run && <>
      <p>
        {run.counts.candidates} 条候选 · 已导入 {run.counts.imported} 条 · {run.status === 'decided' ? '已审阅' : '待审阅'}
        {' · '}{run.origin === 'live' ? `来源：联网检索（${run.provider}｜${searched}）` : `来源：录制回放（${run.provider}）`}
        {run.origin === 'live' && <>{' '}<small>本次发出 {run.queries_used} 次检索（预算 {run.budget} 次）：多轮检索规划尚未实现。</small></>}
      </p>
      <ul className="task-step-list">
        {run.candidates.map(candidate => <li key={candidate.id} className="task-step">
          <label><input type="radio" name="approved-candidate" checked={approved === candidate.id} disabled={candidate.state === 'unreadable' || run.status === 'decided'} onChange={() => setApproved(candidate.id)} /> <strong>{candidate.title}</strong></label>
          <small>{stateLabel[candidate.state] ?? candidate.state} · {candidate.url}</small>
          {candidate.page_text
            ? <details open={candidate.state === 'read'}>
              <summary>本次审阅的正文</summary>
              <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '16rem', overflowY: 'auto' }}>
                {candidate.page_text}
              </p>
            </details>
            : candidate.excerpt && <p>{candidate.excerpt}</p>}
          {candidate.state === 'unreadable' && <small>检索源没有为这条结果返回可读正文，因此不能导入。</small>}
          {candidate.state === 'discovered' && <button className="button secondary" type="button" disabled={busy} onClick={() => void read(candidate)}>标为已读</button>}
        </li>)}
      </ul>
      {run.status !== 'decided' && <button className="button primary" type="button" disabled={busy || !reviewedHash} onClick={() => void decide()}>导入勾选的一条，拒绝其余</button>}
    </>}
  </section>
}
