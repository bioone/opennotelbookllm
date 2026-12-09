import { useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import { useVerifiedVideo } from '../useVerifiedVideo'
import type { CinematicClip, CinematicRender, CinematicScene } from './contracts'
import './cinematic-media.css'

type MediaSize = { width: number; height: number; duration_ms: number }

function matchesMetadata(video: HTMLVideoElement, expected: MediaSize) {
  // Container and stream timestamps may round the last frame differently.
  const duration = expected.duration_ms / 1000
  return video.videoWidth === expected.width && video.videoHeight === expected.height &&
    Number.isFinite(video.duration) && video.duration > 0 && duration > 0 &&
    Math.abs(video.duration - duration) <= Math.max(0.12, Math.min(0.5, duration * 0.02))
}

function timestamp(ms: number) {
  const tenths = Math.floor(Math.max(0, ms) / 100)
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`
}
function MediaProblem({ message, retry }: { message: string; retry: () => void }) {
  return <div className="cin-media-error"><p role="alert">{message}</p>
    <button type="button" className="text-button" onClick={retry}>重试读取视频</button></div>
}

type ClipProps = { path: string; clip: CinematicClip; onReviewReady: (clipId: string) => void }
function ClipPlayer({ path, clip, onReviewReady }: ClipProps) {
  const media = useVerifiedVideo(path, clip.sha256, undefined, clip.id)
  const reported = useRef(false)
  function decoded(video: HTMLVideoElement) {
    if (reported.current || !media.isCurrent(video) || video.readyState < video.HAVE_CURRENT_DATA) return
    if (!matchesMetadata(video, clip)) {
      media.setError('素材的画幅或时长与记录不符，无法核实此镜头。')
      return
    }
    reported.current = true
    onReviewReady(clip.id)
  }
  return <section className="cin-media" aria-label="镜头素材">
    <p className="cin-size">{clip.width} × {clip.height} · {timestamp(clip.duration_ms)}</p>
    <video controls playsInline preload="auto" ref={media.player} aria-label="镜头素材预览" width={clip.width} height={clip.height}
      onLoadedData={event => decoded(event.currentTarget)} onCanPlay={event => decoded(event.currentTarget)}
      onError={event => { if (media.isCurrent(event.currentTarget) && event.currentTarget.error) media.setError('播放器无法解码镜头素材。') }} />
    {!media.verified && !media.error && <p role="status">正在读取并校验素材…</p>}
    {media.error && <MediaProblem message={media.error} retry={media.retry} />}
  </section>
}
export function CinematicClipPreview(props: ClipProps) {
  return <ClipPlayer key={`${props.path}/${props.clip.id}/${props.clip.sha256}`} {...props} />
}

function sceneAt(render: CinematicRender, seconds: number, ended: boolean) {
  const index = render.timeline.findIndex(segment => seconds >= segment.start_ms / 1000 && seconds < segment.end_ms / 1000)
  if (index >= 0) return index
  return ended && render.timeline.length ? render.timeline.length - 1 : -1
}

type FilmProps = {
  path: string; render: CinematicRender; scenes: CinematicScene[]; onEvidence: (sceneId: string, label: number) => void
  playhead?: { current: { revision: number; sha256: string; seconds: number } | null }
}
function FilmPlayer({ path, render, scenes, onEvidence, playhead }: FilmProps) {
  const media = useVerifiedVideo(path, render.sha256, render.revision)
  const [ready, setReady] = useState(false)
  const [index, setIndex] = useState(-1)
  const { player } = media
  const segment = render.timeline[index]
  const scene = segment && scenes.find(item => item.id === segment.scene_id)
  const restored = useRef<string | null>(null)
  function remember(seconds: number) {
    if (playhead && Number.isFinite(seconds)) playhead.current = { revision: render.revision, sha256: render.sha256, seconds }
  }
  function loaded(video: HTMLVideoElement) {
    if (!media.isCurrent(video)) return
    if (!matchesMetadata(video, render)) {
      media.setError('成片的画幅或时长与渲染记录不符，时间轴暂不可用。')
      setReady(false); setIndex(-1)
      return
    }
    if (restored.current !== video.currentSrc) {
      restored.current = video.currentSrc
      const previous = playhead?.current
      if (previous?.revision === render.revision && previous.sha256 === render.sha256 && Number.isFinite(previous.seconds)) {
        video.currentTime = Math.min(video.duration, Math.max(0, previous.seconds))
      }
    }
    remember(video.currentTime)
    setReady(true); setIndex(sceneAt(render, video.currentTime, video.ended))
  }
  function sync(video: HTMLVideoElement) {
    if (ready && media.isCurrent(video)) {
      remember(video.currentTime); setIndex(sceneAt(render, video.currentTime, video.ended))
    }
  }
  useEffect(() => {
    const video = player.current
    if (!ready || !video || !video.requestVideoFrameCallback) return
    let frame = video.requestVideoFrameCallback(update)
    function update() {
      if (!video) return
      setIndex(sceneAt(render, video.currentTime, video.ended))
      frame = video.requestVideoFrameCallback(update)
    }
    return () => video.cancelVideoFrameCallback(frame)
  }, [ready, player, render])

  function seek(ms: number) {
    const video = player.current
    if (!video || !ready || !media.isCurrent(video)) return
    video.currentTime = ms / 1000
    sync(video)
  }
  function failed(video: HTMLVideoElement) {
    if (!media.isCurrent(video) || !video.error) return
    setIndex(-1); setReady(false); media.setError('当前播放器无法解码成片。你可以下载已校验的 MP4。')
  }
  return <>
    <video controls playsInline preload="metadata" ref={media.player} aria-label="电影视频预览" width={render.width} height={render.height}
      onLoadedMetadata={e => loaded(e.currentTarget)} onSeeking={e => sync(e.currentTarget)} onSeeked={e => sync(e.currentTarget)}
      onTimeUpdate={e => sync(e.currentTarget)} onEnded={e => sync(e.currentTarget)} onError={e => failed(e.currentTarget)} />
    {!media.verified && !media.error && <p role="status">正在读取并校验成片…</p>}
    {media.error && <MediaProblem message={media.error} retry={() => { setIndex(-1); setReady(false); media.retry() }} />}
    <div role="group" aria-label="成片时间轴" className="cin-timeline">{render.timeline.map((item, i) =>
      <button type="button" key={item.scene_id} disabled={!ready} aria-current={index === i ? 'step' : undefined}
        aria-label={`跳到第 ${i + 1} 幕`} onClick={() => seek(item.start_ms)}>
        <strong>第 {i + 1} 幕</strong><small>{timestamp(item.start_ms)}–{timestamp(item.end_ms)}</small>
      </button>)}</div>
    {segment && <section className="cin-current" aria-label="当前幕">
      <h4>第 {index + 1} 幕{scene ? ` · ${scene.title}` : ''}</h4>
      {scene ? <div className="cin-citations">{scene.citations.map(citation =>
        <button type="button" key={citation.label} className="text-button" aria-label={`查看当前幕引用 ${citation.label}`}
          onClick={() => {
            const video = player.current
            if (!video || !media.isCurrent(video)) return
            // A click can arrive after a scene boundary but before the next
            // visible frame/React commit. Never open the previous scene's quote.
            const actual = sceneAt(render, video.currentTime, video.ended)
            sync(video)
            if (actual === index) onEvidence(scene.id, citation.label)
          }}>[{citation.label}] {citation.source_title}</button>)}</div>
        : <p>此成片保留了第 {render.revision} 版的分幕时间，当前分镜的引用无法与该幕核对。</p>}
    </section>}
    <button type="button" className="button secondary" disabled={!media.verified} onClick={media.download}><Download size={14} />下载 MP4</button>
  </>
}

export function CinematicFilmPlayer({ disabled, ...props }: FilmProps & { disabled: boolean }) {
  const { render, path } = props
  return <section className="cin-media" aria-label="电影成片">
    <header><h4>成片预览</h4><p className="cin-size">已渲染第 {render.revision} 版 · {render.width} × {render.height} · {timestamp(render.duration_ms)}</p></header>
    {disabled ? <button type="button" className="button secondary" disabled><Download size={14} />下载 MP4</button>
      : <FilmPlayer key={`${path}/${render.revision}/${render.sha256}`} {...props} />}
  </section>
}
