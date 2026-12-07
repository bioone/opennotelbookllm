import { useEffect, useRef, useState, type FormEvent } from 'react'
import { errorMessage, nativeBridge, request } from './api'

type Speaker = { id: string; name: string; role: string; voice: string; style: string }
type Episode = {
  id: string; notebook_id: string; title: string; briefing: string; speaker_ids: string[]
  outline: string; status: string; has_audio?: boolean; created_at: string; updated_at: string
}

function PodcastPlayer({ clip }: { clip: Blob }) {
  const player = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    const audio = player.current
    if (!audio) return
    const url = URL.createObjectURL(clip)
    audio.src = url
    return () => {
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
    }
  }, [clip])
  return <audio autoPlay controls ref={player} />
}

export function PodcastStudio({ notebookId, notebookName }: { notebookId: string; notebookName: string }) {
  const [speakers, setSpeakers] = useState<Speaker[]>([])
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set(['speaker-host', 'speaker-researcher']))
  const [title, setTitle] = useState('')
  const [briefing, setBriefing] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingAudio, setPendingAudio] = useState<{id: string; synthesize: boolean} | null>(null)
  const [playing, setPlaying] = useState<{id: string; clip: Blob} | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    Promise.all([
      request<Speaker[]>('GET', '/api/podcasts/speakers'),
      request<Episode[]>('GET', `/api/notebooks/${notebookId}/podcasts`),
    ]).then(([cast, drafts]) => {
      if (!live) return
      setSpeakers(cast)
      setEpisodes(drafts)
    }).catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [notebookId])

  async function play(episode: Episode, synthesize: boolean) {
    setPendingAudio({id: episode.id, synthesize}); setError('')
    try {
      if (synthesize) {
        const voiced = await request<Episode>('POST', `/api/notebooks/${notebookId}/podcasts/${episode.id}/speak`, {})
        setEpisodes(current => current.map(item => item.id === voiced.id ? voiced : item))
      }
      const bytes = await nativeBridge().readPodcastAudio(episode.id)
      if (!bytes?.byteLength) throw new Error('未读到本地音频，可以重新合成。')
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      setPlaying({id: episode.id, clip: new Blob([copy.buffer], { type: 'audio/mpeg' })})
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPendingAudio(null) }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!title.trim() || !briefing.trim() || selected.size === 0 || busy) return
    setBusy(true); setError('')
    try {
      const created = await request<Episode>('POST', `/api/notebooks/${notebookId}/podcasts`, {
        title: title.trim(),
        briefing: briefing.trim(),
        speaker_ids: [...selected],
      })
      setEpisodes(current => [created, ...current])
      setTitle(''); setBriefing('')
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  return <div className="modal-body form">
    <p className="form-hint">为「{notebookName}」生成提纲，再按角色调用默认的 OpenAI 兼容语音接口合成一段 MP3。模型只看到你写下的简报和提纲。</p>
    <form onSubmit={submit}>
      <fieldset className="import-transformations">
        <legend>参与角色</legend>
        {speakers.map(speaker => <label className="check-label" key={speaker.id}>
          <input type="checkbox" checked={selected.has(speaker.id)} disabled={busy} onChange={event => setSelected(current => {
            const next = new Set(current)
            if (event.target.checked) next.add(speaker.id); else next.delete(speaker.id)
            return next
          })} />
          {speaker.name} · {speaker.role}
        </label>)}
      </fieldset>
      <label>节目标题<input required maxLength={200} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} placeholder="例如：这份资料里真正被验证的结论" /></label>
      <label>节目简报<textarea required rows={6} maxLength={20000} value={briefing} disabled={busy} onChange={event => setBriefing(event.target.value)} placeholder="粘贴希望播客讨论的事实、局限和还没回答的问题。" /></label>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="modal-actions"><span className="flex-spacer" /><button className="button primary" disabled={busy || !title.trim() || !briefing.trim() || selected.size === 0}>{busy ? '正在生成提纲…' : '生成提纲'}</button></div>
    </form>
    {episodes.map(episode => <article key={episode.id} className="template-entry">
      <div><h4>{episode.title}</h4><small>{episode.status === 'voiced' ? '音频已合成' : '提纲已生成'}</small></div>
      <pre className="rich-code-pre">{episode.outline}</pre>
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={Boolean(pendingAudio)} onClick={() => void play(episode, !episode.has_audio)}>{episode.has_audio ? '播放' : '合成并播放'}</button>
        {episode.has_audio && <button type="button" className="button secondary" disabled={Boolean(pendingAudio)} onClick={() => void play(episode, true)}>重新合成</button>}
        {pendingAudio?.id === episode.id && <span role="status">{pendingAudio.synthesize ? '正在合成…' : '正在读取音频…'}</span>}
        {playing?.id === episode.id && <PodcastPlayer clip={playing.clip} />}
      </div>
    </article>)}
  </div>
}
