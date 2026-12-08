import { useState } from 'react'
import { errorMessage, request } from './api'
import type { Notebook } from './types'

type Candidate = { id: string; url: string; title: string; excerpt: string; state: string; source_id: string | null }
type Run = {
  id: string; status: string; query: string
  counts: { candidates: number; approved: number; imported: number }
  candidates: Candidate[]
}
const stateLabel: Record<string, string> = {
  discovered: '已发现', read: '已读', rejected: '已拒绝', imported: '已导入', unreadable: '无法阅读',
}

const sample = {
  id: 'sample-search-v1',
  queries: [{
    q: '传感器响应时间',
    hits: [
      { url: 'https://example.org/papers/dry', title: '干燥条件下的响应', excerpt: '20 °C、干燥，中位 80 ms。', readable: true, text: '传感器 Q 在 20 °C、干燥条件下的响应时间中位数为 80 ms。' },
      { url: 'https://example.org/papers/wet', title: '湿润条件下的响应', excerpt: '35 °C、湿润，中位 0.12 s。', readable: true, text: '传感器 Q 在 35 °C、湿润条件下的响应时间中位数为 0.12 s。' },
      { url: 'https://example.org/papers/missing', title: '未给出电压', excerpt: '页面没有工作电压。', readable: true, text: '这篇记录没有写工作电压。' },
    ],
  }],
}

export function ResearchInbox({ notebooks, onImported }: { notebooks: Notebook[]; onImported: () => void }) {
  const [notebookId, setNotebookId] = useState(notebooks.find(item => !item.archived)?.id ?? '')
  const [query, setQuery] = useState('传感器响应时间')
  const [run, setRun] = useState<Run | null>(null)
  const [approved, setApproved] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function search() {
    setBusy(true); setError('')
    try {
      const created = await request<Run>('POST', `/api/notebooks/${notebookId}/research-runs`, {
        query, mode: 'fast', budget: 1, recording: { ...sample, queries: [{ ...sample.queries[0], q: query }] },
      })
      setRun(created)
      setApproved(created.candidates.find(item => item.state !== 'unreadable')?.id ?? '')
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function read(candidate: Candidate) {
    if (!run) return
    setBusy(true); setError('')
    try { setRun(await request<Run>('POST', `/api/research-runs/${run.id}/candidates/${candidate.id}/read`)) }
    catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function decide() {
    if (!run || !approved) return
    setBusy(true); setError('')
    try {
      const next = await request<Run>('POST', `/api/research-runs/${run.id}/decide`, {
        approved: [approved],
        rejected: run.candidates.filter(item => item.id !== approved).map(item => item.id),
      })
      setRun(next)
      onImported()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  return <section className="source-library research-inbox">
    <header className="library-heading"><div><h2>外部检索</h2><p>先看录制到的候选。只有读过并勾选的一条会导入，其余保持在库外。</p></div></header>
    <form className="library-search-form" onSubmit={event => { event.preventDefault(); void search() }}>
      <label>放入笔记本<select aria-label="放入笔记本" value={notebookId} onChange={event => setNotebookId(event.target.value)}>{notebooks.filter(item => !item.archived).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <input aria-label="研究问题" value={query} onChange={event => setQuery(event.target.value)} />
      <button className="button primary" type="submit" disabled={busy || !notebookId}>检索录制结果</button>
    </form>
    {error && <p className="task-center-error" role="alert">{error}</p>}
    {run && <>
      <p>{run.counts.candidates} 条候选 · 已导入 {run.counts.imported} 条 · {run.status === 'decided' ? '已审阅' : '待审阅'}</p>
      <ul className="task-step-list">
        {run.candidates.map(candidate => <li key={candidate.id} className="task-step">
          <label><input type="radio" name="approved-candidate" checked={approved === candidate.id} disabled={candidate.state === 'unreadable' || run.status === 'decided'} onChange={() => setApproved(candidate.id)} /> <strong>{candidate.title}</strong></label>
          <small>{stateLabel[candidate.state] ?? candidate.state} · {candidate.url}</small>
          <p>{candidate.excerpt}</p>
          {candidate.state === 'discovered' && <button className="button secondary" type="button" disabled={busy} onClick={() => void read(candidate)}>标为已读</button>}
        </li>)}
      </ul>
      {run.status !== 'decided' && <button className="button primary" type="button" disabled={busy || !approved} onClick={() => void decide()}>导入勾选的一条，拒绝其余</button>}
    </>}
  </section>
}
