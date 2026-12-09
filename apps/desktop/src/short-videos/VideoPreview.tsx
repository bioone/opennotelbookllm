import { Download } from 'lucide-react'
import { useVerifiedVideo } from '../useVerifiedVideo'
import type { ShortVideoRender } from './contracts'
import './video-preview.css'

function PublishedPlayer({ path, render }: { path: string; render: ShortVideoRender }) {
  const { player, verified, error, setError, retry, download } = useVerifiedVideo(`${path}/media`, render.sha256, render.revision)
  return <>
    <video controls playsInline preload="metadata" ref={player} aria-label="短视频预览"
      width={render.width} height={render.height}
      onError={event => { if (event.currentTarget.error && verified) setError('当前播放器无法解码此成片。你可以下载已校验的 MP4。') }} />
    {!verified && !error && <p role="status">正在读取并校验成片…</p>}
    {error && <div className="sv-preview-error"><p role="alert">{error}</p>
      <button type="button" className="text-button" onClick={retry}>重试读取成片</button></div>}
    <button type="button" className="button secondary" disabled={!verified} onClick={download}><Download size={14} />下载 MP4</button>
  </>
}

export function VideoPreview({ path, render, orientation, disabled }: {
  path: string; render: ShortVideoRender; orientation: 'portrait' | 'landscape'; disabled: boolean
}) {
  const publishedOrientation = render.width === render.height ? orientation : render.width < render.height ? 'portrait' : 'landscape'
  return <section className="sv-preview" aria-label="短视频成片" data-orientation={publishedOrientation}>
    <header><h4>成片预览</h4><p>
      已渲染第 {render.revision} 版 · {render.width} × {render.height} · {Number((render.duration_ms / 1000).toFixed(3))} 秒
    </p></header>
    {disabled ? <button type="button" className="button secondary" disabled><Download size={14} />下载 MP4</button>
      : <PublishedPlayer key={`${path}/${render.revision}/${render.sha256}`} path={path} render={render} />}
  </section>
}
