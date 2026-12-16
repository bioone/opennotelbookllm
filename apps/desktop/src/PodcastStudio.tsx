import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { errorMessage, nativeBridge, request } from './api'
import { useStudioTask } from './useStudioTask'
import { EgressBlockedNotice } from './egress-policy'
import { advanceJob, isPendingJob } from './job-status'
import { PodcastLineEditor, type ScriptLine } from './PodcastLineEditor'
import { PodcastPlayer } from './podcast/PodcastPlayer'
import type { Job, Source } from './types'

type Speaker = { id: string; name: string; role: string; voice: string; style: string }
type ScopeSource = { source_id: string; title: string; version_id: string | null }
// The speech receipt carries how many lines were actually sent to the provider;
// the rest reuse the content-addressed clip cache.
type EpisodeJob = Omit<Job, 'result'> & {
  result: (NonNullable<Job['result']> & { tts_requests?: number }) | null
}
type Episode = {
  id: string; notebook_id: string; title: string; briefing: string; speaker_ids: string[]
  outline: string; status: string; has_audio?: boolean; created_at: string; updated_at: string
  audio_format?: 'wav' | 'mp3' | null; timeline_id?: string | null
  speech_job: EpisodeJob | null
  lines?: ScriptLine[]
  sources?: ScopeSource[]
  scope_stale?: boolean
}

function mergeEpisodes(current: Episode[], latest: Episode[]) {
  const existing = new Map(current.map(episode => [episode.id, episode]))
  return latest.map(episode => {
    const old = existing.get(episode.id)
    const job = advanceJob(old?.speech_job ?? undefined, episode.speech_job ?? undefined)
    return old && job && job === old.speech_job ? old : episode
  })
}

export function PodcastStudio({ notebookId, notebookName, episodeId, timelineId, sources }: {
  notebookId: string; notebookName: string; episodeId?: string; timelineId?: string; sources: Source[]
}) {
  const task = useStudioTask(notebookId)
  const [speakers, setSpeakers] = useState<Speaker[]>([])
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [loaded, setLoaded] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set(['speaker-host', 'speaker-researcher']))
  // The scope is always sent explicitly: briefing-only, the chosen sources or
  // every source that belongs to the notebook when the outline is created.
  const [scope, setScope] = useState<'briefing' | 'sources' | 'notebook'>('briefing')
  const [scopeIds, setScopeIds] = useState<Set<string>>(new Set())
  const [title, setTitle] = useState('')
  const [briefing, setBriefing] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingAudio, setPendingAudio] = useState<string | null>(null)
  const [changingJob, setChangingJob] = useState(false)
  const [playing, setPlaying] = useState<{id: string; timelineId: string | null; clip: Blob} | null>(null)
  const [error, setError] = useState('')
  const [details, setDetails] = useState<Record<string, Episode>>({})
  const [staleConflicts, setStaleConflicts] = useState<Record<string, string>>({})
  const autoplay = useRef<{ episode: string; job: string } | null>(null)
  const episodesPath = `/api/notebooks/${notebookId}/podcasts`
  const readySources = sources.filter(source => source.status === 'ready' && source.chunk_count > 0)
  const focused = Boolean(episodeId || timelineId)
  const visible = episodes.filter(episode => episode.notebook_id === notebookId
    && (!episodeId || episode.id === episodeId) && (!timelineId || episode.timeline_id === timelineId))
  const polling = visible.some(episode => episode.speech_job && isPendingJob(episode.speech_job))

  useEffect(() => {
    let live = true
    Promise.all([
      request<Speaker[]>('GET', '/api/podcasts/speakers'),
      request<Episode[]>('GET', episodesPath),
    ]).then(([cast, drafts]) => {
      if (!live) return
      setSpeakers(cast)
      setEpisodes(drafts)
      setLoaded(true)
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

  // Scope sources and the live stale flag come from the episode detail route;
  // the list route answers with the editable lines only.
  const detailKey = visible.filter(episode => episode.lines?.length)
    .map(episode => `${episode.id}@${episode.updated_at}`).join('|')
  useEffect(() => {
    if (!detailKey) return
    let live = true
    const ids = detailKey.split('|').map(entry => entry.slice(0, entry.indexOf('@')))
    Promise.all(ids.map(id => request<Episode>('GET', `${episodesPath}/${id}`).catch(() => null)))
      .then(items => {
        if (!live) return
        setDetails(current => {
          const next = { ...current }
          for (const item of items) if (item) next[item.id] = item
          return next
        })
      })
    return () => { live = false }
  }, [episodesPath, detailKey])

  const play = useCallback(async (episode: Episode) => {
    const timelineId = episode.timeline_id ?? null
    setPendingAudio(episode.id); setError('')
    try {
      const bytes = await nativeBridge().readPodcastAudio(episode.id, notebookId, timelineId)
      if (!bytes?.byteLength) throw new Error('未读到当前节目音频，请重新载入播客列表。')
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const type = episode.audio_format === 'wav' ? 'audio/wav' : 'audio/mpeg'
      setPlaying({ id: episode.id, timelineId, clip: new Blob([copy.buffer], { type }) })
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPendingAudio(null) }
  }, [notebookId])

  useEffect(() => {
    const intent = autoplay.current
    if (!intent) return
    const episode = episodes.find(item => item.id === intent.episode)
    const job = episode?.speech_job
    if (!episode || !job || job.id !== intent.job || isPendingJob(job)) return
    autoplay.current = null
    if (job.status === 'completed') void play(episode)
  }, [episodes, play])

  async function changeJob(episode: Episode, action: 'start' | 'voice' | 'cancel' | 'retry') {
    setChangingJob(true); setError('')
    setStaleConflicts(current => {
      if (!(episode.id in current)) return current
      const next = { ...current }
      delete next[episode.id]
      return next
    })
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
      const message = errorMessage(cause)
      const code = cause instanceof Error ? (cause as Error & { code?: string }).code : undefined
      // The bridge does not guarantee custom error fields, so the core's stable
      // version-conflict wording is the fallback for the same 409.
      if (code === 'conflict' || /来源资料版本已变化/.test(message)) {
        // 409: the source version moved on, so a previously approved script
        // must not silently inherit its review. Keep the server's refusal next
        // to this episode and re-read its scope state.
        setStaleConflicts(current => ({ ...current, [episode.id]: message }))
        await request<Episode>('GET', `${episodesPath}/${episode.id}`)
          .then(detail => setDetails(current => ({ ...current, [detail.id]: detail })))
          .catch(() => {})
      } else {
        setError(message)
      }
      // A lost response can follow successful admission. Check the receipt
      // before presenting another opportunity to submit synthesis.
      const latest = await request<Episode[]>('GET', episodesPath).catch(() => null)
      if (latest) setEpisodes(current => mergeEpisodes(current, latest))
    }
    finally { setChangingJob(false) }
  }

  async function saveLine(episodeId: string, position: number, text: string) {
    const detail = await request<Episode>('PATCH', `${episodesPath}/${episodeId}/lines/${position}`, { text })
    setDetails(current => ({ ...current, [detail.id]: detail }))
    setEpisodes(current => current.map(item => item.id === detail.id ? {
      ...item,
      status: detail.status,
      has_audio: detail.has_audio,
      audio_format: detail.audio_format,
      timeline_id: detail.timeline_id,
      lines: detail.lines,
      updated_at: detail.updated_at,
    } : item))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!title.trim() || !briefing.trim() || selected.size === 0 || busy) return
    setBusy(true); setError('')
    try {
      const created = await task.run<Episode>(episodesPath, {
        title: title.trim(),
        briefing: briefing.trim(),
        speaker_ids: [...selected],
        scope,
        ...(scope === 'sources' ? { source_ids: [...scopeIds] } : {}),
      })
      setEpisodes(current => [created, ...current])
      setTitle(''); setBriefing('')
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  return <div className="modal-body form">
    {focused && <p className="form-hint">「{notebookName}」中的播客</p>}
    {focused && !error && !visible.length && <p role="status">{loaded
      ? '这份播客或原音频版本已不可用，请回到成果库查看当前记录。' : '正在读取播客…'}</p>}
    {error && <div className="error-box" role="alert">{error}</div>}
    {task.controls}
    <EgressBlockedNotice error={error} />
    {!focused && <form onSubmit={submit}>
      <p className="form-hint">为「{notebookName}」编写简报，确认台词后生成可播放的节目。</p>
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
      <fieldset className="import-transformations">
        <legend>资料范围</legend>
        <label className="check-label">
          <input type="radio" name="podcast-scope" checked={scope === 'briefing'} disabled={busy}
            onChange={() => setScope('briefing')} />仅用简报
        </label>
        <label className="check-label">
          <input type="radio" name="podcast-scope" checked={scope === 'sources'} disabled={busy || !readySources.length}
            onChange={() => setScope('sources')} />仅所选资料
        </label>
        <label className="check-label">
          <input type="radio" name="podcast-scope" checked={scope === 'notebook'} disabled={busy || !readySources.length}
            onChange={() => setScope('notebook')} />本笔记本全部资料
        </label>
        {scope === 'sources' && <div className="podcast-scope-picker">
          {readySources.map(source => <label className="check-label" key={source.id}>
            <input type="checkbox" checked={scopeIds.has(source.id)} disabled={busy} onChange={event => setScopeIds(current => {
              const next = new Set(current)
              if (event.target.checked) next.add(source.id); else next.delete(source.id)
              return next
            })} />{source.title}
          </label>)}
          {!readySources.length && <p>请先为本笔记本添加可读取正文的资料。</p>}
        </div>}
      </fieldset>
      <label>节目标题<input required maxLength={200} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} placeholder="例如：这份资料里真正被验证的结论" /></label>
      <label>节目简报<textarea required rows={6} maxLength={20000} value={briefing} disabled={busy} onChange={event => setBriefing(event.target.value)} placeholder="粘贴希望播客讨论的事实、局限和还没回答的问题。" /></label>
      <div className="modal-actions"><span className="flex-spacer" /><button className="button primary" disabled={busy || !title.trim() || !briefing.trim() || selected.size === 0 || (scope === 'sources' && scopeIds.size === 0)}>{busy ? '正在生成提纲…' : '生成提纲'}</button></div>
    </form>}
    {visible.map(episode => {
      const job = episode.speech_job
      const active = job && isPendingJob(job)
      const detail = details[episode.id]
      const lines = detail?.lines ?? episode.lines ?? []
      const sources = detail?.sources ?? episode.sources ?? []
      const scopeStale = detail?.scope_stale ?? episode.scope_stale ?? false
      const conflict = staleConflicts[episode.id]
      // `tts_requests` is the receipt the core publishes for a voice stage; a
      // script stage has no timeline yet, so it never shows a reuse summary.
      const synthesized = job?.status === 'completed' && job.result?.timeline_id
        && typeof job.result.tts_requests === 'number' ? job.result.tts_requests : null
      return <article key={episode.id} className="template-entry" data-episode-id={episode.id}>
      <div><h4>{episode.title}</h4><small>{episode.has_audio ? '音频已合成' : '提纲已生成'}</small></div>
      <pre className="rich-code-pre">{episode.outline}</pre>
      {sources.length > 0 && <section className="podcast-scope" aria-label="选源范围">
        <small>生成台词时冻结的选源范围</small>
        <ul>{sources.map(source => <li key={source.source_id} data-source-id={source.source_id}>
          <strong data-scope-marker>{source.title}</strong>
          <small>版本 {source.version_id ? source.version_id.slice(0, 8) : '未记录'}</small>
        </li>)}</ul>
      </section>}
      {scopeStale && <p className="error-box" role="alert" data-scope-stale>来源资料版本已变化，请重新核对台词后再合成；旧版本下确认的语音审核不会继承。</p>}
      {conflict && <p className="error-box" role="alert" data-stale-conflict>{conflict}</p>}
      {lines.length > 0 && <PodcastLineEditor lines={lines} speakers={speakers} disabled={Boolean(active) || changingJob}
        onSave={(position, text) => saveLine(episode.id, position, text)} />}
      {episode.status === 'needs_correction' && <p role="status">台词需要修正，尚未合成。</p>}
      {active && <p role="status">{job.status === 'queued' ? '播客任务排队中' : job.progress.total > 0
        ? `合成进度 ${job.progress.done}/${job.progress.total}` : '正在编写台词…'}</p>}
      {job?.status === 'failed' && <div className="error-box" role="alert">{job.error || '播客合成失败。'}{job.progress.total > 0 && `（已发 ${job.progress.done} 句，未发 ${Math.max(job.progress.total - job.progress.done, 0)} 句）`}</div>}
      {job?.status === 'failed' && <EgressBlockedNotice error={job.error} />}
      {job?.status === 'cancelled' && <p role="status">合成已取消。</p>}
      {synthesized !== null && <p role="status" data-tts-requests={synthesized} data-tts-total={lines.length}>
        {synthesized < lines.length
          ? `本次只向语音服务发送了 ${synthesized} 段台词，其余 ${lines.length - synthesized} 段复用了已有缓存片段。`
          : `本次合成了全部 ${synthesized} 段台词，没有可复用的缓存片段。`}
      </p>}
      <div className="modal-actions">
        {episode.has_audio && <button type="button" className="button secondary" disabled={Boolean(pendingAudio)} onClick={() => void play(episode)}>播放</button>}
        {!active && episode.status === 'voiced' && episode.audio_format === 'mp3' && !!episode.lines?.length &&
          <button type="button" className="button secondary" disabled={changingJob}
            onClick={() => void changeJob(episode, 'voice')}>升级音频并启用语音插问</button>}
        {active
          ? <button type="button" className="button secondary" disabled={changingJob} onClick={() => void changeJob(episode, 'cancel')}>取消合成</button>
          : episode.status === 'needs_review'
            ? <button type="button" className="button secondary" disabled={changingJob} onClick={() => void changeJob(episode, 'voice')}>确认台词并合成</button>
            : <button type="button" className="button secondary" disabled={changingJob} onClick={() => void changeJob(episode, job?.retryable ? 'retry' : 'start')}>
              {job?.retryable ? '重试台词' : episode.has_audio ? '重新生成台词' : '合成并播放'}
            </button>}
        {pendingAudio === episode.id && <span role="status">正在读取音频…</span>}
        {playing?.id === episode.id && <PodcastPlayer key={playing.timelineId ?? episode.id}
          clip={playing.clip} notebookId={notebookId} episodeId={episode.id} timelineId={playing.timelineId} />}
      </div>
    </article>})}
  </div>
}
