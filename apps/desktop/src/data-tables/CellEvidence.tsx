import { useEffect, useRef, useState } from 'react'
import { Link2 } from 'lucide-react'
import { errorMessage, request } from '../api'
import type { CellCitation, DataTableCell } from '../types'

type CellResolution = { open_current: boolean; citation: CellCitation | null }

export function CellEvidence({ cell, resolvePath, disabled, onOpen }: {
  cell: DataTableCell; resolvePath: string; disabled: boolean; onOpen: (citation: CellCitation) => void
}) {
  const [shown, setShown] = useState(false)
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<CellResolution | null>(null)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const citation = cell.citation
  if (!citation) return null
  async function check(open: boolean) {
    setShown(true); setChecking(true); setError('')
    try {
      const next = await request<CellResolution>('GET', resolvePath)
      if (!mounted.current) return
      setResult(next)
      if (open && next.open_current && next.citation?.source_id) onOpen(next.citation)
    } catch (cause) {
      if (mounted.current) { setResult(null); setError(errorMessage(cause)) }
    } finally { if (mounted.current) setChecking(false) }
  }
  return <div className="dt-evidence">
    <button type="button" className="text-button" disabled={checking || disabled} onClick={() => void check(false)}><Link2 size={13} />核对来源</button>
    {shown && <section className="dt-snapshot" aria-label="原始单元格快照">
      <h4>原始单元格快照</h4>
      <p>{citation.source_title} · <code>{citation.sheet}!{citation.coordinate}</code></p>
      <dl><dt>原值</dt><dd>{citation.missing ? '空单元格' : citation.raw}</dd><dt>单位</dt><dd>{citation.unit ?? '无'}</dd></dl>
      {error && <p role="alert">{error}</p>}
      {checking && <p role="status">正在核对原表…</p>}
      {result?.open_current && result.citation?.source_id && <button type="button" className="button secondary" disabled={checking || disabled}
        onClick={() => void check(true)}>打开原始单元格</button>}
      {result && !result.open_current && <p className="dt-hint">当前来源或单元格已变化，以上为生成时的快照。</p>}
    </section>}
  </div>
}
