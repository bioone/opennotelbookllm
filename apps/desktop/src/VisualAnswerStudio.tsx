import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, History, Image, RefreshCw } from 'lucide-react'
import { errorMessage, request } from './api'
import { EgressBlockedNotice } from './egress-policy'
import { useStudioTask } from './useStudioTask'
import { VisualImage } from './visual-answers/VisualImage'
import { VisualQuestionForm } from './visual-answers/VisualQuestionForm'
import { selectionLabel, type VisualAnswer, type VisualAnswerSummary, type VisualEvidence, type VisualQuestion, type VisualRegion } from './visual-answers/contracts'
import type { Provider, Source, SourceDetail } from './types'
import './visual-answers/studio.css'

type Props = {
  notebookId: string; source?: SourceDetail | Source; initialAnswerId?: string; initialPage?: number | null; providers: Provider[]; onChanged: () => void
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderOriginal: (evidence: VisualEvidence, onReturn: () => void) => ReactNode
}
const sameRegion = (a?: VisualRegion | null, b?: VisualRegion | null) => (!a && !b) ||
  (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)

function matchesAnswer(answer: VisualAnswer, image: VisualEvidence) {
  return answer.id === image.id && answer.source_id === image.source_id && answer.kind === image.kind &&
    (answer.page ?? null) === (image.page ?? null) && sameRegion(answer.region, image.region)
}

export function VisualAnswerStudio(props: Props) {
  const source = props.source && ('source' in props.source ? props.source.source : props.source)
  return <ScopedStudio key={`${props.notebookId}:${source?.id ?? ''}:${props.initialAnswerId ?? ''}`} {...props} />
}

function ScopedStudio({ notebookId, source: supplied, initialPage, initialAnswerId, providers, onChanged, renderEditor, renderOriginal }: Props) {
  const source = supplied && ('source' in supplied ? supplied.source : supplied)
  const visualKind = supplied && 'source' in supplied ? supplied.visual_kind : undefined
  const kind = source?.kind === 'pdf' ? 'pdf' : source?.image_mime || visualKind === 'image' ? 'image' : null
  const list = `/api/notebooks/${notebookId}/visual-answers`
  const bySource = source ? `/api/notebooks/${notebookId}/sources/${source.id}/visual-answers` : list
  const task = useStudioTask(notebookId)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<VisualAnswer | null>(null)
  const [history, setHistory] = useState<VisualAnswerSummary[]>([])
  const [historyError, setHistoryError] = useState('')
  const [listLoading, setListLoading] = useState(true)
  const [listVersion, setListVersion] = useState(0)
  const [evidence, setEvidence] = useState<VisualEvidence | null>(null)
  const [verified, setVerified] = useState<string | null>(null)
  const [original, setOriginal] = useState<VisualEvidence | null>(null)
  const [busy, setBusy] = useState<null | 'ask' | 'read' | 'evidence' | 'open'>(initialAnswerId ? 'read' : null)
  const [error, setError] = useState<unknown>(null)
  const [retry, setRetry] = useState(0)
  const alive = useRef(false)
  const gate = useRef(false)
  const openButton = useRef<HTMLButtonElement>(null)
  const returning = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    let live = true
    setListLoading(true); setHistoryError('')
    request<VisualAnswerSummary[]>('GET', bySource)
      .then(rows => { if (live) setHistory(rows) })
      .catch(cause => { if (live) setHistoryError(errorMessage(cause)) })
      .finally(() => { if (live) setListLoading(false) })
    return () => { live = false }
  }, [bySource, listVersion])
  useEffect(() => {
    if (!initialAnswerId) return
    let live = true
    setBusy('read'); setError(null)
    request<VisualAnswer>('GET', `${list}/${initialAnswerId}`)
      .then(data => { if (live) setAnswer(data) })
      .catch(cause => { if (live) setError(cause) })
      .finally(() => { if (live) setBusy(null) })
    return () => { live = false }
  }, [list, initialAnswerId, retry])
  useEffect(() => {
    if (!original && returning.current) {
      returning.current = false
      openButton.current?.focus({ preventScroll: true })
      openButton.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [original])

  async function run<T>(step: 'ask' | 'read' | 'evidence' | 'open', action: () => Promise<T>, success: (value: T) => void) {
    if (gate.current || busy) return
    gate.current = true; setBusy(step); setError(null)
    try {
      const data = await action()
      if (alive.current) success(data)
    } catch (cause) {
      if (alive.current) setError(cause)
    } finally {
      gate.current = false
      if (alive.current) setBusy(null)
    }
  }
  function showAnswer(data: VisualAnswer) {
    setAnswer(data); setEvidence(null); setVerified(null); setOriginal(null)
  }
  function send(input: VisualQuestion) {
    if (!source || !kind) return
    void run('ask', () => task.run<VisualAnswer>(bySource, input), data => {
      showAnswer(data); setQuestion(''); setListVersion(n => n + 1); onChanged()
    })
  }
  function readEvidence(open: boolean) {
    if (!answer) return
    void run(open ? 'open' : 'evidence', () => request<VisualEvidence>('GET', `${list}/${answer.id}/evidence`), data => {
      if (!matchesAnswer(answer, data)) throw new Error('证据与当前回答的来源或位置不一致。请重新读取回答。')
      if (open && (!evidence || verified !== evidence.sha256 || data.sha256 !== evidence.sha256 ||
          data.original_sha256 !== evidence.original_sha256 || data.width !== evidence.width || data.height !== evidence.height || data.mime_type !== evidence.mime_type)) {
        setVerified(null); setEvidence(data)
        throw new Error('原件核对结果已变化，请重新查看本条证据。')
      }
      setEvidence(data)
      if (open && data.open_current) setOriginal(data)
    })
  }
  function compose() { setAnswer(null); setEvidence(null); setVerified(null); setOriginal(null); setError(null) }
  if (original) return renderOriginal(original, () => { returning.current = true; setOriginal(null) })
  return renderEditor(<div className="modal-body va-studio">
    {error != null && <div role="alert" className="va-error"><p>{errorMessage(error)}</p>
      {!answer && initialAnswerId && <button type="button" className="text-button" disabled={!!busy} onClick={() => setRetry(n => n + 1)}>重新读取回答</button>}
    </div>}
    {task.controls}
    <EgressBlockedNotice error={error} />
    {busy === 'read' && <p role="status">正在读取保存的回答…</p>}
    {!answer && !initialAnswerId && source && kind && <VisualQuestionForm notebookId={notebookId} source={source} kind={kind}
      initialPage={initialPage} providers={providers} question={question} onQuestion={setQuestion} busy={!!busy} onSend={send} />}
    {!answer && !initialAnswerId && source && !kind && <p className="va-hint">请选择含原件的图片或 PDF 资料。</p>}
    {answer && <section className="va-answer" aria-label="视觉回答结果">
      <header><h3>{answer.question}</h3><p>{answer.source_title} · {selectionLabel(answer.kind, answer.page, answer.region)}</p></header>
      {answer.outcome === 'insufficient' && <strong className="va-insufficient">画面依据不足</strong>}
      <p className="va-answer-text">{answer.answer}</p>
      <div className="va-actions"><button type="button" className="button secondary" disabled={!!busy} onClick={() => readEvidence(false)}>
        <Image size={14} />查看视觉证据</button>
        {source && kind && !initialAnswerId && <button type="button" className="text-button" disabled={!!busy} onClick={compose}>返回提问</button>}</div>
    </section>}
    {evidence && <section className="va-evidence" aria-label="视觉证据"><h4>回答时的证据图</h4>
      <p>{evidence.source_title} · {selectionLabel(evidence.kind, evidence.page, evidence.region)} · {evidence.width} × {evidence.height} 像素</p>
      <VisualImage image={evidence} alt="回答时的证据图" onVerified={() => setVerified(evidence.sha256)} onError={() => setVerified(null)} />
      {evidence.open_current ? <button ref={openButton} type="button" className="button secondary" disabled={!!busy || verified !== evidence.sha256}
        onClick={() => readEvidence(true)}><ExternalLink size={14} />{evidence.kind === 'pdf' ? '打开当前 PDF 页' : '打开当前原图'}</button>
        : <p className="va-hint">原件或笔记本关联已变化，仍可查看回答时保存的画面。</p>}
    </section>}
    <section className="va-history" aria-label={source ? '本资料的视觉回答' : '本笔记本的视觉回答'}>
      <header><h4><History size={14} />{source ? '本资料的视觉回答' : '本笔记本的视觉回答'}</h4>
        <button type="button" className="text-button" disabled={!!busy || listLoading} onClick={() => setListVersion(n => n + 1)}><RefreshCw size={13} />刷新记录</button></header>
      {historyError && <p role="alert" className="va-error">{historyError}</p>}
      {!historyError && !history.length && <p className="va-hint">{listLoading ? '正在读取记录…' : '还没有保存的视觉回答。'}</p>}
      {history.map(item => <button type="button" className="va-history-row" key={item.id} aria-label={`查看回答 ${item.question}`}
        aria-pressed={item.id === answer?.id} disabled={!!busy} onClick={() => void run('read', () => request<VisualAnswer>('GET', `${list}/${item.id}`), showAnswer)}>
        <strong>{item.question}</strong><small>{item.source_title} · {item.kind === 'pdf' && item.page ? `第 ${item.page} 页` : '原始图片'}</small>
      </button>)}
    </section>
  </div>, !!busy && !task.running)
}
