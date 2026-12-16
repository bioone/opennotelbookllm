import { useEffect, useState } from 'react'
import { Download, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from './api'
import { readSeriesV2, rowsMatchSeries } from './data-tables/series'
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
  // R4-T06: an artifact whose stored analysis has no versioned series (or a
  // chart that disagrees with its own table) is ambiguous. The preview falls
  // back to the original table; the export still hands out the archived bytes.
  const series = readSeriesV2((artifact.data as unknown as { series_v2?: unknown }).series_v2)
  const ambiguous = Boolean(artifact.data.chart) && (series === null || !rowsMatchSeries(artifact.data.columns, artifact.data.rows, series))
  const fallbackTable = <div className="an-table-scroll">
    <table aria-label="成果数据表">
      <thead><tr>{artifact.data.columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>
      <tbody>{artifact.data.rows.map((row, rowIndex) => <tr key={rowIndex}>
        {row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}
      </tr>)}</tbody>
    </table>
  </div>
  return <section className="an-preview" aria-label="交互成果预览" data-artifact-id={artifact.id}
    data-artifact-template={artifact.template} data-artifact-series={series ? 'v2' : 'legacy'}>
    <header>
      <div>
        <h4>{artifact.title}</h4>
        <p className="form-hint">模板 {artifact.template} · 输入摘要 <code>{artifact.input_digest.slice(0, 12)}…</code></p>
      </div>
      <button type="button" className="button secondary" disabled={busy} onClick={() => void exportHtml()}>
        <Download size={14} />导出 HTML
      </button>
    </header>
    {ambiguous ? <>
      <p className="form-hint" role="status" data-chart-fallback="true">
        此成果基于旧版或语义不明的分析；预览按保守策略只显示数据表，导出仍保留归档时的原始字节。
      </p>
      {fallbackTable}
    </> : <>
      <p className="form-hint an-static"><ShieldCheck size={13} aria-hidden="true" /> 静态离线页面：不含脚本，也不发起网络请求；数据表用 {'<details>'} 展开，页面本身没有别的交互逻辑。</p>
      {/* sandbox="" is the real isolation: no scripts, no same-origin, no forms.
          srcDoc shows the stored bytes, never a re-render. */}
      <iframe className="an-frame" title="交互成果页面" sandbox="" srcDoc={artifact.html} />
    </>}
    {exported && <p role="status" data-export-digest={exported.input_digest}>
      {ambiguous
        ? <>已导出 {exported.filename}；归档原始字节，输入摘要 {exported.input_digest.slice(0, 12)}…。</>
        : <>已导出 {exported.filename}；输入摘要 {exported.input_digest.slice(0, 12)}…。文件内容与应用内预览一致。</>}
    </p>}
    {error && <p className="error-box" role="alert">{error}</p>}
  </section>
}
