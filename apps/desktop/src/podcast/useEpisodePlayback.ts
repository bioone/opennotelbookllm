import { useEffect, useRef, useState } from 'react'
import { errorMessage, request } from '../api'

type Playback = {
  position_ms: number; status: string; voice_ready?: boolean; timeline_id?: string | null; duration_ms: number
}
type Checkpoint = { positionMs: number; timelineId?: string; persisted: boolean }

export function useEpisodePlayback(clip: Blob, base: string, timelineId?: string | null) {
  const audio = useRef<HTMLAudioElement>(null)
  const scope = useRef<symbol | null>(null)
  const currentCheckpoint = useRef<Checkpoint | null>(null)
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(null)
  const [timeline, setTimeline] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  function remember(point: Checkpoint | null) {
    currentCheckpoint.current = point
    setCheckpoint(point)
  }
  useEffect(() => {
    if (!audio.current) return
    const element: HTMLAudioElement = audio.current
    const token = Symbol()
    scope.current = token
    remember(null); setLoaded(false); setTimeline(null); setError('')
    const url = URL.createObjectURL(clip)
    let ready = false, initialized = false, receipt: Playback | undefined
    function initialize() {
      if (initialized || !ready || element.readyState < 1 || scope.current !== token) return
      initialized = true
      setLoaded(true)
      if (!receipt) return // The native player remains usable after a failed checkpoint read.
      const same = !!timelineId && receipt.timeline_id === timelineId
      const mismatch = (timelineId ?? null) !== (receipt.timeline_id ?? null)
      if (mismatch) { setError('节目已重新合成，请重新打开新版音频。'); return }
      setTimeline(same && receipt.voice_ready ? timelineId ?? null : null)
      const position = Math.max(0, receipt.position_ms || 0)
      if (position) element.currentTime = position / 1000
      if (receipt.status === 'paused') {
        element.pause()
        remember({ positionMs: position, timelineId: same ? timelineId ?? undefined : undefined, persisted: true })
      } else {
        void element.play().catch(() => {
          if (scope.current === token) setError('请点击原节目的播放按钮开始收听。')
        })
      }
    }
    function mediaError() {
      if (scope.current === token) { setLoaded(false); setTimeline(null); setError('原节目音频无法播放。') }
    }
    element.addEventListener('loadedmetadata', initialize)
    element.addEventListener('error', mediaError)
    element.src = url
    element.load()
    request<Playback>('GET', base).then(value => { receipt = value }).catch(cause => {
      if (scope.current === token) setError(`无法读取播放进度：${errorMessage(cause)}`)
    }).finally(() => { ready = true; initialize() })
    return () => {
      scope.current = null
      element.removeEventListener('loadedmetadata', initialize)
      element.removeEventListener('error', mediaError)
      element.pause(); element.removeAttribute('src'); element.load()
      URL.revokeObjectURL(url)
    }
  }, [clip, base, timelineId])

  function freeze(): number {
    const element = audio.current
    if (!element || element.readyState < 1) throw new Error('音频尚未就绪。')
    element.pause()
    const positionMs = Math.round(element.currentTime * 1000)
    if (!Number.isFinite(positionMs) || positionMs < 0) throw new Error('暂时无法读取音频位置。')
    remember({ positionMs, timelineId: timeline ?? undefined,
      persisted: currentCheckpoint.current?.positionMs === positionMs && currentCheckpoint.current.persisted })
    setError('')
    return positionMs
  }
  function persisted(positionMs: number, verifiedTimeline?: string) {
    remember({ positionMs, timelineId: verifiedTimeline, persisted: true })
  }
  async function checkPause() {
    const token = scope.current, point = currentCheckpoint.current
    if (!token || !point) return
    const current = await request<Playback>('GET', base).catch(() => null)
    if (!current || scope.current !== token || currentCheckpoint.current !== point) return
    const sameTimeline = (timelineId ?? null) === (current.timeline_id ?? null)
    if (!sameTimeline || (timelineId && !current.voice_ready)) setTimeline(null)
    remember({ ...point, persisted: sameTimeline && current.status === 'paused' && current.position_ms === point.positionMs })
  }
  async function resume() {
    const token = scope.current
    const point = currentCheckpoint.current
    const element = audio.current
    if (!token || !point || !element) return
    let positionMs = point.positionMs
    if (point.persisted) {
      try {
        const resumed = await request<{ position_ms: number }>('POST', `${base}/resume`, point.timelineId ? { timeline_id: point.timelineId } : {})
        positionMs = resumed.position_ms
      } catch (cause) {
        const current = await request<Playback>('GET', base).catch(() => null)
        if (scope.current !== token) return
        if (point.timelineId && current && current.timeline_id !== point.timelineId) {
          setTimeline(null)
          remember({ ...point, persisted: false })
          throw new Error('节目已重新合成。可从当前音频的断点续听，或重新打开新版节目。')
        }
        if (!current || current.status !== 'playing' || current.position_ms !== point.positionMs ||
            (point.timelineId && current.timeline_id !== point.timelineId)) throw cause
      }
    }
    if (scope.current !== token) return
    element.currentTime = positionMs / 1000
    remember(null); setError('')
    try { await element.play() } catch {
      if (scope.current === token) setError('已定位到原来的位置，请点击播放继续收听。')
    }
  }
  return { audio, loaded, checkpoint, timeline, freeze, persisted, checkPause, resume, error }
}
