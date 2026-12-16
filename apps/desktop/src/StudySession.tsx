import { useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'
import { jobStatus } from './job-status'
import type { StudioPreset } from './StudioGenerationInputs'
import type { Job, Source } from './types'

type Line = { prompt: string; answer: string; citation: string }
type Card = Line & { id: string; position: number; source_id: string | null; source_version_id: string | null; revision: number; mastery: string }
type Deck = { id: string; title: string; position: number; cards: Card[] }
type ReviewEvent = { id: string; card_revision: number; grade: string; at_ms: number }
type CardRevision = { revision: number; prompt: string; answer: string; citation: string | null }
const gradeLabel: Record<string, string> = { known: '记住了', again: '还没记住', review: '需复习' }
const masteryLabel: Record<string, string> = { new: '未学习', review: '需复习', known: '已掌握' }
const emptyLines = (): Line[] => [
  { prompt: '', answer: '', citation: '' },
  { prompt: '', answer: '', citation: '' },
  { prompt: '', answer: '', citation: '' },
]

export function StudySession({ notebookId, sources, deckId, preset, onChanged, onCreated, onLockChange }: {
  notebookId: string
  sources: Source[]
  deckId?: string
  preset?: StudioPreset
  onChanged?: () => void
  onCreated?: (id: string) => void
  onLockChange?: (locked: boolean) => void
}) {
  const initialSourceId = sources.find(source => preset?.sourceIds.includes(source.id))?.id ?? sources[0]?.id ?? ''
  const initialTitle = preset?.title ?? '三张学习卡'
  const [sourceId, setSourceId] = useState(initialSourceId)
  const [title, setTitle] = useState(initialTitle)
  const [lines, setLines] = useState<Line[]>(emptyLines)
  const [deck, setDeck] = useState<Deck | null>(null)
  const [draft, setDraft] = useState('')
  const [sourceVersion, setSourceVersion] = useState<{ id: string; hash: string }>()
  const [busy, setBusy] = useState(false)
  const [practice, setPractice] = useState(false)
  const [revealed, setRevealed] = useState(false)
  // R4-T14: an optional, local-only self-explanation written before the reveal.
  // It is never uploaded and never becomes evidence; it only makes the learner
  // produce an explanation before checking the card.
  const [selfExplanation, setSelfExplanation] = useState('')
  const [grading, setGrading] = useState(false)
  const [history, setHistory] = useState<ReviewEvent[]>([])
  const [historyVersion, setHistoryVersion] = useState(0)
  const [viewedRevision, setViewedRevision] = useState<CardRevision | null>(null)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'manual' | 'generate'>('manual')
  const [sourceLength, setSourceLength] = useState<number | null>(null)
  const [rangeStart, setRangeStart] = useState('')
  const [rangeEnd, setRangeEnd] = useState('')
  const [progress, setProgress] = useState('')
  const [notice, setNotice] = useState('')
  const pollEpoch = useRef(0)

  useEffect(() => {
    if (!deckId) return
    let cancelled = false
    setBusy(true)
    request<Deck>('GET', `/api/learning-decks/${deckId}`).then(loaded => {
      if (cancelled) return
      setDeck(loaded)
      const current = loaded.cards.find(card => card.position === loaded.position)
      setDraft(current?.answer ?? '')
    }).catch(cause => { if (!cancelled) setError(errorMessage(cause)) }).finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [deckId])

  // Generation counts the source in Unicode characters, exactly like the API
  // range contract, and defaults to the full text when the inputs stay empty.
  useEffect(() => {
    if (mode !== 'generate' || !sourceId) { setSourceLength(null); return }
    let cancelled = false
    setSourceLength(null)
    request<{ content: string }>('GET', `/api/sources/${sourceId}`).then(detail => {
      if (!cancelled) setSourceLength(Array.from(detail.content).length)
    }).catch(cause => { if (!cancelled) setError(errorMessage(cause)) })
    return () => { cancelled = true }
  }, [mode, sourceId])

  // Leaving the session stops the local poll; the server job keeps running and
  // stays discoverable in the task center.
  useEffect(() => () => { pollEpoch.current++ }, [])

  const current = deck?.cards.find(card => card.position === deck.position) ?? null
  const answerDirty = !!current && current.answer !== draft
  const creationDirty = !deck && !deckId && (title !== initialTitle || sourceId !== initialSourceId ||
    lines.some(line => line.prompt || line.answer || line.citation))
  const locked = busy || answerDirty || creationDirty
  const versionHash = sourceVersion?.id === current?.source_version_id ? sourceVersion?.hash : undefined

  useEffect(() => { onLockChange?.(locked) }, [locked, onLockChange])

  useEffect(() => {
    const versionId = current?.source_version_id
    if (!versionId) return
    let cancelled = false
    request<{ content_hash: string }>('GET', `/api/source-versions/${versionId}`).then(version => {
      if (!cancelled) setSourceVersion({ id: versionId, hash: version.content_hash })
    }).catch(() => { if (!cancelled) setSourceVersion(undefined) })
    return () => { cancelled = true }
  }, [current?.source_version_id])

  // The card's own grading history: which revision was rated, when, and what
  // that revision said. Read-only, served by the same events the grading
  // writes; a stale revision can be inspected here but never re-graded.
  const currentCardId = current?.id
  const currentCardRevision = current?.revision
  useEffect(() => {
    if (!currentCardId) { setHistory([]); setViewedRevision(null); return }
    let cancelled = false
    setViewedRevision(null)
    request<{ events: ReviewEvent[] }>('GET', `/api/learning-cards/${currentCardId}/review-events`)
      .then(value => { if (!cancelled) setHistory(value.events ?? []) })
      .catch(() => { if (!cancelled) setHistory([]) })
    return () => { cancelled = true }
  }, [currentCardId, currentCardRevision, historyVersion])

  async function viewRevision(revision: number) {
    if (!currentCardId) return
    setError('')
    try {
      setViewedRevision(await request<CardRevision>('GET', `/api/learning-cards/${currentCardId}/revisions/${revision}`))
    } catch (cause) { setError(errorMessage(cause)) }
  }

  function editLine(index: number, field: keyof Line, value: string) {
    setLines(currentLines => currentLines.map((line, position) => position === index ? { ...line, [field]: value } : line))
  }

  async function saveDeck() {
    setBusy(true); setError('')
    try {
      const created = await request<Deck>('POST', `/api/notebooks/${notebookId}/learning-decks`, {
        title,
        cards: lines.map(line => ({ ...line, source_id: sourceId })),
      })
      setDeck(created)
      setDraft(created.cards[0]?.answer ?? '')
      onChanged?.()
      onCreated?.(created.id)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  function rangeValue(raw: string, fallback: number) {
    const value = Number.parseInt(raw, 10)
    return raw.trim() === '' || !Number.isFinite(value) ? fallback : value
  }

  /// Chapter generation is a metered background Studio job: admit it, follow
  /// the durable receipt, then open the deck the published ticket names.
  async function generateDeck() {
    if (sourceLength === null) return
    const epoch = ++pollEpoch.current
    setBusy(true); setError(''); setNotice(''); setProgress('正在提交生成任务…')
    try {
      const receipt = await request<{ job_id: string }>('POST', `/api/notebooks/${notebookId}/learning-decks`, {
        title, background: true, client_request_id: crypto.randomUUID(),
        generate: { source_id: sourceId, start_char: rangeValue(rangeStart, 0), end_char: rangeValue(rangeEnd, sourceLength) },
      })
      let job = await request<Job>('GET', `/api/jobs/${receipt.job_id}`)
      for (let attempt = 0; attempt < 120 && epoch === pollEpoch.current && (job.status === 'queued' || job.status === 'running'); attempt++) {
        setProgress(jobStatus(job))
        await new Promise(resolve => setTimeout(resolve, 800))
        if (epoch !== pollEpoch.current) return
        job = await request<Job>('GET', `/api/jobs/${receipt.job_id}`)
      }
      if (epoch !== pollEpoch.current) return
      if (job.status !== 'completed') {
        setError(job.error || (job.status === 'cancelled' ? '生成已取消，可在任务中心核对。' : '生成仍未完成，可在任务中心继续核对。'))
        return
      }
      const ref = job.result?.result_ref
      if (ref?.kind !== 'learning_deck' || !ref.id) { setError('任务已完成，但没有可打开的学习卡组。'); return }
      const loaded = await request<Deck>('GET', `/api/learning-decks/${ref.id}`)
      if (epoch !== pollEpoch.current) return
      setDeck(loaded)
      setDraft(loaded.cards.find(card => card.position === loaded.position)?.answer ?? '')
      onChanged?.()
      onCreated?.(loaded.id)
    } catch (cause) {
      if (epoch === pollEpoch.current) setError(errorMessage(cause))
    } finally {
      if (epoch === pollEpoch.current) { setBusy(false); setProgress('') }
    }
  }

  function stopWaiting() {
    pollEpoch.current++
    setBusy(false); setProgress('')
    setNotice('已停止等待；任务仍在后台运行，可稍后在任务中心打开卡组。')
  }

  async function apply(path: string, body: unknown, nextDraft?: string) {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const updated = await request<Deck>('PATCH', path, body)
      setDeck(updated)
      const shown = updated.cards.find(card => card.position === updated.position)
      setDraft(nextDraft ?? shown?.answer ?? '')
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /// Practice grading is separate from editing: one idempotent event per
  /// action, then the deck advances to the next card.
  async function gradeCard(grade: 'again' | 'known') {
    if (!deck || !current || grading) return
    setGrading(true); setError('')
    try {
      await request('POST', `/api/learning-cards/${current.id}/review-events`, { grade, request_id: crypto.randomUUID(), card_revision: current.revision })
      const next = deck.position < deck.cards.length ? deck.position + 1 : deck.position
      const updated = next !== deck.position
        ? await request<Deck>('PATCH', `/api/learning-decks/${deck.id}`, { position: next })
        : await request<Deck>('GET', `/api/learning-decks/${deck.id}`)
      setDeck(updated)
      const shown = updated.cards.find(card => card.position === updated.position)
      setDraft(shown?.answer ?? '')
      setRevealed(false)
      setSelfExplanation('')
      setHistoryVersion(value => value + 1)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setGrading(false) }
  }

  if (!deck && deckId) return <div className="artifact-editor">
    {error ? <p className="task-center-error" role="alert">{error}</p> : <p className="muted" role="status">正在读取学习卡片…</p>}
  </div>

  if (!deck) return <div className="artifact-editor">
    <fieldset className="study-mode">
      <legend>创建方式</legend>
      <label><input type="radio" name="study-mode" checked={mode === 'manual'} disabled={busy}
        onChange={() => { setMode('manual'); setError(''); setNotice('') }} />手工三张卡</label>
      <label><input type="radio" name="study-mode" checked={mode === 'generate'} disabled={busy}
        onChange={() => { setMode('generate'); setError(''); setNotice('') }} />从资料生成</label>
    </fieldset>
    <label>标题<input aria-label="卡片组标题" value={title} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>
    <label>资料<select aria-label="卡片资料" value={sourceId} disabled={busy} onChange={event => setSourceId(event.target.value)}>{sources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}</select></label>
    {mode === 'manual' ? lines.map((line, index) => <section key={index}>
      <h3>第 {index + 1} 张</h3>
      <label>问题<input aria-label={`第 ${index + 1} 张问题`} value={line.prompt} disabled={busy} onChange={event => editLine(index, 'prompt', event.target.value)} /></label>
      <label>答案<input aria-label={`第 ${index + 1} 张答案`} value={line.answer} disabled={busy} onChange={event => editLine(index, 'answer', event.target.value)} /></label>
      <label>引文<input aria-label={`第 ${index + 1} 张引文`} value={line.citation} disabled={busy} onChange={event => editLine(index, 'citation', event.target.value)} /></label>
    </section>) : <fieldset className="study-range">
      <legend>章节范围</legend>
      <p className="form-hint" role="status">{sourceLength === null ? '正在读取资料长度…' : `资料共 ${sourceLength} 字；起始和结束留空表示全文或到结尾。`}</p>
      <label>起始位置<input aria-label="起始位置" type="number" min={0} max={sourceLength ?? undefined} placeholder="留空表示全文" value={rangeStart} disabled={busy} onChange={event => setRangeStart(event.target.value)} /></label>
      <label>结束位置<input aria-label="结束位置" type="number" min={0} max={sourceLength ?? undefined} placeholder="留空表示到结尾" value={rangeEnd} disabled={busy} onChange={event => setRangeEnd(event.target.value)} /></label>
      <small>生成会占用本笔记本一次请求额度；范围越界会由服务端拒绝。</small>
    </fieldset>}
    {progress && <p className="form-hint" role="status">正在生成学习卡组：{progress}</p>}
    {notice && <p className="form-hint" role="status">{notice}</p>}
    {error && <p className="task-center-error" role="alert">{error}</p>}
    <div className="artifact-actions">
      {creationDirty && <button className="text-button" type="button" disabled={busy} onClick={() => {
        setTitle(initialTitle); setSourceId(initialSourceId); setLines(emptyLines()); setRangeStart(''); setRangeEnd(''); setError(''); setNotice('')
      }}>撤销卡片草稿</button>}
      {mode === 'manual'
        ? <button className="button primary" type="button" disabled={busy || !sourceId} onClick={() => void saveDeck()}>保存三张卡</button>
        : <>
          {busy && <button className="text-button" type="button" onClick={stopWaiting}>停止等待</button>}
          <button className="button primary" type="button" disabled={busy || !sourceId || sourceLength === null} onClick={() => void generateDeck()}>生成三张卡</button>
        </>}
    </div>
  </div>

  return <div className="artifact-editor">
    <p>{deck.title} · 第 {deck.position} 张 / {deck.cards.length}{practice ? ' · 翻面练习' : ''}</p>
    {current && (practice ? <>
      <h3>{current.prompt}</h3>
      {!revealed && <label>先写下你的解释（可选，仅本地草稿，不上传、不保存）
        <textarea aria-label="翻面前的解释草稿" rows={2} disabled={grading} value={selfExplanation}
          placeholder="先用自己的话说明为什么，再翻面核对。" onChange={event => setSelfExplanation(event.target.value)} />
      </label>}
      <button className="button primary" type="button" aria-expanded={revealed} aria-controls="flashcard-answer"
        disabled={grading} onClick={() => setRevealed(value => !value)}>{revealed ? '收起答案' : '翻面'}</button>
      {revealed && <div id="flashcard-answer" role="region" aria-label="卡片答案">
        <p>{current.answer}</p>
        <p><small>引文</small> {current.citation}</p>
        <p className="form-hint" role="status">已翻面：这次“记住了”只作为复习自评，不构成独立通过证据，也不会提升学习目标状态。</p>
        <div className="artifact-actions">
          <button className="button secondary" type="button" disabled={grading} onClick={() => void gradeCard('again')}>还没记住</button>
          <button className="button secondary" type="button" disabled={grading} onClick={() => void gradeCard('known')}>记住了（翻面后自评）</button>
        </div>
      </div>}
      <div className="artifact-actions">
        <button className="text-button" type="button" disabled={grading} onClick={() => { setPractice(false); setRevealed(false); setSelfExplanation('') }}>退出练习</button>
      </div>
    </> : <>
      <h3>{current.prompt}</h3>
      <p><small>引文</small> {current.citation}</p>
      <p><small>熟练度</small> {masteryLabel[current.mastery] ?? current.mastery} · 卡片第 {current.revision} 版{versionHash && <> · 资料版本 {versionHash.slice(0, 12)}</>}</p>
      {history.length > 0 && <details className="card-history">
        <summary>评分历史（{history.length} 次）</summary>
        <ul>
          {history.map(event => <li key={event.id}>
            <span className="muted">{new Date(event.at_ms).toLocaleString('zh-CN')}</span>
            <span>{gradeLabel[event.grade] ?? event.grade} · 卡片第 {event.card_revision} 版</span>
            <button type="button" className="text-button small-text" onClick={() => void viewRevision(event.card_revision)}>查看该版本</button>
          </li>)}
        </ul>
        {viewedRevision && <div className="card-revision-detail">
          <strong>{viewedRevision.prompt}</strong>
          <p>{viewedRevision.answer}</p>
          {viewedRevision.citation && <p><small>引文</small> {viewedRevision.citation}</p>}
        </div>}
      </details>}
      <label>答案<input aria-label="当前答案" value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} /></label>
      <div className="artifact-actions">
        <button className="button secondary" type="button" disabled={busy || answerDirty || deck.position <= 1} onClick={() => void apply(`/api/learning-decks/${deck.id}`, { position: deck.position - 1 })}>上一张</button>
        <button className="button secondary" type="button" disabled={busy || answerDirty || deck.position >= deck.cards.length} onClick={() => void apply(`/api/learning-decks/${deck.id}`, { position: deck.position + 1 })}>下一张</button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void apply(`/api/learning-decks/${deck.id}/cards/${current.id}`, { mastery: 'review' }, draft)}>标记需复习</button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void apply(`/api/learning-decks/${deck.id}/cards/${current.id}`, { mastery: 'known' }, draft)}>标为已掌握</button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => { setPractice(true); setRevealed(false); setSelfExplanation('') }}>开始翻面练习</button>
        {answerDirty && <button className="text-button" type="button" disabled={busy} onClick={() => {
          setDraft(current.answer); setError('')
        }}>撤销未保存的修改</button>}
        <button className="button primary" type="button" disabled={busy || !answerDirty} onClick={() => void apply(`/api/learning-decks/${deck.id}/cards/${current.id}`, { answer: draft })}>保存答案</button>
      </div>
    </>)}
    {error && <p className="task-center-error" role="alert">{error}</p>}
  </div>
}
