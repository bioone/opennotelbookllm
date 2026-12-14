import { useEffect, useRef, useState } from 'react'
import type { Notebook } from './types'
import { errorMessage, request } from './api'
import { NotebookResearchLimit } from './TaskUsage'

type ReportEvidence = {
  ref: number; kind: 'source' | 'note' | 'insight' | 'library' | 'web'
  title?: string; source_title?: string; source_id?: string
  url?: string; excerpt: string; hash: string
}
const evidenceLabels: Record<string, string> = { source: '资料', library: '资料', insight: '洞见', note: '笔记', web: '网页' }
type ReportRound = { round: number; outcome?: string; query: string; gap: string; origin: string; provider: string; read: number; found: { title: string; url: string; readable: boolean }[] }
type DeepResearchReport = {
  status: 'completed'
  id: string; question: string; budget: number; searches_used: number; rounds: ReportRound[]
  access?: 'snapshot_only'
  blocks: { text: string; citations: number[] }[]; evidence: ReportEvidence[]; unresolved: { kind: string; text: string }[]
  stop_reason: string; model: { connection_id?: string; chat_model?: string }
  candidates?: ReportCandidate[]
}
type ReportSummary = {
  id: string; question: string; status: string; budget: number; searches_used: number
  rounds: number; stop_reason: string; error?: string | null; job_id?: string | null
}
type ReportCandidate = {
  id: string; round?: number | null; url: string; title: string; excerpt: string
  page_text?: string; body_hash?: string
  state: string; source_id?: string | null; full_text: boolean
}
const candidateStateLabels: Record<string, string> = {
  discovered: '未阅读', read: '已读全文', imported: '已入库', rejected: '已拒绝', unreadable: '无法阅读',
}
const reportStatusLabels: Record<string, string> = {
  completed: '已完成', running: '研究中…', interrupted: '已中断（未自动重试）', failed: '生成失败',
}
const outcomeLabels: Record<string, string> = {
  no_hits: '未找到结果', unreadable: '页面均无法阅读', duplicate_only: '只有重复页面',
  added_evidence: '找到新材料',
}

function attemptLabel(rounds: ReportRound[], text: string) {
  const attempt = rounds.find(round => round.gap === text)
  if (!attempt) return rounds.every(round => round.outcome) ? '尚未检索' : '无检索记录'
  return outcomeLabels[attempt.outcome ?? ''] ?? '已检索'
}

const stopLabels: Record<string, string> = {
  usage_budget_exhausted: '请求额度已用尽，已保留上一轮的报告和未解问题',
  library_sufficient: '资料已足够回答，没有发起外网补证',
  gaps_resolved: '两轮补证后证据已补全',
  budget_exhausted: '检索预算用尽，仍有未解问题',
  rounds_exhausted: '两轮补证已用完，仍有未解问题',
  all_gaps_attempted: '未解问题均已检索，仍缺少充分依据',
  no_hits: '补证没有找到新的可读材料，已停止',
  no_new_evidence: '补证没有找到新的可读材料，已停止',
  no_evidence: '没有找到可支持回答的材料',
}

type WaitingReport = {
  id: string; question: string; status: 'running' | 'interrupted' | 'failed'
  stop_reason: string; job_id: string | null; error?: string | null
}
type EventPage = {
  status: string; phase: string; progress: { done: number }; next_after_seq: number; has_more: boolean
}

function reportStatus(item: ReportSummary | WaitingReport) {
  return item.stop_reason === 'cancelled' ? '已取消' : reportStatusLabels[item.status] ?? item.status
}

/** Restore a report from its ID without re-submitting the paid command. */
function ReportProgress({ id, onComplete }: { id: string; onComplete: (report: DeepResearchReport) => void }) {
  const [waiting, setWaiting] = useState<WaitingReport | null>(null)
  const [progress, setProgress] = useState<EventPage | null>(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [cancelling, setCancelling] = useState(false)
  const cursor = useRef(0)
  useEffect(() => {
    let disposed = false
    let timer: number | undefined
    async function read() {
      const item = await request<WaitingReport | DeepResearchReport>('GET', `/api/research-reports/${id}`)
      if (disposed) return
      if (item.status === 'completed') { onComplete(item); return }
      setWaiting(item)
      if (item.status === 'running' && item.job_id) await poll(item.job_id)
    }
    async function poll(jobId: string) {
      const page = await request<EventPage>('GET', `/api/jobs/${jobId}/events?after_seq=${cursor.current}`)
      if (disposed) return
      cursor.current = page.next_after_seq
      setProgress(page)
      if (page.status !== 'running' && !page.has_more) { await read(); return }
      timer = window.setTimeout(() => void poll(jobId).catch(failed), page.has_more ? 0 : 750)
    }
    function failed(cause: unknown) { if (!disposed) setError(errorMessage(cause)) }
    setError('')
    void read().catch(failed)
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [id, refresh, onComplete])

  async function cancel() {
    if (!waiting?.job_id || cancelling) return
    setCancelling(true)
    try {
      await request('POST', `/api/jobs/${waiting.job_id}/cancel`, {})
      // Publication might have won. Read the final state from the core.
      setRefresh(value => value + 1)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setCancelling(false) }
  }
  return <section data-testid="report-progress" data-report-id={id} aria-live="polite">
    {waiting && <p>{waiting.question}</p>}
    {waiting?.status === 'running' && waiting.job_id ? <>
      <p>{progress?.phase === 'retrieval' ? '正在检索补充资料' : '正在汇总研究材料'}
        {progress && ` · 已完成 ${progress.progress.done} 步`}</p>
      <p className="form-hint">关闭此窗口后，任务会继续运行。可从报告列表查看进度。</p>
      <button type="button" className="button secondary" disabled={cancelling} onClick={() => void cancel()}>取消研究</button>
    </> : waiting ? <>
      <strong data-testid="report-terminal">{reportStatus(waiting)}</strong>
      {waiting.error && <p>{waiting.error}</p>}
    </> : !error && <p>正在读取报告…</p>}
    {error && <><p className="error-box" role="alert">{error}</p>
      <button type="button" className="text-button" onClick={() => setRefresh(value => value + 1)}>重新连接</button></>}
  </section>
}

export function ResearchJobDialog({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  return <DeepResearch key={jobId} notebooks={[]} notebookIds={[]} question="" open onClose={onClose} initialReportId={jobId} />
}

/** G36: turn an Ask result's gaps into a bounded, evidence-numbered report. */
export function DeepResearch({ notebooks, question, notebookIds, providerId, open, onClose, initialReportId }: {
  notebooks: Notebook[]; question: string; notebookIds: string[]; providerId?: string
  open: boolean; onClose: () => void; initialReportId?: string
}) {
  const [notebookId, setNotebookId] = useState(notebookIds[0] ?? notebooks[0]?.id ?? '')
  // R2-T14/T26: the dialog may mount before the notebook list arrives (a fresh
  // launch), and then the list fetch never had a notebook to read. Repair the
  // selection whenever it is empty or points at a notebook that is gone.
  useEffect(() => {
    if (!notebooks.length) return
    if (notebookId && notebooks.some(book => book.id === notebookId)) return
    setNotebookId(notebookIds[0] ?? notebooks[0]?.id ?? '')
  }, [notebookId, notebooks, notebookIds])
  const [budget, setBudget] = useState(2)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<DeepResearchReport | null>(null)
  const [activeId, setActiveId] = useState(initialReportId)
  const pending = useRef<{ signature: string; key: string } | null>(null)
  const [reports, setReports] = useState<ReportSummary[]>([])
  const [listBusy, setListBusy] = useState(false)
  const [listError, setListError] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open || activeId || !notebookId) return
    let cancelled = false
    setReports([]); setListBusy(true); setListError('')
    request<{ reports: ReportSummary[] }>('GET', `/api/notebooks/${notebookId}/research-reports`)
      .then(data => { if (!cancelled) setReports(data.reports) })
      .catch(error => { if (!cancelled) { setListError(errorMessage(error)); setReports([]) } })
      .finally(() => { if (!cancelled) setListBusy(false) })
    return () => { cancelled = true }
  }, [open, notebookId, activeId])
  async function act(run: (id: string) => Promise<DeepResearchReport>) {
    if (!report || busy) return
    setBusy(true); setError('')
    try { setReport(await run(report.id)) }
    catch (error) { setError(errorMessage(error)) }
    finally { setBusy(false) }
  }
  async function run() {
    if (busy || !notebookId) return
    setBusy(true); setError('')
    try {
      // Preserve the key on a lost acknowledgement. A retry then reconnects
      // to the existing job instead of charging for a second model request.
      const signature = JSON.stringify([notebookId, question, budget, providerId])
      if (pending.current?.signature !== signature) pending.current = { signature, key: crypto.randomUUID() }
      const receipt = await request<{ job_id: string; report_id: string }>('POST', `/api/notebooks/${notebookId}/research-reports`, {
        question, budget, background: true, client_request_id: pending.current.key,
        ...(providerId ? { provider_id: providerId } : {}),
      })
      pending.current = null
      setActiveId(receipt.report_id)
    } catch (error) { setError(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <>
    {open && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="deep-research-heading">
        <header className="modal-heading"><div><h2 id="deep-research-heading">深入研究报告</h2>{(!activeId || report) && <p>{report?.question ?? question}</p>}</div>
          <button className="icon-button" aria-label="关闭研究报告" onClick={onClose}>×</button></header>
        <div className="modal-body">
          {!activeId && <>
            <label>归档笔记本<select disabled={busy} value={notebookId} onChange={event => setNotebookId(event.target.value)}>
              {notebooks.map(book => <option key={book.id} value={book.id}>{book.name}</option>)}
            </select></label>
            <label>检索预算<select disabled={busy} value={budget} onChange={event => setBudget(Number(event.target.value))}>
              <option value={1}>1 次检索</option><option value={2}>2 次检索</option><option value={3}>3 次检索</option>
            </select></label>
            <p className="form-hint">先用所选笔记本的资料汇总；每轮把一个未解问题当作下一次检索，最多两轮。检索得到的内容只在报告里留档，不会自动入库。</p>
            {notebookId && <NotebookResearchLimit key={notebookId} notebookId={notebookId} />}
            <button type="button" className="button primary" disabled={busy || !notebookId} onClick={() => void run()}>{busy ? '正在补证…' : '生成报告'}</button>
            {error && <p className="error-box" role="alert">{error}</p>}
            <section aria-label="历史报告">
              <h3>这本笔记本的报告</h3>
              {listBusy && <p>正在读取…</p>}
              {listError && <p className="error-box" role="alert">{listError}</p>}
              {!listBusy && !listError && reports.length === 0 && <p data-testid="report-empty">这本笔记本还没有研究报告。选好检索预算，生成第一份。</p>}
              {reports.length > 0 && <ul className="report-list">{reports.map(item => <li key={item.id} data-testid="report-entry" data-status={item.status}>
                <span>{item.question}</span>
                <small data-testid="report-status">{reportStatus(item)}</small>
                {item.status === 'completed' || (item.status === 'running' && item.job_id)
                  ? <button type="button" className="text-button" disabled={busy} onClick={() => { setError(''); setActiveId(item.id) }}>
                    {item.status === 'running' ? '查看进度' : '打开报告'}
                  </button>
                  : item.error ? <small className="form-hint"> {item.error}</small> : null}
              </li>)}</ul>}
            </section>
          </>}
          {activeId && !initialReportId && <p><button type="button" disabled={busy} className="text-button"
            onClick={() => { setError(''); setReport(null); setActiveId(undefined) }}>返回报告列表</button></p>}
          {activeId && !report && <ReportProgress key={activeId} id={activeId} onComplete={setReport} />}
          {report && <>
            {report.access === 'snapshot_only' && <p className="form-hint">这份报告来自备份。引文展示生成时的快照，未与当前资料核对。</p>}
            {error && <p className="error-box" role="alert">{error}</p>}
            <p data-testid="report-stop" data-report-id={report.id}><strong>{report.stop_reason === 'gaps_resolved' && report.rounds.length === 1 ? '一轮补证后证据已补全' : stopLabels[report.stop_reason] ?? report.stop_reason}</strong>
              {` · 检索 ${report.searches_used}/${report.budget} 次`}{report.model?.chat_model ? ` · ${report.model.chat_model}` : ''}</p>
            <section aria-label="补证轮次"><h3>补证轮次</h3>
              {report.rounds.length === 0 && <p>没有发起外网检索。</p>}
              {report.rounds.map(round => <div className="report-round" key={round.round}>
                <p><strong>第 {round.round} 轮</strong> {round.query}</p>
                {round.outcome && <small className="form-hint">{outcomeLabels[round.outcome] ?? round.outcome}</small>}
                <ul>{round.found.map(item => <li key={item.url}>{item.title}{item.readable ? '' : '（无法阅读）'}</li>)}</ul>
              </div>)}
            </section>
            <section aria-label="报告要点"><h3>报告要点</h3>
              {report.blocks.map((block, index) => <div className="report-block" key={index}>
                <p>{block.text}</p><p className="report-citations">{block.citations.map(reference => `[${reference}]`).join(' ')}</p>
              </div>)}
            </section>
            <section aria-label="报告证据"><h3>报告证据</h3>
              <ol>{report.evidence.map(item => <li className="report-evidence" key={item.ref} data-kind={item.kind}>
                <span>[{item.ref}]</span> {evidenceLabels[item.kind] ?? '资料'}：{item.title || item.source_title || '资料'}
                {item.kind === 'web' && item.url && <span className="form-hint"> {item.url}</span>}
                <blockquote>{item.excerpt}</blockquote>
              </li>)}</ol>
            </section>
            {!!report.unresolved.length && <section aria-label="未解问题"><h3>未解问题</h3>
              <ul>{report.unresolved.map((gap, index) => <li key={index}><strong>{gap.kind === 'excluded' ? '范围之外' : '资料不足'}</strong> {gap.text} · {attemptLabel(report.rounds, gap.text)}</li>)}</ul>
            </section>}
            <section aria-label="收件箱候选"><h3>研究收件箱候选</h3>
              <p className="form-hint">先阅读网页并核对正文。批准后会保存本次阅读的版本，保留已有资料。</p>
              <p><button type="button" className="text-button" disabled={busy} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates`))}>把网页候选送入收件箱</button></p>
              {!report.candidates?.length && <p data-testid="report-no-candidates">这份报告没有可入库的网页候选。</p>}
              {!!report.candidates?.length && <ul className="report-candidates">
                {report.candidates.map(candidate => <li key={candidate.id} data-testid="report-candidate" data-state={candidate.state}>
                  <span>{candidate.title}</span>
                  <small data-testid="candidate-state">{candidateStateLabels[candidate.state] ?? candidate.state}{candidate.round ? ` · 第 ${candidate.round} 轮` : ''}</small>
                  {candidate.page_text && <details className="report-page-preview" open={candidate.state === 'read'}>
                    <summary>查看本次阅读的正文</summary>
                    <div>{candidate.page_text}</div>
                  </details>}
                  {candidate.state === 'discovered' && <button type="button" className="text-button" disabled={busy} aria-label={`阅读页面：${candidate.title}`} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates/${candidate.id}/read`))}>阅读页面</button>}
                  {candidate.state === 'read' && candidate.page_text && candidate.body_hash && <button type="button" className="text-button" disabled={busy} aria-label={`批准入库：${candidate.title}`} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates/${candidate.id}/approve`, { expected_body_hash: candidate.body_hash }))}>批准入库</button>}
                  {['discovered', 'read'].includes(candidate.state) && <button type="button" className="text-button" disabled={busy} aria-label={`拒绝：${candidate.title}`} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates/${candidate.id}/reject`))}>拒绝</button>}
                  {candidate.state === 'imported' && candidate.source_id && <small className="form-hint"> 已保存为资料</small>}
                </li>)}
              </ul>}
            </section>
            <p className="form-hint">这一份报告已经保存在本机；报告里的网页候选只有在你阅读并批准后才会成为资料。</p>
          </>}
        </div>
      </div>
    </div>}
  </>
}
