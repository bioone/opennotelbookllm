import { useState, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import type { Source } from './types'

// R3-T15 desktop entry: pick sources, name one metric and its condition, then
// let the server decide comparability. The UI never invents a verdict — it
// shows the server's grouping, its reason, and each item's own value/unit so a
// conflict or a unit mismatch cannot be read as agreement. Every item keeps its
// own condition and its server-resolved locator, so a reader confirms each
// observation (and where it came from) one by one instead of trusting one
// whole-group setting.
type Locator = {
  page?: number | null
  start?: number | null
  end?: number | null
  sheet?: string | null
  cell?: string | null
  phrase?: string | null
  occurrence?: number | null
}
type ComparisonItem = {
  metric: string
  condition: string
  value: number | null
  unit: string
  conversion_path?: string | null
  original_value?: number | null
  original_unit?: string | null
  source_id: string
  source_version_id: string
  locator?: Locator | null
  manual?: { value: number; reason: string } | null
  original_text?: string | null
  original_occurrence?: number | null
}
type ComparisonRow = { metric: string; verdict: string; reason: string | null; items: ComparisonItem[] }
type SavedComparison = { id: string; revision_id: string; revision_number: number; title: string }

const verdictLabel: Record<string, string> = {
  comparable: '可比', not_comparable: '不可直接比较', conflict: '数值冲突', unknown: '缺少数值',
}
const reasonLabel: Record<string, string> = {
  'condition mismatch': '条件不同', 'unit mismatch': '单位不同', 'value conflict': '同条件下数值冲突', 'missing value': '缺少测量值',
}
const MAX_SOURCES = 4

/** The server-resolved position of one observation, in words a reader can check
 *  against the original text or workbook. */
export function locatorLabel(locator: Locator | null | undefined): string {
  if (!locator) return ''
  if (locator.sheet || locator.cell) {
    return [locator.sheet, locator.cell].filter(Boolean).join('!')
  }
  const page = typeof locator.page === 'number' ? `第 ${locator.page} 页` : ''
  const span = typeof locator.start === 'number' && typeof locator.end === 'number'
    ? `字符 ${locator.start}–${locator.end}` : ''
  return [page, span].filter(Boolean).join(' · ')
}

export function ComparisonStudio({ notebookId, sources, renderSource, onChanged }: {
  notebookId: string
  sources: Source[]
  renderSource?: (sourceId: string, locator: Locator | null, onReturn: () => void) => ReactNode
  onChanged?: () => void
}) {
  const ready = sources.filter(source => source.status === 'ready')
  const [selected, setSelected] = useState<string[]>(() => ready.slice(0, 2).map(source => source.id))
  const [metric, setMetric] = useState('')
  const [condition, setCondition] = useState('')
  const [unit, setUnit] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [conditions, setConditions] = useState<Record<string, string>>({})
  const [spans, setSpans] = useState<Record<string, string>>({})
  const [rows, setRows] = useState<ComparisonRow[] | null>(null)
  const [saved, setSaved] = useState<SavedComparison | null>(null)
  const [opened, setOpened] = useState<{ sourceId: string; locator: Locator | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const titleOf = (sourceId: string) => ready.find(source => source.id === sourceId)?.title ?? sourceId.slice(0, 8)

  function toggle(sourceId: string) {
    setRows(null)
    setSelected(current => current.includes(sourceId)
      ? current.filter(id => id !== sourceId)
      : current.length >= MAX_SOURCES ? current : [...current, sourceId])
  }

  // A reader who sees more than one same-unit candidate types the exact span the
  // entry must verify; a malformed span is refused before any request is sent.
  function locatorFor(sourceId: string): Locator | null {
    const raw = spans[sourceId]?.trim() ?? ''
    if (!raw) return null
    const match = raw.match(/^(\d+)\s*[-–—,~]\s*(\d+)$/)
    if (!match) throw new Error(`「${titleOf(sourceId)}」的原文跨度格式应为“起-止”，例如 16-21`)
    const start = Number(match[1])
    const end = Number(match[2])
    if (end <= start) throw new Error(`「${titleOf(sourceId)}」的原文跨度无效：结束必须大于开始`)
    return { start, end }
  }

  async function submit(save: boolean) {
    if (busy) return
    if (!metric.trim()) { setError('请填写指标名称。'); return }
    if (!selected.length) { setError('请至少选择一份资料。'); return }
    setBusy(true); setError('')
    try {
      const items: ComparisonItem[] = []
      for (const sourceId of selected) {
        const source = ready.find(candidate => candidate.id === sourceId)
        if (!source) continue
        const versionId = source.version_id ?? (await request<{ source: { version_id: string | null } }>('GET', `/api/sources/${sourceId}`)).source.version_id
        if (!versionId) throw new Error(`「${source.title}」还没有可用的解析版本，无法比较。`)
        const raw = values[sourceId]?.trim() ?? ''
        const value = raw === '' ? null : Number(raw)
        if (raw !== '' && !Number.isFinite(value)) throw new Error(`「${source.title}」的值不是数字：${raw}`)
        // Each record confirms its own condition; an empty override follows the
        // group default the user typed once.
        const itemCondition = conditions[sourceId]?.trim() || condition.trim()
        items.push({
          metric: metric.trim(), condition: itemCondition, value, unit: unit.trim(),
          conversion_path: null, original_value: null,
          source_id: sourceId, source_version_id: versionId,
          locator: locatorFor(sourceId),
        })
      }
      const body: Record<string, unknown> = { items }
      if (save) body.save = {
        title: metric.trim() || undefined,
        comparison_id: saved?.id,
        base_revision_id: saved?.revision_id,
      }
      const result = await request<{ comparisons: ComparisonRow[]; saved?: SavedComparison }>(
        'POST', `/api/notebooks/${notebookId}/comparisons`, body,
      )
      setRows(result.comparisons)
      if (result.saved) setSaved(result.saved)
      onChanged?.()
    } catch (cause) {
      setRows(null)
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return <section className="comparison-studio" aria-label="跨资料比较">
    <p className="form-hint">选择资料，填写同一指标与实验条件。数值留空表示原文未测；服务端按条件分组，单位不同不会直接排名，冲突会并排保留。误差（±）、区间、不等号、复合单位和指数写法不会被当成单个测量值；同一资料出现多个同单位候选时，请填写原文跨度确认观测。</p>
    <fieldset className="comparison-sources">
      <legend>资料（最多 {MAX_SOURCES} 份）</legend>
      {ready.map(source => <label key={source.id} className="check-label">
        <input type="checkbox" checked={selected.includes(source.id)} onChange={() => toggle(source.id)}
          aria-label={`比较 ${source.title}`} />
        {source.title}
      </label>)}
      {!ready.length && <p className="form-hint">还没有已就绪的资料。</p>}
    </fieldset>
    <div className="comparison-fields">
      <label>指标<input value={metric} onChange={event => { setMetric(event.target.value); setRows(null) }} placeholder="例如：响应时间" /></label>
      <label>条件<input value={condition} onChange={event => { setCondition(event.target.value); setRows(null) }} placeholder="例如：干燥" /></label>
      <label>单位<input value={unit} onChange={event => { setUnit(event.target.value); setRows(null) }} placeholder="例如：ms" /></label>
    </div>
    {selected.length > 0 && <div className="comparison-values">
      {selected.map(sourceId => <div key={sourceId} className="comparison-record">
        <label>值 · {titleOf(sourceId)}
          <input inputMode="decimal" value={values[sourceId] ?? ''} placeholder="留空"
            onChange={event => { setValues(current => ({ ...current, [sourceId]: event.target.value })); setRows(null) }} />
        </label>
        <label>单独确认 · {titleOf(sourceId)}
          <input value={conditions[sourceId] ?? ''} placeholder="本资料的条件，留空沿用上方条件"
            onChange={event => { setConditions(current => ({ ...current, [sourceId]: event.target.value })); setRows(null) }} />
        </label>
        <label>原文跨度 · {titleOf(sourceId)}
          <input inputMode="numeric" value={spans[sourceId] ?? ''} placeholder="多个候选时填写，如 16-21"
            onChange={event => { setSpans(current => ({ ...current, [sourceId]: event.target.value })); setRows(null) }} />
        </label>
      </div>)}
    </div>}
    <div className="artifact-actions">
      <button type="button" className="button primary" disabled={busy || !selected.length} onClick={() => void submit(false)}>
        {busy ? '正在比较…' : '进行比较'}
      </button>
      <button type="button" className="button secondary" disabled={busy || !selected.length} onClick={() => void submit(true)}>
        {busy ? '正在处理…' : '保存比较'}
      </button>
    </div>
    {saved && <p className="form-hint" role="status">已保存“{saved.title}”为修订 {saved.revision_number}；再次保存会在该结果上追加修订。</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
    {rows && <div className="comparison-results" aria-label="比较结果">
      {!rows.length && <p className="form-hint">相同指标与条件的资料之间会形成比较行。</p>}
      {rows.map((row, index) => <article key={`${row.metric}:${index}`} className="comparison-row">
        <header>
          <strong>{row.metric}</strong>
          <span className="comparison-verdict" data-verdict={row.verdict}>{verdictLabel[row.verdict] ?? row.verdict}</span>
          {row.reason && <small>{reasonLabel[row.reason] ?? row.reason}</small>}
        </header>
        <ul>
          {row.items.map(item => <li key={`${item.source_id}:${item.condition}:${item.value}:${item.unit}:${locatorLabel(item.locator)}`}>
            <span className="comparison-source">{titleOf(item.source_id)}</span>
            <span>{item.condition || '未注明条件'}</span>
            <strong>{item.value === null ? '未测' : `${item.value} ${item.unit}`.trim()}</strong>
            {item.original_value !== null && item.original_value !== undefined &&
              <small>原值 {item.original_value} · 规则 {item.conversion_path || '未记录'}</small>}
            {item.original_text && <small className="comparison-original">原文「{item.original_text}」</small>}
            {item.locator && <small className="comparison-locator">{locatorLabel(item.locator)}</small>}
            {item.manual && <small>人工值 · {item.manual.reason}</small>}
            {renderSource && <button type="button" className="text-button small-text"
              onClick={() => setOpened({ sourceId: item.source_id, locator: item.locator
                ? { ...item.locator, phrase: item.original_text ?? null, occurrence: item.original_occurrence ?? null }
                : null })}>查看资料</button>}
          </li>)}
        </ul>
      </article>)}
    </div>}
    {opened && renderSource?.(opened.sourceId, opened.locator, () => setOpened(null))}
  </section>
}
