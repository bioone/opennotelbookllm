import { useEffect, useState } from 'react'
import { Download, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from './api'
import type { InteractiveArtifact, InteractiveArtifactExport } from './types'
import './analysis-panel.css'

// T25 desktop entry: preview one stored chart_table_v1 page in a fully
// sandboxed frame and export the exact bytes the server stored. The component
// never re-renders the artifact HTML and never re-runs the analysis; reopening
// only re-reads the stored row.
export function InteractivePreview({ artifactId, initialArtifact }: {
  artifactId?: string
  initialArtifact?: InteractiveArtifact
}) {
  const [artifact, setArtifact] = useState<InteractiveArtifact | null>(initialArtifact ?? null)
  const [loading, setLoading] = useState(!initialArtifact && Boolean(artifactId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [exported, setExported] = useState<{ filename: string; input_digest: string } | null>(null)

  useEffect(() => {
    if (initialArtifact || !artifactId) return
    let live = true
    setLoading(true); setError('')
    request<InteractiveArtifact>('GET', `/api/interactive-artifacts/${artifactId}`)
      .then(value => { if (live) setArtifact(value) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [artifactId, initialArtifact])

  useEffect(() => { setExported(null) }, [artifact?.id])

  async function exportHtml() {
    if (!artifact || busy) return
    setBusy(true); setError('')
    try {
      const file = await request<InteractiveArtifactExport>('GET', `/api/interactive-artifacts/${artifact.id}/export`)
      const bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: file.media_type }))
      const link = document.createElement('a')
      link.href = url; link.download = file.filename; link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setExported({ filename: file.filename, input_digest: file.input_digest })
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  if (loading) return <section className="an-preview" aria-label="交互成果预览"><p role="status">正在读取交互成果…</p></section>
  if (!artifact) return <section className="an-preview" aria-label="交互成果预览">
    <p className="error-box" role="alert">{error || '没有可预览的交互成果。'}</p>
  </section>
  return <section className="an-preview" aria-label="交互成果预览" data-artifact-id={artifact.id}
    data-artifact-template={artifact.template}>
    <header>
      <div>
        <h4>{artifact.title}</h4>
        <p className="form-hint">模板 {artifact.template} · 输入摘要 <code>{artifact.input_digest.slice(0, 12)}…</code></p>
      </div>
      <button type="button" className="button secondary" disabled={busy} onClick={() => void exportHtml()}>
        <Download size={14} />导出 HTML
      </button>
    </header>
    <p className="form-hint an-static"><ShieldCheck size={13} aria-hidden="true" /> 静态离线页面：不含脚本，也不发起网络请求；数据表用 {'<details>'} 展开，页面本身没有别的交互逻辑。</p>
    {/* sandbox="" is the real isolation: no scripts, no same-origin, no forms.
        srcDoc shows the stored bytes, never a re-render. */}
    <iframe className="an-frame" title="交互成果页面" sandbox="" srcDoc={artifact.html} />
    {exported && <p role="status" data-export-digest={exported.input_digest}>
      已导出 {exported.filename}；输入摘要 {exported.input_digest.slice(0, 12)}…。文件内容与应用内预览一致。
    </p>}
    {error && <p className="error-box" role="alert">{error}</p>}
  </section>
}
