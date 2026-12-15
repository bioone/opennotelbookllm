import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { BarChart3, Download, FileSpreadsheet, Pencil, RotateCcw } from 'lucide-react'
import { errorMessage, request } from './api'
import { AnalysisPanel } from './AnalysisPanel'
import { CreateTable } from './data-tables/CreateTable'
import { CellEvidence } from './data-tables/CellEvidence'
import type { CellCitation, DataTableCell, DataTableDetail, DataTableRevision, Source } from './types'
import './data-table-editor.css'

type Position = { row: number; column: number }
type Edit = Position & { value: string; unit: string }

const revisionName: Record<DataTableRevision['origin'], string> = {
  generated: '从资料生成', manual_edit: '人工修订', restored: '恢复版本',
}
const originName: Record<DataTableCell['origin'], string> = {
  source: '来源原值', missing: '原表空单元格', manual: '人工修订',
}

function columnName(column: number) {
  let label = ''
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label
  }
  return label
}

export function DataTableEditor({ notebookId, initialTableId, sources, onChanged, renderSource, renderEditor }: {
  notebookId: string; initialTableId?: string; sources: Source[]; onChanged: () => void
  renderSource: (citation: CellCitation, onReturn: () => void) => ReactNode
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
}) {
  const base = `/api/notebooks/${notebookId}/data-tables`
  const [detail, setDetail] = useState<DataTableDetail | null>(null)
  const [selection, select] = useState<Position>({ row: 0, column: 0 })
  const [edit, setEdit] = useState<Edit | null>(null)
  const [source, setSource] = useState<CellCitation | null>(null)
  const selectedButton = useRef<HTMLButtonElement>(null)
  const returning = useRef(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(Boolean(initialTableId))
  const [analyzing, setAnalyzing] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    if (!source && returning.current) {
      returning.current = false
      selectedButton.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [source])
  useEffect(() => {
    if (!initialTableId) return
    let live = true
    setLoading(true); setError('')
    request<DataTableDetail>('GET', `${base}/${initialTableId}`)
      .then(value => { if (live) setDetail(value) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [base, initialTableId, reload])

  const tablePath = detail ? `${base}/${detail.table.id}` : ''
  const current = detail?.revision.id === detail?.table.current_revision_id
  const selected = detail?.rows[selection.row]?.[selection.column]
  const coordinate = columnName(selection.column) + (selection.row + 1)
  const revisionPath = detail ? `${tablePath}/revisions/${detail.revision.id}` : ''

  async function readVersion(id: string) {
    setBusy(true); setError(''); setNotice('')
    try {
      const next = await request<DataTableDetail>('GET', id ? `${tablePath}/revisions/${id}` : tablePath)
      setDetail(next); setEdit(null)
      if (!next.rows[selection.row]?.[selection.column]) select({ row: 0, column: 0 })
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }
  async function write(method: 'POST' | 'PATCH', path: string, payload: unknown) {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      const next = await request<DataTableDetail>(method, path, payload)
      setDetail(next); setEdit(null); setNotice(`已保存第 ${next.revision.revision_number} 版。`); onChanged()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }
  function saveEdit(event: FormEvent) {
    event.preventDefault()
    if (!detail || !edit || !current) return
    if (edit.value === '' && edit.unit.trim()) { setError('空单元格不能保留单位，请填写数值或清除单位。'); return }
    void write('PATCH', `${tablePath}/cells`, { base_revision_id: detail.revision.id,
      edits: [{ ...edit, value: edit.value === '' ? null : edit.value, unit: edit.unit === '' ? null : edit.unit }] })
  }
  async function download() {
    setBusy(true); setError('')
    try {
      const file = await request<{ file_name: string; mime_type: string; base64: string }>('GET', `${revisionPath}/xlsx`)
      const bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mime_type }))
      const link = document.createElement('a')
      link.href = url; link.download = file.file_name; link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }
  if (source) return renderSource(source, () => { returning.current = true; setSource(null) })
  // T24: the table editor opens the constrained analysis for the version it is
  // showing, so the scope the server will record is the scope on screen.
  if (detail && analyzing) return renderEditor(<div className="modal-body dt-editor">
    <AnalysisPanel notebookId={notebookId} table={detail.table} revision={detail.revision} revisions={detail.revisions}
      columns={detail.rows[0]?.map(cell => cell.value ?? '') ?? []} onChanged={onChanged}
      onClose={() => setAnalyzing(false)} />
  </div>, busy)
  return renderEditor(<div className="modal-body dt-editor">
    {loading && <p role="status">正在读取数据表…</p>}
    {error && <div className="dt-error"><p role="alert">{error}</p>{detail
      ? <button type="button" className="text-button" disabled={busy} onClick={() => void readVersion('')}>重新加载当前版本</button>
      : initialTableId && <button type="button" className="text-button" onClick={() => setReload(n => n + 1)}>重试</button>}</div>}
    {!initialTableId && !detail && <CreateTable sources={sources} busy={busy} onCreate={(title, ranges) => void write('POST', base, { title, ranges })} />}
    {detail && <><header className="dt-header"><div><h3>{detail.table.title}</h3>
      <p>{detail.rows.length} 行 × {detail.rows[0]?.length ?? 0} 列 · {current ? '当前版本' : '历史版本（只读）'}</p></div>
      <div className="dt-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={() => setAnalyzing(true)}><BarChart3 size={14} />分析此版本</button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void download()}><Download size={14} />导出 XLSX</button>
      </div>
    </header>
    <div className="dt-version"><label>查看版本<select value={detail.revision.id} disabled={busy || !!edit} onChange={e => void readVersion(e.target.value)}>
      {detail.revisions.map(revision => <option key={revision.id} value={revision.id}>第 {revision.revision_number} 版 · {revisionName[revision.origin]}</option>)}
    </select></label>
      {!current && <button type="button" className="button secondary" disabled={busy} onClick={() => void write('POST', `${tablePath}/restore`,
        { base_revision_id: detail.table.current_revision_id, revision_id: detail.revision.id })}><RotateCcw size={13} />恢复此版本</button>}
      {notice && <span role="status">{notice}</span>}
    </div>
    <div className="dt-scroll"><table aria-label={detail.table.title}><thead><tr><td></td>
      {detail.rows[0]?.map((_, column) => <th key={column} scope="col">{columnName(column)}</th>)}</tr></thead>
      <tbody>{detail.rows.map((row, r) => <tr key={r}><th scope="row">{r + 1}</th>{row.map((cell, c) => {
        const address = columnName(c) + (r + 1)
        const chosen = selection.row === r && selection.column === c
        return <td key={c} className={chosen ? 'selected' : undefined}>
          {edit && edit.row === r && edit.column === c ? <form className="dt-inline-edit" onSubmit={saveEdit}>
            <label>数值<input autoFocus aria-label={address + ' 数值'} disabled={busy} value={edit.value} onChange={e => setEdit({ ...edit, value: e.target.value })} /></label>
            <label>单位<input aria-label={address + ' 单位'} disabled={busy} value={edit.unit} onChange={e => setEdit({ ...edit, unit: e.target.value })} /></label>
            <div className="dt-actions"><button className="button primary" disabled={busy}>保存单元格</button>
              <button type="button" className="text-button" disabled={busy} onClick={() => setEdit(null)}>取消编辑</button></div>
          </form> : <button type="button" ref={chosen ? selectedButton : undefined} className="dt-cell" data-origin={cell.origin} aria-label={'选择 ' + address}
            aria-pressed={chosen} disabled={busy || !!edit} onClick={() => select({ row: r, column: c })}>
            <span>{cell.value ?? '—'}</span>{cell.unit && <small>{cell.unit}</small>}{cell.origin === 'manual' && <Pencil size={11} aria-label="人工修订" />}
          </button>}
        </td>
      })}</tr>)}</tbody></table></div>
    {selected && <section className="dt-selection" aria-label={'单元格 ' + coordinate}>
      <div className="dt-selection-head"><FileSpreadsheet size={16} /><strong>{coordinate}</strong>
        <span className={'dt-origin ' + selected.origin}>{originName[selected.origin]}</span>
        {current && !edit && <button type="button" className="text-button" disabled={busy} onClick={() => setEdit({
          ...selection, value: selected.value ?? '', unit: selected.unit ?? '',
        })}><Pencil size={13} />编辑单元格</button>}
      </div>
      {!edit && <CellEvidence key={`${detail.revision.id}:${coordinate}`} cell={selected} disabled={busy}
        resolvePath={`${revisionPath}/cells/${selection.row}/${selection.column}/resolve`} onOpen={setSource} />}
    </section>}
    </>}
  </div>, busy)
}
