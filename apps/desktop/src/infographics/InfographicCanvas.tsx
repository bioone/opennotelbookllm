import { useMemo } from 'react'
import type { InfographicDetail } from './contracts'
import { infographicImageUrl, renderInfographic } from './rendering'
import './infographic-canvas.css'

export function InfographicCanvas({ detail, zoom = 1 }: { detail: InfographicDetail; zoom?: number }) {
  const image = useMemo(() => {
    const rendered = renderInfographic(detail)
    return { ...rendered, src: infographicImageUrl(rendered.svg) }
  }, [detail])
  const scale = Number.isFinite(zoom) ? Math.max(0.5, Math.min(2.5, zoom)) : 1
  return <div className="infographic-viewport" role="region" aria-label="信息图画布" tabIndex={0}>
    <div className="infographic-page" style={{ width: `${scale * 100}%` }}>
      <img
        alt="信息图预览"
        src={image.src}
        width={image.width}
        height={image.height}
        draggable={false}
      />
    </div>
  </div>
}
