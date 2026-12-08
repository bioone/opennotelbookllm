import { useEffect, useState } from 'react'
import { errorMessage, request } from './api'
import type { Source } from './types'

type Line = { prompt: string; answer: string; citation: string }
type Card = Line & { id: string; position: number; source_id: string | null; source_version_id: string | null; revision: number; mastery: string }
type Deck = { id: string; title: string; position: number; cards: Card[] }
const masteryLabel: Record<string, string> = { new: '未学习', review: '需复习', known: '已掌握' }
const emptyLines = (): Line[] => [
  { prompt: '', answer: '', citation: '' },
  { prompt: '', answer: '', citation: '' },
  { prompt: '', answer: '', citation: '' },
]

export function StudySession({ notebookId, sources, deckId, onChanged }: {
  notebookId: string
  sources: Source[]
  deckId?: string
  onChanged?: () => void
}) {
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '')
  const [title, setTitle] = useState('三张学习卡')
  const [lines, setLines] = useState<Line[]>(emptyLines)
  const [deck, setDeck] = useState<Deck | null>(null)
  const [draft, setDraft] = useState('')
  const [versionHash, setVersionHash] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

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

  const current = deck?.cards.find(card => card.position === deck.position) ?? null

  useEffect(() => {
    const versionId = current?.source_version_id
    if (!versionId) return
    let cancelled = false
    request<{ content_hash: string }>('GET', `/api/source-versions/${versionId}`).then(version => {
      if (!cancelled) setVersionHash(version.content_hash)
    }).catch(() => { if (!cancelled) setVersionHash('') })
    return () => { cancelled = true }
  }, [current?.source_version_id])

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
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function apply(path: string, body: unknown, nextDraft?: string) {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const updated = await request<Deck>('PATCH', path, body)
      setDeck(updated)
      const shown = updated.cards.find(card => card.position === updated.position)
      setDraft(nextDraft ?? shown?.answer ?? '')
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  if (!deck) return <div className="artifact-editor">
    <label>标题<input aria-label="卡片组标题" value={title} onChange={event => setTitle(event.target.value)} /></label>
    <label>资料<select aria-label="卡片资料" value={sourceId} onChange={event => setSourceId(event.target.value)}>{sources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}</select></label>
    {lines.map((line, index) => <section key={index}>
      <h3>第 {index + 1} 张</h3>
      <label>问题<input aria-label={`第 ${index + 1} 张问题`} value={line.prompt} onChange={event => editLine(index, 'prompt', event.target.value)} /></label>
      <label>答案<input aria-label={`第 ${index + 1} 张答案`} value={line.answer} onChange={event => editLine(index, 'answer', event.target.value)} /></label>
      <label>引文<input aria-label={`第 ${index + 1} 张引文`} value={line.citation} onChange={event => editLine(index, 'citation', event.target.value)} /></label>
    </section>)}
    {error && <p className="task-center-error" role="alert">{error}</p>}
    <button className="button primary" type="button" disabled={busy || !sourceId} onClick={() => void saveDeck()}>保存三张卡</button>
  </div>

  return <div className="artifact-editor">
    <p>{deck.title} · 第 {deck.position} 张 / {deck.cards.length}</p>
    {current && <>
      <h3>{current.prompt}</h3>
      <p><small>引文</small> {current.citation}</p>
      <p><small>熟练度</small> {masteryLabel[current.mastery] ?? current.mastery} · 卡片第 {current.revision} 版{versionHash && <> · 资料版本 {versionHash.slice(0, 12)}</>}</p>
      <label>答案<input aria-label="当前答案" value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <div className="artifact-actions">
        <button className="button secondary" type="button" disabled={busy || deck.position <= 1} onClick={() => void apply(`/api/learning-decks/${deck.id}`, { position: deck.position - 1 })}>上一张</button>
        <button className="button secondary" type="button" disabled={busy || deck.position >= deck.cards.length} onClick={() => void apply(`/api/learning-decks/${deck.id}`, { position: deck.position + 1 })}>下一张</button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void apply(`/api/learning-decks/${deck.id}/cards/${current.id}`, { mastery: 'review' }, draft)}>标记需复习</button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void apply(`/api/learning-decks/${deck.id}/cards/${current.id}`, { mastery: 'known' }, draft)}>标为已掌握</button>
        <button className="button primary" type="button" disabled={busy} onClick={() => void apply(`/api/learning-decks/${deck.id}/cards/${current.id}`, { answer: draft }, draft)}>保存答案</button>
      </div>
    </>}
    {error && <p className="task-center-error" role="alert">{error}</p>}
  </div>
}
