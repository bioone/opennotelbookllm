import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { errorMessage, nativeBridge, request } from './api'
import { EgressBlockedNotice } from './egress-policy'
import { advanceJob, isPendingJob } from './job-status'
import type { Job } from './types'

type Speaker = { id: string; name: string; role: string; voice: string; style: string }
type Episode = {
  id: string; notebook_id: string; title: string; briefing: string; speaker_ids: string[]
  outline: string; status: string; has_audio?: boolean; created_at: string; updated_at: string
  speech_job: Job | null
  lines?: { speaker_id: string; text: string; evidence: string; evidence_id: string }[]
}

function mergeEpisodes(current: Episode[], latest: Episode[]) {
  const existing = new Map(current.map(episode => [episode.id, episode]))
  return latest.map(episode => {
    const old = existing.get(episode.id)
    const job = advanceJob(old?.speech_job ?? undefined, episode.speech_job ?? undefined)
    return old && job && job === old.speech_job ? old : episode
  })
}

type InterruptReply = {
  answer: string
  evidence_excerpt: string
  resume_position_ms: number
}

function PodcastPlayer({ clip, notebookId, episodeId }: { clip: Blob; notebookId: string; episodeId: string }) {
  const player = useRef<HTMLAudioElement>(null)
  const [question, setQuestion] = useState('')
  const [interrupt, setInterrupt] = useState<InterruptReply | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const base = `/api/notebooks/${notebookId}/podcasts/${episodeId}/playback`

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

  useEffect(() => {
    let live = true
    request<{ position_ms: number; status: string }>('GET', base).then(playback => {
      const audio = player.current
      if (!live || !audio || playback.position_ms <= 0) return
      audio.currentTime = playback.position_ms / 1000
      if (playback.status === 'paused') audio.pause()
    }).catch(() => {})
    return () => { live = false }
  }, [base])

  async function ask() {
    const audio = player.current
    if (!audio || !question.trim()) return
    setBusy(true); setError('')
    try {
      const position_ms = Math.round(audio.currentTime * 1000)
      audio.pause()
      const reply = await request<InterruptReply>('POST', `${base}/interrupt`, { position_ms, question: question.trim() })
      setInterrupt(reply)
      audio.currentTime = reply.resume_position_ms / 1000
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  async function continuePlay() {
    const audio = player.current
    if (!audio || !interrupt) return
    setBusy(true); setError('')
    try {
      const resumed = await request<{ position_ms: number }>('POST', `${base}/resume`, {})
      audio.currentTime = resumed.position_ms / 1000
      setInterrupt(null)
      await audio.play()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  return <div className="podcast-player">
    <audio autoPlay controls ref={player} />
    <label>插话提问<input aria-label="插话提问" value={question} disabled={busy} onChange={event => setQuestion(event.target.value)} placeholder="播放时问一个关于当前台词的问题" /></label>
    <div className="modal-actions">
      <button type="button" className="button secondary" disabled={busy || !question.trim()} onClick={() => void ask()}>暂停并提问</button>
      {interrupt && <button type="button" className="button primary" disabled={busy} onClick={() => void continuePlay()}>从原位置继续</button>}
    </div>
    {interrupt && <p role="status"><strong>{interrupt.answer}</strong><small>证据：{interrupt.evidence_excerpt}</small></p>}
    {error && <p className="task-center-error" role="alert">{error}</p>}
  </div>
}

export function PodcastStudio({ notebookId, notebookName }: { notebookId: string; notebookName: string }) {
  const [speakers, setSpeakers] = useState<Speaker[]>([])
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set(['speaker-host', 'speaker-researcher']))
  const [title, setTitle] = useState('')
  const [briefing, setBriefing] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingAudio, setPendingAudio] = useState<string | null>(null)
  const [changingJob, setChangingJob] = useState(false)
  const [playing, setPlaying] = useState<{id: string; clip: Blob} | null>(null)
  const [error, setError] = useState('')
  const autoplay = useRef<{ episode: string; job: string } | null>(null)
  const episodesPath = `/api/notebooks/${notebookId}/podcasts`
  const polling = episodes.some(episode => episode.speech_job && isPendingJob(episode.speech_job))

  useEffect(() => {
    let live = true
    Promise.all([
      request<Speaker[]>('GET', '/api/podcasts/speakers'),
      request<Episode[]>('GET', episodesPath),
    ]).then(([cast, drafts]) => {
      if (!live) return
      setSpeakers(cast)
      setEpisodes(drafts)
    }).catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [episodesPath])

  useEffect(() => {
    if (!polling) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const latest = await request<Episode[]>('GET', episodesPath)
        if (!live) return
        setEpisodes(current => mergeEpisodes(current, latest))
      } catch (cause) {
        if (live) setError(errorMessage(cause))
      }
      if (live) timer = setTimeout(refresh, 750)
    }
    timer = setTimeout(refresh, 750)
    return () => { live = false; clearTimeout(timer) }
  }, [episodesPath, polling])

  const play = useCallback(async (episodeId: string) => {
    setPendingAudio(episodeId); setError('')
    try {
      const bytes = await nativeBridge().readPodcastAudio(episodeId)
      if (!bytes?.byteLength) throw new Error('未读到本地音频，可以重新合成。')
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      setPlaying({id: episodeId, clip: new Blob([copy.buffer], { type: 'audio/mpeg' })})
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPendingAudio(null) }
  }, [])

  useEffect(() => {
    const intent = autoplay.current
    if (!intent) return
    const job = episodes.find(episode => episode.id === intent.episode)?.speech_job
    if (!job || job.id !== intent.job || isPendingJob(job)) return
    autoplay.current = null
    if (job.status === 'completed') void play(intent.episode)
  }, [episodes, play])

  async function changeJob(episode: Episode, action: 'start' | 'voice' | 'cancel' | 'retry') {
    setChangingJob(true); setError('')
    try {
      const url = action === 'start'
        ? `${episodesPath}/${episode.id}/speak`
        : action === 'voice'
          ? `${episodesPath}/${episode.id}/voice`
          : `/api/jobs/${episode.speech_job?.id}/${action}`
      const job = await request<Job>('POST', url, {})
      if (action === 'cancel') {
        if (autoplay.current?.episode === episode.id) autoplay.current = null
      } else if (action === 'voice') autoplay.current = { episode: episode.id, job: job.id }
      setEpisodes(current => current.map(item => item.id === episode.id ? {
        ...item, speech_job: job, has_audio: item.has_audio && action !== 'start',
      } : item))
    } catch (cause) {
      setError(errorMessage(cause))
      // A lost response can follow successful admission. Check the receipt
      // before presenting another opportunity to submit synthesis.
      const latest = await request<Episode[]>('GET', episodesPath).catch(() => null)
      if (latest) setEpisodes(current => mergeEpisodes(current, latest))
    }
    finally { setChangingJob(false) }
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
      <EgressBlockedNotice error={error} />
      <div className="modal-actions"><span className="flex-spacer" /><button className="button primary" disabled={busy || !title.trim() || !briefing.trim() || selected.size === 0}>{busy ? '正在生成提纲…' : '生成提纲'}</button></div>
    </form>
    {episodes.map(episode => {
      const job = episode.speech_job
      const active = job && isPendingJob(job)
      return <article key={episode.id} className="template-entry">
      <div><h4>{episode.title}</h4><small>{episode.has_audio ? '音频已合成' : '提纲已生成'}</small></div>
      <pre className="rich-code-pre">{episode.outline}</pre>
      {episode.lines?.map(line => <p key={`${line.speaker_id}-${line.evidence}`}><strong>{line.text}</strong><small>证据：{line.evidence}</small></p>)}
      {episode.status === 'needs_correction' && <p role="status">台词需要修正，尚未合成。</p>}
      {active && <p role="status">{job.status === 'queued' ? '播客任务排队中' : job.progress.total > 0
        ? `合成进度 ${job.progress.done}/${job.progress.total}` : '正在编写台词…'}</p>}
      {job?.status === 'failed' && <div className="error-box" role="alert">{job.error || '播客合成失败。'}</div>}
      {job?.status === 'failed' && <EgressBlockedNotice error={job.error} />}
      {job?.status === 'cancelled' && <p role="status">合成已取消。</p>}
      <div className="modal-actions">
        {episode.has_audio && <button type="button" className="button secondary" disabled={Boolean(pendingAudio)} onClick={() => void play(episode.id)}>播放</button>}
        {active
          ? <button type="button" className="button secondary" disabled={changingJob} onClick={() => void changeJob(episode, 'cancel')}>取消合成</button>
          : episode.status === 'needs_review'
            ? <button type="button" className="button secondary" disabled={changingJob} onClick={() => void changeJob(episode, 'voice')}>确认台词并合成</button>
            : <button type="button" className="button secondary" disabled={changingJob} onClick={() => void changeJob(episode, job?.retryable ? 'retry' : 'start')}>
              {job?.retryable ? '重试台词' : episode.has_audio ? '重新生成台词' : '合成并播放'}
            </button>}
        {pendingAudio === episode.id && <span role="status">正在读取音频…</span>}
        {playing?.id === episode.id && <PodcastPlayer clip={playing.clip} notebookId={notebookId} episodeId={episode.id} />}
      </div>
    </article>})}
  </div>
}
