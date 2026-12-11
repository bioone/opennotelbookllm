import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import { EgressBlockedNotice } from './egress-policy'
import type { Note, Notebook, Provider } from './types'
import type { SearchNoteTarget, SearchTarget } from './LibrarySearch'
import { askPending as pending, useAskObservation } from './useAskObservation'
import './library-ask.css'

const base = '/api/search/ask'
const models = { strategy_provider_id: '规划模型', answer_provider_id: '逐项回答模型', final_provider_id: '汇总模型' } as const
const phases: Record<string, string> = {
  queued: '正在排队', prepare: '正在准备', planning: '正在规划研究', retrieval: '正在检索证据',
  answering: '正在生成逐项回答', synthesis: '正在汇总', publish: '正在保存结果',
}
type ModelKey = keyof typeof models
type AskSearchMode = 'vector' | 'hybrid' | 'text'
type Research = { question: string; notebook_ids: string[]; search_mode?: AskSearchMode } & Partial<Record<ModelKey, string | null>>
type Block = { text: string; citations: number[] }
type Evidence = { ref: number; title: string; content: string; id: string; content_hash?: string; excerpt_anchor?: { start_char: number; record_hash: string } } & (
  { kind: 'source'; source_id?: string; chunk_id: string; page: number | null; version_id?: string | null } |
  { kind: 'insight'; source_id: string; insight_id?: string } |
  { kind: 'note'; notebook_id: string; note_id?: string }
)
type Details = {
  strategy: { reasoning: string; searches: { term: string; instructions: string }[] }
  answers: { term: string; blocks: Block[] }[]
  evidence: Evidence[]
}
type Outcome = 'answered' | 'partial_evidence' | 'conflicting_evidence' | 'no_evidence'
type Scope = { kind: 'library' | 'notebooks'; notebooks: { id: string; name: string }[] }
type Result = Details & {
  outcome: Outcome; blocks: Block[]; citations: Evidence[]; scope?: Scope; refusal?: string
  gaps?: { kind: 'unsupported' | 'excluded'; text: string }[]
  conflicts?: { condition: string; positions: [Block, Block] }[]
}
type Receipt = {
  id: string; status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'; phase: string
  progress: { done: number; total: number }; request: Research; details?: Details; result: Result | null; error: string | null
}
type Targets = { onOpenNote: (target: SearchNoteTarget) => void; onOpenSource: (target: SearchTarget) => void }

const newQuestion = (): Research => ({ question: '', notebook_ids: [] })
const labels = { source: '资料', note: '笔记', insight: '洞见' } as const
const verdicts: Record<Outcome, string> = {
  answered: '已引用证据', partial_evidence: '部分有据', conflicting_evidence: '资料有分歧', no_evidence: '依据不足',
}

function scopeName(scope: Scope | undefined, requestedIds: string[], books: Notebook[]) {
  if (scope?.kind === 'library' || (!scope && !requestedIds.length)) return '全库（含未关联资料）'
  if (scope?.notebooks.length) return scope.notebooks.map(book => book.name || book.id).join('、')
  return requestedIds.map(id => books.find(book => book.id === id)?.name ?? id).join('、')
}

export function LibraryAsk({ notebooks, providers, action, onSaved, onOpenNote, onOpenSource }: Targets & {
  notebooks: Notebook[]; providers: Provider[]; action: ReactNode; onSaved: () => void
}) {
  const [form, setForm] = useState(newQuestion)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  // R2-T26: the report dialog lives at this level, so a receipt refresh while
  // the dialog is open cannot unmount it and close it.
  const [deepOpen, setDeepOpen] = useState(false)
  const [starting, setStarting] = useState(false)
  const submitting = useRef(false)
  const [stopping, setStopping] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const [error, setError] = useState('')
  const running = pending(receipt)
  const currentId = running ? receipt?.id : undefined
  const observationError = useAskObservation(currentId, setReceipt)
  const provider = providers[0]
  const hasChatModel = Boolean(provider?.chat_model)
  const hasEmbedding = Boolean(provider?.embedding_model && provider.kind !== 'anthropic')
  const effectiveSearchMode: AskSearchMode = form.search_mode ?? (hasEmbedding ? 'vector' : 'text')
  const missingScope = form.notebook_ids.some(id => !notebooks.some(book => book.id === id))

  useEffect(() => {
    let live = true
    request<Receipt | null>('GET', base).then(previous => {
      if (!live) return
      setReceipt(previous)
      if (previous) setForm(previous.request)
      setError('')
    }).catch(error => { if (live) setError(errorMessage(error)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [refresh])

  const busy = loading || starting || running || stopping
  const canStart = !busy && hasChatModel && (effectiveSearchMode !== 'vector' || hasEmbedding) && !missingScope && form.question.trim().length > 0
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!canStart || submitting.current) return
    submitting.current = true
    setStarting(true); setError('')
    try {
      const connections = Object.fromEntries(Object.keys(models).flatMap(key => form[key as ModelKey] ? [[key, form[key as ModelKey]]] : []))
      const modePayload = effectiveSearchMode === 'vector' ? {} : { search_mode: effectiveSearchMode }
      setReceipt(await request<Receipt>('POST', base, { question: form.question.trim(), notebook_ids: form.notebook_ids, ...modePayload, ...connections }))
    } catch (error) {
      const latest = await request<Receipt | null>('GET', base).catch(() => null)
      if (latest && (pending(latest) || (latest.id !== receipt?.id && latest.request.question === form.question.trim()))) {
        setReceipt(latest); setForm(latest.request)
      } else setError(`${errorMessage(error)} 未自动重发，请确认最近研究状态。`)
    } finally { submitting.current = false; setStarting(false) }
  }
  async function stop() {
    if (!currentId || stopping) return
    setStopping(true); setError('')
    try {
      await request('POST', `/api/jobs/${currentId}/cancel`, {})
      const latest = await request<Receipt>('GET', `${base}/${currentId}`)
      setReceipt(current => current?.id === currentId ? latest : current)
    } catch (error) { setError(errorMessage(error)) }
    finally { setStopping(false) }
  }
  const result = receipt?.status === 'completed' ? receipt.result : null
  const details = running ? receipt?.details : result
  const targets = { onOpenNote, onOpenSource, askId: receipt?.id }
  return <section className="source-library library-search library-ask" aria-labelledby="library-ask-heading">
    <header className="library-header"><div><p className="eyebrow">我的研究空间</p><h1 id="library-ask-heading">全库 Ask</h1>
      <p>从选定范围的资料、洞见与笔记中查找证据，逐项核对后汇总。</p></div>{action}</header>
    <form className="ask-form" onSubmit={submit}>
      <label className="ask-question">研究问题<textarea value={form.question} maxLength={4000} disabled={busy} placeholder="你想从资料中查证什么？"
        onChange={event => setForm({ ...form, question: event.target.value })}
        onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }} /></label>
      <fieldset className="library-search-scope" disabled={busy}><legend>研究范围</legend>
        <p className="form-hint">不选笔记本则检索全库（含未关联资料）；选择后只检索这些笔记本。最多 50 本。</p>
        <BookChoices notebooks={notebooks} ids={form.notebook_ids} onChange={notebook_ids => setForm({ ...form, notebook_ids })} />
        {missingScope && <p className="error-box">部分已选笔记本不存在，请重新选择范围。</p>}
        {form.notebook_ids.length > 0 && <button type="button" className="text-button" onClick={() => setForm({ ...form, notebook_ids: [] })}>清除研究范围</button>}
      </fieldset>
      <details className="library-search-scope"><summary>高级模型选择</summary><div className="ask-models">
        <label>检索方式<select value={effectiveSearchMode} disabled={busy}
          onChange={event => setForm({ ...form, search_mode: event.target.value as AskSearchMode })}>
          <option value="vector" disabled={!hasEmbedding}>仅向量检索（默认，需已建立语义索引）</option>
          <option value="hybrid">混合检索（优先向量，自动补充词项匹配）</option>
          <option value="text">纯文本检索（BM25，无需向量模型）</option>
        </select></label>
        {(Object.entries(models) as [ModelKey, string][]).map(([key, label]) => <label key={key}>{label}<select value={form[key] ?? ''} disabled={busy}
          onChange={event => setForm({ ...form, [key]: event.target.value })}>
          <option value="">默认连接{provider ? ` · ${provider.name}` : ''}</option>
          {form[key] && !providers.some(item => item.id === form[key] && item.chat_model) && <option value={form[key]}>连接已不可用</option>}
          {providers.filter(item => item.chat_model).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>)}
      </div></details>
      {!hasEmbedding && effectiveSearchMode === 'vector' && <p className="form-hint">请先在「模型与设置」为默认连接配置向量模型，或在「高级模型选择」切换为纯文本检索。</p>}
      {!hasEmbedding && effectiveSearchMode !== 'vector' && <p className="form-hint">当前默认连接未配置向量模型，已自动使用纯文本检索（BM25）查证资料、洞见与笔记。</p>}
      <button className="button primary" disabled={!canStart}>开始研究</button>
      <p className="form-hint">规划模型收到问题；向量模型只收到检索词；回答和汇总使用选定范围的证据。问题和已完成结果会留在本机。</p>
    </form>
    <div className="library-search-results">
      {error && <div className="error-box"><p role="alert">{error}</p><button className="button secondary" disabled={busy} onClick={() => { setLoading(true); setRefresh(value => value + 1) }}>重新读取状态</button></div>}
      <EgressBlockedNotice error={error} />
      {observationError && <p role="status">{observationError}</p>}
      {receipt && <article className="ask-receipt" aria-label="最近一次研究">
        <h2>{receipt.request.question}</h2>
        <p className="ask-scope"><strong>本次研究范围</strong> {scopeName(result?.scope, receipt.request.notebook_ids, notebooks)}</p>
        {running && <p role="status">{phases[receipt.phase] ?? '正在研究'}{receipt.progress.total > 0 && ` · ${receipt.progress.done}/${receipt.progress.total} 项`}</p>}
        {running && <button type="button" className="button secondary" disabled={stopping} onClick={() => void stop()}>{stopping ? '正在停止研究…' : '停止研究'}</button>}
        {receipt.status === 'failed' && <p className="error-box" role="alert">{receipt.error} 未保存结果；可修改问题或模型后再次开始。</p>}
        {receipt.status === 'failed' && <EgressBlockedNotice error={receipt.error} />}
        {receipt.status === 'cancelled' && <p role="status">研究已取消，未保存结果。</p>}
        {details && <section className="ask-details" aria-label={running ? '研究实时预览' : '已保存的研究过程'}>
          {running && <p className="ask-preview-status">实时预览 · 研究完成后可查看并保存最终结果。</p>}
          <h3>检索计划</h3><p>{details.strategy.reasoning}</p>
          <ol>{details.strategy.searches.map(item => <li key={item.term}><strong>{item.term}</strong><p>{item.instructions}</p></li>)}</ol>
          {details.answers.length > 0 && <details open><summary>逐项回答（{details.answers.length}）</summary>
            {details.answers.map(item => <div key={item.term} aria-label={`检索词：${item.term}`}>
              {item.blocks.length ? <Blocks blocks={item.blocks} evidence={details.evidence} {...targets} /> : <p>{item.term}：没有找到支持回答的证据。</p>}
            </div>)}
          </details>}
        </section>}
        {result && Object.hasOwn(verdicts, result.outcome) && <section className="ask-details ask-final" aria-label="已完成研究结果">
          <h3>最终回答</h3><p className="ask-verdict" data-outcome={result.outcome}>{verdicts[result.outcome]}</p>
          {result.outcome === 'partial_evidence' && <h4>已有依据的结论</h4>}
          {result.outcome === 'conflicting_evidence' && <p className="ask-explanation">模型标出了相同条件下不同的结论。可分别展开引文，核对各自的出处。</p>}
          {result.outcome === 'no_evidence'
            ? <p className="ask-refusal">{result.refusal || '该次研究未记录可支持回答的证据。'}</p>
            : <Blocks blocks={result.blocks} evidence={result.citations} {...targets} />}
          {!!result.gaps?.length && <section className="ask-gaps" aria-label="证据缺口"><h4>证据缺口</h4>
            <ul>{result.gaps.map((gap, i) => <li key={i}><strong>{gap.kind === 'excluded' ? '范围之外' : '资料不足'}</strong> {gap.text}</li>)}</ul>
          </section>}
          {result && notebooks.length > 0 && <button type="button" className="button secondary" onClick={() => setDeepOpen(true)}>深入外部研究</button>}
          {!!result.conflicts?.length && <section className="ask-conflicts" aria-label="冲突证据"><h4>冲突证据</h4>
            {result.conflicts.map((conflict, i) => <div key={i}>
              <p><strong>比较条件</strong> {conflict.condition}</p>
              <Blocks blocks={conflict.positions} evidence={result.citations} {...targets} />
            </div>)}
          </section>}
          <SaveAnswer key={receipt.id} id={receipt.id} notebooks={notebooks} refusal={result.outcome === 'no_evidence'}
            onSaved={onSaved} onOpenNote={onOpenNote} />
        </section>}
      </article>}
    </div>
    {deepOpen && receipt && <DeepResearch notebooks={notebooks} question={receipt.request.question}
      notebookIds={receipt.request.notebook_ids} providerId={receipt.request.final_provider_id ?? undefined}
      open onClose={() => setDeepOpen(false)} />}
  </section>
}

function BookChoices({ notebooks, ids, onChange }: { notebooks: Notebook[]; ids: string[]; onChange: (ids: string[]) => void }) {
  return <div className="library-notebook-choices">{notebooks.map(book => <label className="check-label" key={book.id}>
    <input type="checkbox" checked={ids.includes(book.id)} disabled={ids.length >= 50 && !ids.includes(book.id)}
      onChange={event => onChange(event.target.checked ? [...ids, book.id] : ids.filter(id => id !== book.id))} />{book.name}{book.archived && '（归档）'}
  </label>)}</div>
}

function Blocks({ blocks, evidence, askId, onOpenNote, onOpenSource }: Targets & { blocks: Block[]; evidence: Evidence[]; askId?: string }) {
  const byRef = new Map(evidence.map(item => [item.ref, item]))
  const [resolutions, setResolutions] = useState<Record<number, { status: string }>>({})
  // Opening a citation is the server's decision, not a jump by current ID:
  // the saved excerpt is what the answer said, and only a current-text match
  // may open the live record. Every other status keeps the snapshot on screen.
  const open = async (item: Evidence) => {
    if (!askId) return
    try {
      const resolved = await request<{ status: string }>('GET', `/api/search/ask/${askId}/citations/${item.ref}/resolve`)
      setResolutions(current => ({ ...current, [item.ref]: resolved }))
      if (!['current_text_match', 'verified_original'].includes(resolved.status)) return
      if (item.kind === 'note') onOpenNote({ id: item.note_id ?? item.id, notebook_id: item.notebook_id })
      else if (item.kind === 'insight') onOpenSource({ sourceId: item.source_id, insightId: item.insight_id ?? item.id })
      else onOpenSource({ sourceId: item.source_id ?? item.id, chunkId: item.chunk_id })
    } catch {
      // An unresolvable citation keeps showing its excerpt; it never lands on
      // some other record.
    }
  }
  return <>{blocks.map((block, index) => <div className="ask-block" key={index}>
    <p>{block.text}</p>
    {block.citations.map(reference => {
      const item = byRef.get(reference)
      return item && <details key={reference} className="ask-evidence">
        <summary>[{reference}] {item.title} · {labels[item.kind]}{item.kind === 'source' && item.page !== null ? ` · 第 ${item.page} 页` : ''}</summary>
        <blockquote>{item.content}</blockquote>
        <button type="button" className="text-button" aria-label={`打开${labels[item.kind]}：${item.title}`} onClick={() => void open(item)}>打开{labels[item.kind]}：{item.title}</button>
        {resolutions[item.ref] && !['current_text_match', 'verified_original'].includes(resolutions[item.ref].status) && <small
          data-testid={`ask-resolve-${item.ref}`} data-status={resolutions[item.ref].status}>
          {resolutions[item.ref].status === 'unavailable'
            ? '资料已不在本次研究范围内，显示回答时的摘录快照。'
            : '当前原文与回答时已不同，显示回答时的摘录快照。'}
        </small>}
      </details>
    })}
  </div>)}</>
}

type ReportEvidence = {
  ref: number; kind: 'source' | 'note' | 'insight' | 'library' | 'web'
  title?: string; source_title?: string; source_id?: string
  url?: string; excerpt: string; hash: string
}
const evidenceLabels: Record<string, string> = { source: '资料', library: '资料', insight: '洞见', note: '笔记', web: '网页' }
type ReportRound = { round: number; query: string; gap: string; origin: string; provider: string; read: number; found: { title: string; url: string; readable: boolean }[] }
type DeepResearchReport = {
  id: string; question: string; budget: number; searches_used: number; rounds: ReportRound[]
  blocks: Block[]; evidence: ReportEvidence[]; unresolved: { kind: string; text: string }[]
  stop_reason: string; model: { connection_id?: string; chat_model?: string }
  candidates?: ReportCandidate[]
}
type ReportSummary = {
  id: string; question: string; status: string; budget: number; searches_used: number
  rounds: number; stop_reason: string; error?: string | null
}
type ReportCandidate = {
  id: string; round?: number | null; url: string; title: string; excerpt: string
  state: string; source_id?: string | null; full_text: boolean
}
const candidateStateLabels: Record<string, string> = {
  discovered: '未阅读', read: '已读全文', imported: '已入库', rejected: '已拒绝', unreadable: '无法阅读',
}
const reportStatusLabels: Record<string, string> = {
  completed: '已完成', running: '研究中…', interrupted: '已中断（未自动重试）', failed: '生成失败',
}
const stopLabels: Record<string, string> = {
  library_sufficient: '资料已足够回答，没有发起外网补证',
  gaps_resolved: '两轮补证后证据已补全',
  budget_exhausted: '检索预算用尽，仍有未解问题',
  rounds_exhausted: '两轮补证已用完，仍有未解问题',
  all_gaps_attempted: '所有未解方面都已检索过，仍未找到可支持的材料',
  no_hits: '补证没有找到新的可读材料，已停止',
  no_new_evidence: '补证没有找到新的可读材料，已停止',
  no_evidence: '没有找到可支持回答的材料',
}

/** G36: turn an Ask result's gaps into a bounded, evidence-numbered report. */
function DeepResearch({ notebooks, question, notebookIds, providerId, open, onClose }: {
  notebooks: Notebook[]; question: string; notebookIds: string[]; providerId?: string
  open: boolean; onClose: () => void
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
  const [reports, setReports] = useState<ReportSummary[]>([])
  const [listBusy, setListBusy] = useState(false)
  const [listError, setListError] = useState('')
  const [error, setError] = useState('')
  async function refresh() {
    if (!notebookId) return
    try {
      const data = await request<{ reports: ReportSummary[] }>('GET', `/api/notebooks/${notebookId}/research-reports`)
      setReports(data.reports)
    } catch { /* the list is secondary to the report flow */ }
  }
  useEffect(() => {
    if (!open || report || !notebookId) return
    let cancelled = false
    setReports([]); setListBusy(true); setListError('')
    request<{ reports: ReportSummary[] }>('GET', `/api/notebooks/${notebookId}/research-reports`)
      .then(data => { if (!cancelled) setReports(data.reports) })
      .catch(error => { if (!cancelled) { setListError(errorMessage(error)); setReports([]) } })
      .finally(() => { if (!cancelled) setListBusy(false) })
    return () => { cancelled = true }
  }, [open, notebookId, report])
  async function openReport(id: string) {
    setError('')
    try { setReport(await request<DeepResearchReport>('GET', `/api/research-reports/${id}`)) }
    catch (error) { setError(errorMessage(error)) }
  }
  async function act(run: (id: string) => Promise<DeepResearchReport>) {
    if (!report) return
    setError('')
    try { setReport(await run(report.id)) }
    catch (error) { setError(errorMessage(error)) }
  }
  async function run() {
    if (busy || !notebookId) return
    setBusy(true); setError('')
    try {
      setReport(await request<DeepResearchReport>('POST', `/api/notebooks/${notebookId}/research-reports`, {
        question, budget, ...(providerId ? { provider_id: providerId } : {}),
      }))
      void refresh()
    } catch (error) { setError(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <>
    {open && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="deep-research-heading">
        <header className="modal-heading"><div><h2 id="deep-research-heading">深入研究报告</h2><p>{question}</p></div>
          <button className="icon-button" aria-label="关闭研究报告" onClick={onClose}>×</button></header>
        <div className="modal-body">
          {!report && <>
            <label>归档笔记本<select value={notebookId} onChange={event => setNotebookId(event.target.value)}>
              {notebooks.map(book => <option key={book.id} value={book.id}>{book.name}</option>)}
            </select></label>
            <label>检索预算<select value={budget} onChange={event => setBudget(Number(event.target.value))}>
              <option value={1}>1 次检索</option><option value={2}>2 次检索</option><option value={3}>3 次检索</option>
            </select></label>
            <p className="form-hint">先用所选笔记本的资料汇总；每轮把一个未解问题当作下一次检索，最多两轮。检索得到的内容只在报告里留档，不会自动入库。</p>
            <button type="button" className="button primary" disabled={busy || !notebookId} onClick={() => void run()}>{busy ? '正在补证…' : '生成报告'}</button>
            {error && <p className="error-box" role="alert">{error}</p>}
            <section aria-label="历史报告">
              <h3>这本笔记本的报告</h3>
              {listBusy && <p>正在读取…</p>}
              {listError && <p className="error-box" role="alert">{listError}</p>}
              {!listBusy && !listError && reports.length === 0 && <p data-testid="report-empty">这本笔记本还没有研究报告。选好检索预算，生成第一份。</p>}
              {reports.length > 0 && <ul className="report-list">{reports.map(item => <li key={item.id} data-testid="report-entry" data-status={item.status}>
                <span>{item.question}</span>
                <small data-testid="report-status">{reportStatusLabels[item.status] ?? item.status}</small>
                {item.status === 'completed'
                  ? <button type="button" className="text-button" onClick={() => void openReport(item.id)}>打开报告</button>
                  : item.error ? <small className="form-hint"> {item.error}</small> : null}
              </li>)}</ul>}
            </section>
          </>}
          {report && <>
            <p><button type="button" className="text-button" onClick={() => setReport(null)}>返回报告列表</button></p>
            <p data-testid="report-stop" data-report-id={report.id}><strong>{stopLabels[report.stop_reason] ?? report.stop_reason}</strong>
              {` · 检索 ${report.searches_used}/${report.budget} 次`}{report.model.chat_model ? ` · ${report.model.chat_model}` : ''}</p>
            <section aria-label="补证轮次"><h3>补证轮次</h3>
              {report.rounds.length === 0 && <p>没有发起外网检索。</p>}
              {report.rounds.map(round => <div className="report-round" key={round.round}>
                <p><strong>第 {round.round} 轮</strong> {round.query}</p>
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
              <ul>{report.unresolved.map((gap, index) => <li key={index}><strong>{gap.kind === 'excluded' ? '范围之外' : '资料不足'}</strong> {gap.text}</li>)}</ul>
            </section>}
            <section aria-label="收件箱候选"><h3>研究收件箱候选</h3>
              <p className="form-hint">报告读到的网页已作为候选进入收件箱。候选里存的是报告摘录，不是网页全文；点“阅读页面”抓取全文后，批准才会把页面正文存成资料。</p>
              <p><button type="button" className="text-button" onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates`))}>把网页候选送入收件箱</button></p>
              {!report.candidates?.length && <p data-testid="report-no-candidates">这份报告没有可入库的网页候选。</p>}
              {!!report.candidates?.length && <ul className="report-candidates">
                {report.candidates.map(candidate => <li key={candidate.id} data-testid="report-candidate" data-state={candidate.state}>
                  <span>{candidate.title}</span>
                  <small data-testid="candidate-state">{candidateStateLabels[candidate.state] ?? candidate.state}{candidate.round ? ` · 第 ${candidate.round} 轮` : ''}</small>
                  {candidate.state === 'discovered' && <button type="button" className="text-button" aria-label={`阅读页面：${candidate.title}`} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates/${candidate.id}/read`))}>阅读页面</button>}
                  {candidate.state === 'read' && <button type="button" className="text-button" aria-label={`批准入库：${candidate.title}`} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates/${candidate.id}/approve`))}>批准入库</button>}
                  {['discovered', 'read'].includes(candidate.state) && <button type="button" className="text-button" aria-label={`拒绝：${candidate.title}`} onClick={() => void act(id => request<DeepResearchReport>('POST', `/api/research-reports/${id}/candidates/${candidate.id}/reject`))}>拒绝</button>}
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

function SaveAnswer({ id, notebooks, refusal, onSaved, onOpenNote }: { id: string; notebooks: Notebook[]; refusal: boolean; onSaved: () => void; onOpenNote: Targets['onOpenNote'] }) {
  const [ids, select] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<Note[]>([])
  const [error, setError] = useState('')
  async function save() {
    if (busy || ids.length === 0) return
    setBusy(true); setError(''); setSaved([])
    try { setSaved(await request<Note[]>('POST', `${base}/${id}/save`, { notebook_ids: ids })); onSaved() }
    catch (error) { setError(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <fieldset className="library-search-scope ask-save" disabled={busy}><legend>保存到笔记本</legend>
    <p className="form-hint">{refusal ? '将这次研究的依据不足说明保存为笔记。' : '将最终回答和引用快照保存为可编辑笔记。'}</p>
    <BookChoices notebooks={notebooks} ids={ids} onChange={select} />
    <button type="button" className="button primary" disabled={!ids.length} onClick={() => void save()}>保存结果</button>
    {error && <p className="error-box" role="alert">{error}</p>}
    {saved.length > 0 && <div role="status"><p>已保存到 {saved.length} 本笔记本</p>{saved.map(note => <button key={note.id} type="button" className="text-button" onClick={() => onOpenNote(note)}>
      查看「{notebooks.find(book => book.id === note.notebook_id)?.name || '已保存'}」中的笔记</button>)}</div>}
  </fieldset>
}
