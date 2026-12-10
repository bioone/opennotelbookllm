import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import { EgressBlockedNotice } from './egress-policy'
import { LivePreview, canStopTurn, reconcileTurn, useLiveTurn } from './LiveChat'
import { AnswerOutcomeNotice, committedAnswer } from './AnswerOutcomeNotice'
import { SaveSourceTurn, SourceChatEvidence } from './SourceChatEvidence'
import type { EpubChapter, Note, Provider, SourceChatCitation, SourceChatSession, SourceChatTurn, SourceDetail, StoredAnswerOutcome } from './types'

type Props = {
  notebookId: string
  sourceId: string
  chapter?: { chapter: EpubChapter; versionId: string }
  providers: Provider[]
  /// G21 polish: a question handed over from the source guide's suggestions.
  /// The nonce makes every click a new handoff, so re-clicking the same
  /// suggestion fills the field again after it was cleared.
  initialQuestion?: { text: string; nonce: number }
  renderAnswer: (turn: SourceChatTurn, open: (citation: SourceChatCitation) => void) => ReactNode
  openOriginal: (citation: SourceChatCitation, detail: SourceDetail, offset: number) => void
  onNoteSaved: (note: Note) => void
}

export function SourceChat({ notebookId, sourceId, chapter, providers, initialQuestion, renderAnswer, openOriginal, onNoteSaved }: Props) {
  const url = `/api/notebooks/${notebookId}/sources/${sourceId}/chat/sessions`
  const [sessions, setSessions] = useState<SourceChatSession[] | null>(null)
  const [selected, setSelected] = useState('')
  const [history, setHistory] = useState<{ id: string; turns: SourceChatTurn[] } | null>(null)
  const [question, setQuestion] = useState('')
  useEffect(() => {
    if (initialQuestion) setQuestion(initialQuestion.text)
  }, [initialQuestion])
  const live = useLiveTurn(chapter ? JSON.stringify([url, chapter.versionId, chapter.chapter.ordinal]) : url)
  const pending = live.turn
  const [busy, setBusy] = useState(false)
  const operation = useRef(false)
  const thread = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  const [load, setLoad] = useState(0)
  const [rename, setRename] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [nextProvider, setNextProvider] = useState('')
  const [citation, setCitation] = useState<SourceChatCitation | null>(null)
  const session = sessions?.find(item => item.id === selected)
  const turns = history?.id === selected ? history.turns : null

  useEffect(() => {
    let ignore = false
    request<SourceChatSession[]>('GET', url).then(items => {
      if (ignore) return
      setSessions(items)
      setSelected(current => items.some(item => item.id === current) ? current : items[0]?.id ?? '')
    }).catch(e => { if (!ignore) setError(errorMessage(e)) })
    return () => { ignore = true }
  }, [url, load])

  useEffect(() => {
    if (!selected) return
    let ignore = false
    request<{ turns: SourceChatTurn[] }>('GET', `${url}/${selected}`).then(detail => {
      if (!ignore) setHistory(current => current?.id === selected && current.turns.length > detail.turns.length
        ? current : { id: selected, turns: detail.turns })
    }).catch(e => { if (!ignore) setError(errorMessage(e)) })
    return () => { ignore = true }
  }, [url, selected, load])

  useEffect(() => {
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight
  }, [turns, pending])

  function switchTo(id: string) {
    setSelected(id)
    setHistory(null)
    setQuestion(''); setError(''); setRename(null); setConfirm(false); setCitation(null)
  }

  async function run(work: () => Promise<void>) {
    if (operation.current) return
    operation.current = true; setBusy(true); setError('')
    try { await work() }
    catch (e) { setError(errorMessage(e)) }
    finally { operation.current = false; setBusy(false) }
  }

  async function create(title?: string, current: () => boolean = () => true) {
    const added = await request<SourceChatSession>('POST', url, { ...(title ? { title } : {}), provider_id: nextProvider || null })
    if (!current()) return added
    setSessions(current => [added, ...(current ?? [])])
    switchTo(added.id)
    setHistory({ id: added.id, turns: [] })
    return added
  }

  function update(change: { title?: string; provider_id?: string | null }) {
    return run(async () => {
      if (!session) return
      const saved = await request<SourceChatSession>('PATCH', `${url}/${session.id}`, change)
      setSessions(current => current?.map(item => item.id === saved.id ? saved : item) ?? null)
      setRename(null)
    })
  }

  function remove() {
    return run(async () => {
      if (!session || !sessions) return
      await request('DELETE', `${url}/${session.id}`)
      const remaining = sessions.filter(item => item.id !== session.id)
      setSessions(remaining)
      switchTo(remaining[0]?.id ?? '')
    })
  }

  async function send(event: FormEvent) {
    event.preventDefault()
    const message = question.trim()
    if (!message || !sessions || (session && !turns)) return
    await run(() => live.run(message, async turnRun => {
      // Keep the question editable on failure, including a failed first turn.
      const target = session ?? await create(Array.from(message).slice(0, 30).join('').trim(), turnRun.current)
      if (!turnRun.current()) return
      setQuestion(message)
      try {
        const result = await turnRun.send<{ turn: SourceChatTurn; outcome?: StoredAnswerOutcome }>(`${url}/${target.id}/messages/stream`,
          { message, ...(chapter && { chapter_ordinal: chapter.chapter.ordinal, chapter_version_id: chapter.versionId }) })
        if (!turnRun.current()) return
        const turn = result.turn.answer_outcome == null && result.outcome
          ? { ...result.turn, answer_outcome: result.outcome } : result.turn
        setHistory(current => {
          const existing = current?.id === target.id ? current.turns : []
          return { id: target.id, turns: existing.some(item => item.id === turn.id) ? existing : [...existing, turn] }
        })
        setQuestion('')
      } catch (error) {
        if (!turnRun.current()) return
        const recovered = await reconcileTurn(turnRun.id, async () => (await request<{ turns: SourceChatTurn[] }>('GET', `${url}/${target.id}`)).turns, error)
        if (!turnRun.current()) return
        if (recovered.rows) setHistory({ id: target.id, turns: recovered.rows })
        if (recovered.saved) setQuestion('')
        setError(recovered.notice)
      }
    }))
  }

  return <section className="source-chat-panel" aria-label="单资料对话">
    {chapter
      ? <section className="form-hint" aria-label="本章提问范围"><strong>本章提问范围</strong> · {chapter.chapter.title}</section>
      : <p className="form-hint">只使用这份资料的原文和洞见，不读取笔记本聊天或其他资料。</p>}
    <div className="source-chat-tools">
      {sessions && sessions.length > 0 && <label>资料会话<select aria-label="资料会话" value={selected} disabled={busy} onChange={e => switchTo(e.target.value)}>
        {sessions.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>}
      <label>资料对话模型<select aria-label="资料对话模型" value={session ? session.provider_id ?? '' : nextProvider} disabled={busy || !sessions}
        onChange={e => session ? void update({ provider_id: e.target.value || null }) : setNextProvider(e.target.value)}>
        <option value="">默认模型</option>
        {providers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.chat_model}</option>)}
      </select></label>
      <button type="button" className="button secondary" disabled={busy || !sessions} onClick={() => void run(async () => { await create() })}>新建资料会话</button>
      {session && <>
        <button type="button" className="button secondary" disabled={busy} onClick={() => { setRename(session.title); setConfirm(false) }}>重命名资料会话</button>
        <button type="button" className="text-button danger" disabled={busy} onClick={() => { setConfirm(true); setRename(null) }}>删除资料会话</button>
      </>}
    </div>
    {rename !== null && <form className="source-chat-tools" onSubmit={event => { event.preventDefault(); if (rename.trim()) void update({ title: rename.trim() }) }}>
      <label>资料会话名称<input aria-label="资料会话名称" maxLength={500} value={rename} onChange={e => setRename(e.target.value)} disabled={busy} /></label>
      <button className="button primary" disabled={busy || !rename.trim()}>保存会话名称</button>
      <button type="button" className="button secondary" onClick={() => setRename(null)} disabled={busy}>取消重命名</button>
    </form>}
    {confirm && <div className="source-chat-tools"><p>删除后不能恢复这段资料会话。</p>
      <button type="button" className="button secondary" onClick={() => setConfirm(false)} disabled={busy}>取消删除</button>
      <button type="button" className="text-button danger" onClick={() => void remove()} disabled={busy}>确认删除资料会话</button>
    </div>}
    {error && <p className="error-box" role="alert">{error} <button type="button" className="text-button" disabled={busy} onClick={() => { setError(''); setLoad(n => n + 1) }}>重新读取会话</button></p>}
    <EgressBlockedNotice error={error} />
    <div className="source-chat-thread" ref={thread} aria-label="资料问答记录">
      {!sessions || (session && !turns) ? !error && <p className="form-hint" role="status">正在读取资料会话…</p>
        : !turns?.length && !pending && <p className="form-hint">{session ? '这段会话还没有问答。' : '还没有资料会话，发送问题即可开始。'}</p>}
      {turns?.map(turn => <article key={turn.id} className="source-chat-turn" data-turn-id={turn.id}>
        {turn.epub_chapter && <p className="form-hint">本轮提问章节 · {turn.epub_chapter.title}</p>}
        <p className="source-chat-question"><strong>你</strong> {turn.question}</p>
        {renderAnswer({ ...turn, answer: committedAnswer(turn.answer, turn.citations.length, turn.answer_outcome) }, setCitation)}
        <AnswerOutcomeNotice outcome={turn.answer_outcome} content={turn.answer} references={turn.citations.length}
          scope={turn.epub_chapter ? `章节 · ${turn.epub_chapter.title}` : '当前资料'} />
        {turn.context_truncated && <p className="form-hint">上下文已按模型预算截断。</p>}
        {turn.citations.length > 0 && <div className="citation-list">{turn.citations.map(item => {
          const title = item.kind === 'insight' ? item.insight_title
            : item.epub_chapter ? `${item.source_title} · ${item.epub_chapter.title}` : item.source_title
          return <button type="button" key={item.label} className="citation-chip" aria-label={`打开证据 ${item.label}：${title}`}
            onClick={() => setCitation(item)}><span>{item.label}</span>{title}</button>
        })}</div>}
        <SaveSourceTurn path={`${url}/${selected}/messages/${turn.id}/save-as-note`} onSaved={onNoteSaved} />
      </article>)}
      {pending && <article className="source-chat-turn"><p className="source-chat-question"><strong>你</strong> {pending.question}</p><LivePreview turn={pending} /></article>}
    </div>
    {citation && <SourceChatEvidence key={`${citation.kind}:${citation.label}:${citation.content_hash}`} notebookId={notebookId}
      sourceId={sourceId} citation={citation} onOpen={openOriginal} onClose={() => setCitation(null)} />}
    <form className="source-chat-composer form" onSubmit={send}>
      <label>{chapter ? '向本章提问' : '向这份资料提问'}<textarea aria-label={chapter ? '向本章提问' : '向这份资料提问'} rows={2} maxLength={20_000} value={question}
        disabled={busy || !sessions || Boolean(session && !turns)} onChange={e => setQuestion(e.target.value)}
        onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }} /></label>
      <button className="button primary" disabled={busy || !question.trim() || !sessions || Boolean(session && !turns)}>{chapter ? '发送本章问题' : '发送资料问题'}</button>
      {pending && <button type="button" className="button secondary" disabled={!canStopTurn(pending)} onClick={live.stop}>停止回答</button>}
    </form>
  </section>
}
