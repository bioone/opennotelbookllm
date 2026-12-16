import { useCallback, useEffect, useState } from 'react'
import { BarChart3, GitBranch, RotateCcw, Trash2 } from 'lucide-react'
import { errorMessage, request } from './api'
import { chartGeometry, readSeriesV2, rowsMatchSeries, SERIES_GEOMETRY, type SeriesV2 } from './data-tables/series'
import { InteractivePreview } from './InteractivePreview'
import type {
  AnalysisAggregateFunction, AnalysisChart, AnalysisChartKind, AnalysisFilterOperator,
  AnalysisResult, AnalysisStep, DataTableAnalysis, DataTableAnalysisReplay,
  DataTableAnalysisSummary, DataTableRevision, DataTableSummary, InteractiveArtifact,
} from './types'
import './analysis-panel.css'

// T24 desktop entry: build only the registered operations, run them against the
// revision shown, show what the server saved (result, input digest, steps) and
// replay it. The panel is the only place these requests are made; it never
// guesses a result and it shows the server's own refusal text.
const MAX_STEPS = 8
const opName: Record<AnalysisStep['op'], string> = {
  filter: '筛选', group_by: '分组', aggregate: '聚合', chart: '图表',
}
const revisionName: Record<DataTableRevision['origin'], string> = {
  generated: '从资料生成', manual_edit: '人工修订', restored: '恢复版本',
}
const operators: { value: AnalysisFilterOperator; label: string }[] = [
  { value: 'eq', label: '等于' }, { value: 'neq', label: '不等于' },
  { value: 'contains', label: '包含' }, { value: 'gt', label: '大于' }, { value: 'lt', label: '小于' },
]
const aggregates: { value: AnalysisAggregateFunction; label: string }[] = [
  { value: 'count', label: '计数' }, { value: 'sum', label: '求和' }, { value: 'mean', label: '平均值' },
  { value: 'min', label: '最小值' }, { value: 'max', label: '最大值' },
]
const chartKinds: { value: AnalysisChartKind; label: string }[] = [
  { value: 'bar', label: '柱状图' }, { value: 'line', label: '折线图' },
]

type StepPatch = {
  column?: string; operator?: AnalysisFilterOperator; value?: string
  function?: AnalysisAggregateFunction; kind?: AnalysisChartKind
}

function defaultStep(op: AnalysisStep['op'], columns: string[]): AnalysisStep {
  const column = columns[0] ?? ''
  if (op === 'filter') return { op, column, operator: 'eq', value: '' }
  if (op === 'group_by') return { op, column }
  if (op === 'aggregate') return { op, column, function: 'sum' }
  return { op: 'chart', kind: 'bar' }
}

function describeStep(step: AnalysisStep): string {
  if (step.op === 'filter') {
    const operator = operators.find(item => item.value === step.operator)?.label ?? step.operator
    return `筛选 · ${step.column} ${operator} ${step.value}`
  }
  if (step.op === 'group_by') return `分组 · ${step.column}`
  if (step.op === 'aggregate') {
    const fn = aggregates.find(item => item.value === step.function)?.label ?? step.function
    return `聚合 · ${step.column} ${fn}`
  }
  return `图表 · ${step.kind === 'bar' ? '柱状图' : '折线图'}`
}

// Analysis rows arrive as strings (the core formats numbers to six decimals),
// so display a numeric-looking cell as a number without changing non-numbers.
function cellText(text: string): string {
  return /^-?\d+(\.\d+)?$/.test(text) ? String(Number(text)) : text
}

function chartValue(value: number | null): string {
  return value === null ? '—' : String(Number(value.toFixed(6)))
}

// R4-T06: the renderer reads the versioned series the core materialized. A
// stored result without one (legacy) or whose table does not match its points
// is never guessed at: ResultView keeps the table and withholds the graph.
function ResultChart({ chart, series }: { chart: AnalysisChart; series: SeriesV2 }) {
  const geometry = chartGeometry(series)
  if (!geometry) {
    return <p className="form-hint" role="status" data-series-empty="true">所有分组的数值都缺失，图表无法绘制；数据表保留全部键。</p>
  }
  const kindName = chart.kind === 'bar' ? '柱状图' : '折线图'
  return <div className="an-chart" role="img" aria-label="分析图表" data-chart-kind={chart.kind}
    data-valid-count={series.valid_count} data-missing-count={series.missing_count}>
    <p className="an-chart-caption">图表 · {kindName} · 按「{chart.x}」分组 · 有效 {series.valid_count} / {series.points.length}</p>
    <svg viewBox={`0 0 ${geometry.width} ${geometry.height}`} aria-hidden="true">
      <line className="an-zero-axis" data-zero-axis="true" x1={SERIES_GEOMETRY.left} y1={geometry.zeroY}
        x2={geometry.width - SERIES_GEOMETRY.right} y2={geometry.zeroY} stroke="#c8d2dc" strokeDasharray="4 4" />
      {geometry.kind === 'line' && geometry.segments.map(segment =>
        <line key={`segment-${segment.from}-${segment.to}`} className="an-series-segment"
          data-from={segment.from} data-to={segment.to} x1={segment.x1} y1={segment.y1}
          x2={segment.x2} y2={segment.y2} stroke="#3b6ea5" strokeWidth={2} />)}
      {geometry.kind === 'line' && geometry.points.map(point => point.defined
        ? <circle key={`point-${point.index}`} className="an-series-point" data-point={point.index}
          data-point-key={point.key} data-value={point.value ?? undefined} data-missing="false"
          cx={point.x} cy={point.y} r={3} fill="#3b6ea5" />
        : <circle key={`point-${point.index}`} className="an-series-missing" data-point={point.index}
          data-point-key={point.key} data-missing="true" cx={point.x} cy={point.y} r={3}
          fill="none" stroke="#c8d2dc" />)}
      {geometry.kind === 'bar' && geometry.bars.map(bar =>
        <rect key={`bar-${bar.index}`} className="an-series-bar" data-point={bar.index}
          data-point-key={bar.key} data-value={bar.value} data-missing="false"
          x={bar.x} y={bar.y} width={bar.width} height={bar.height} fill="#3b6ea5" />)}
      {geometry.labels.map(label =>
        <text key={`label-${label.index}`} className="an-series-label" data-point={label.index}
          data-point-key={label.key} x={label.x} y={geometry.height - 10} textAnchor="middle"
          fontSize={11} fill="#5b6b7b">{label.key}</text>)}
    </svg>
    <ul className="an-line-labels">{series.points.map((point, index) =>
      <li key={point.key + index}>{point.key}：{chartValue(point.value)}</li>)}</ul>
  </div>
}

function ResultView({ result }: { result: AnalysisResult }) {
  // Only a complete versioned series with a matching table may be drawn; an
  // old result (no series_v2) falls back to the table instead of the graph.
  const series = readSeriesV2((result as unknown as { series_v2?: unknown }).series_v2)
  const consistent = series !== null && rowsMatchSeries(result.columns, result.rows, series)
  return <>
    {result.chart && !consistent && <p className="form-hint" role="status" data-chart-fallback="true">
      {series ? '图表与数据表逐点不一致，已只显示数据表。' : '此分析由旧版核心保存，图表语义无法核对；已只显示数据表。'}
    </p>}
    <div className="an-table-scroll">
      <table aria-label="分析结果表">
        <thead><tr>{result.columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>
        <tbody>{result.rows.map((row, rowIndex) => <tr key={rowIndex}>
          {row.map((cell, cellIndex) => <td key={cellIndex}>{cellText(cell)}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    {result.chart && series && consistent && <ResultChart chart={result.chart} series={series} />}
    {result.skipped_non_numeric > 0 &&
      <p className="form-hint">有 {result.skipped_non_numeric} 个非数值单元格没有参与聚合，公式按文本处理。</p>}
  </>
}

export function AnalysisPanel({ notebookId, table, revision, revisions, columns, onChanged, onClose }: {
  notebookId: string
  table: DataTableSummary
  revision: DataTableRevision
  revisions: DataTableRevision[]
  columns: string[]
  onChanged?: () => void
  onClose: () => void
}) {
  const base = `/api/notebooks/${notebookId}/data-table-analyses`
  const [steps, setSteps] = useState<AnalysisStep[]>([])
  const [analysisRevision, setAnalysisRevision] = useState(revision.id)
  const [current, setCurrent] = useState<DataTableAnalysis | null>(null)
  const [replay, setReplay] = useState<DataTableAnalysisReplay | null>(null)
  const [history, setHistory] = useState<DataTableAnalysisSummary[]>([])
  const [artifactTitle, setArtifactTitle] = useState('')
  const [artifact, setArtifact] = useState<InteractiveArtifact | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [historyError, setHistoryError] = useState('')

  const loadHistory = useCallback(async () => {
    try {
      const list = await request<DataTableAnalysisSummary[]>('GET', base)
      setHistory(list.filter(item => item.table_id === table.id))
      setHistoryError('')
    } catch (cause) { setHistoryError(errorMessage(cause)) }
  }, [base, table.id])

  useEffect(() => { void loadHistory() }, [loadHistory])

  const revisionNumber = (id: string) => revisions.find(item => item.id === id)?.revision_number

  function patch(index: number, change: StepPatch) {
    setCurrent(null); setReplay(null); setArtifact(null)
    setSteps(items => items.map((step, position) =>
      position === index ? ({ ...step, ...change } as AnalysisStep) : step))
  }
  function addStep(op: AnalysisStep['op']) {
    setCurrent(null); setReplay(null); setArtifact(null)
    setSteps(items => {
      if (items.length >= MAX_STEPS) return items
      const step = defaultStep(op, columns)
      return op === 'filter' ? [step, ...items] : [...items, step]
    })
  }
  function removeStep(index: number) {
    setCurrent(null); setReplay(null); setArtifact(null)
    setSteps(items => items.filter((_, position) => position !== index))
  }

  async function run() {
    if (busy) return
    if (!steps.length) { setError('请先添加至少一个分析步骤。'); return }
    setBusy(true); setError('')
    try {
      const saved = await request<DataTableAnalysis>('POST', base, {
        table_id: table.id, revision_id: analysisRevision, steps,
      })
      setCurrent(saved); setReplay(null); setArtifact(null)
      await loadHistory()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function loadSaved(id: string) {
    if (busy) return
    setBusy(true); setError('')
    try {
      const saved = await request<DataTableAnalysis>('GET', `/api/data-table-analyses/${id}`)
      setCurrent(saved); setSteps(saved.steps); setAnalysisRevision(saved.revision_id)
      setReplay(null); setArtifact(null)
      if (!artifactTitle) setArtifactTitle(`${table.title} · 离线成果`)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function replayAnalysis() {
    if (!current || busy) return
    setBusy(true); setError('')
    try {
      const outcome = await request<DataTableAnalysisReplay>('POST', `/api/data-table-analyses/${current.id}/replay`, {})
      setReplay(outcome)
      setCurrent({ ...current, result: outcome.result, input_digest: outcome.input_digest })
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function createArtifact() {
    if (!current || busy) return
    setBusy(true); setError('')
    try {
      const title = artifactTitle.trim() || `${table.title} · 离线成果`
      const created = await request<InteractiveArtifact>('POST', `/api/notebooks/${notebookId}/interactive-artifacts`, {
        title, analysis_id: current.id, template: 'chart_table_v1',
      })
      setArtifact(created)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  const hasFilter = steps.some(step => step.op === 'filter')
  const hasGroup = steps.some(step => step.op === 'group_by')
  return <section className="an-panel" aria-label="受限分析">
    <header className="an-head">
      <div>
        <h3><BarChart3 size={17} aria-hidden="true" /> 受限分析</h3>
        <p className="an-scope" data-scope-table={table.id} data-scope-revision={analysisRevision}>
          范围：数据表《{table.title}》· 第 {revisionNumber(analysisRevision) ?? '?'} 版 · 版本 {analysisRevision.slice(0, 8)}
        </p>
      </div>
      <button type="button" className="button secondary" onClick={onClose}>返回数据表</button>
    </header>
    <p className="form-hint">只运行服务端注册的筛选、分组、聚合、图表操作，最多 {MAX_STEPS} 步；表格里的公式按文本处理，不会执行。</p>

    <fieldset className="an-builder">
      <legend>分析步骤（{steps.length} / {MAX_STEPS}）</legend>
      {!steps.length && <p className="form-hint">还没有步骤。添加后点击「运行分析」。</p>}
      {steps.map((step, index) => <div className="an-step" key={`${index}:${step.op}`}>
        <div className="an-step-head"><strong>第 {index + 1} 步</strong><span>{opName[step.op]}</span>
          <button type="button" className="icon-button mini" aria-label={`删除第 ${index + 1} 步`}
            disabled={busy} onClick={() => removeStep(index)}><Trash2 size={12} /></button>
        </div>
        <div className="an-fields">
          {step.op === 'filter' && <>
            <label>筛选列<input list={`an-columns-${index}`} value={step.column} disabled={busy}
              onChange={event => patch(index, { column: event.target.value })} />
              <datalist id={`an-columns-${index}`}>{columns.map(column => <option key={column} value={column} />)}</datalist>
            </label>
            <label>筛选操作符<select value={step.operator} disabled={busy}
              onChange={event => patch(index, { operator: event.target.value as AnalysisFilterOperator })}>
              {operators.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select></label>
            <label>筛选值<input value={step.value} disabled={busy}
              onChange={event => patch(index, { value: event.target.value })} /></label>
          </>}
          {step.op === 'group_by' && <label>分组列<input list={`an-columns-${index}`} value={step.column} disabled={busy}
            onChange={event => patch(index, { column: event.target.value })} />
            <datalist id={`an-columns-${index}`}>{columns.map(column => <option key={column} value={column} />)}</datalist>
          </label>}
          {step.op === 'aggregate' && <>
            <label>聚合列<input list={`an-columns-${index}`} value={step.column} disabled={busy}
              onChange={event => patch(index, { column: event.target.value })} />
              <datalist id={`an-columns-${index}`}>{columns.map(column => <option key={column} value={column} />)}</datalist>
            </label>
            <label>聚合函数<select value={step.function} disabled={busy}
              onChange={event => patch(index, { function: event.target.value as AnalysisAggregateFunction })}>
              {aggregates.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select></label>
          </>}
          {step.op === 'chart' && <label>图表类型<select value={step.kind} disabled={busy}
            onChange={event => patch(index, { kind: event.target.value as AnalysisChartKind })}>
            {chartKinds.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select></label>}
        </div>
      </div>)}
      <div className="an-add">
        <button type="button" disabled={busy || steps.length >= MAX_STEPS || hasFilter} onClick={() => addStep('filter')}>添加筛选步骤</button>
        <button type="button" disabled={busy || steps.length >= MAX_STEPS || hasGroup} onClick={() => addStep('group_by')}>添加分组步骤</button>
        <button type="button" disabled={busy || steps.length >= MAX_STEPS} onClick={() => addStep('aggregate')}>添加聚合步骤</button>
        <button type="button" disabled={busy || steps.length >= MAX_STEPS} onClick={() => addStep('chart')}>添加图表步骤</button>
      </div>
      <label>分析版本<select value={analysisRevision} disabled={busy}
        onChange={event => { setAnalysisRevision(event.target.value); setCurrent(null); setReplay(null); setArtifact(null) }}>
        {revisions.map(item => <option key={item.id} value={item.id}>第 {item.revision_number} 版 · {revisionName[item.origin]}</option>)}
      </select></label>
      <div className="an-actions">
        <button type="button" className="button primary" disabled={busy || !steps.length} onClick={() => void run()}>
          {busy ? '正在运行…' : '运行分析'}
        </button>
      </div>
    </fieldset>
    {error && <p className="error-box" role="alert">{error}</p>}
    {!current && !error && <p className="form-hint">运行后，这里会显示结果、服务端保存的输入摘要与步骤。</p>}

    {current && <section className="an-result" aria-label="分析结果" data-analysis-id={current.id}>
      <div className="an-result-head">
        <h4>分析结果</h4>
        <span className="an-digest">输入摘要 <code data-digest={current.input_digest}>{current.input_digest}</code></span>
      </div>
      <p className="an-result-scope">作用版本：第 {revisionNumber(current.revision_id) ?? '?'} 版 · {current.revision_id.slice(0, 8)}；服务端保存为分析 {current.id.slice(0, 8)}。</p>
      <ol className="an-saved-steps" aria-label="保存的分析步骤">
        {current.steps.map((step, index) => <li key={index}>{describeStep(step)}</li>)}
      </ol>
      <ResultView result={current.result} />
      <div className="an-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={() => void replayAnalysis()}>
          <RotateCcw size={13} />重放分析
        </button>
      </div>
      {replay && <p className="an-replay-ok" role="status">重放结果与保存结果一致（输入摘要 {replay.input_digest.slice(0, 12)}…，同一版本同一组步骤）。</p>}

      <fieldset className="an-artifact">
        <legend>离线交互成果</legend>
        <p className="form-hint">把这次分析渲染成固定的 chart_table_v1 静态页面：没有脚本、没有网络请求，离线也能打开。</p>
        <label>成果标题<input value={artifactTitle} disabled={busy} placeholder={`${table.title} · 离线成果`}
          onChange={event => setArtifactTitle(event.target.value)} /></label>
        <div className="an-actions">
          <button type="button" className="button primary" disabled={busy} onClick={() => void createArtifact()}>
            <GitBranch size={13} />创建交互成果
          </button>
        </div>
      </fieldset>
      {artifact && <InteractivePreview initialArtifact={artifact} />}
    </section>}

    <section className="an-history" aria-label="已保存的分析">
      <h4>本数据表已保存的分析</h4>
      {historyError && <p className="error-box" role="alert">{historyError}</p>}
      {!history.length && !historyError && <p className="form-hint">这个数据表还没有已保存的分析。</p>}
      {history.length > 0 && <ul>{history.map(item => <li key={item.id}>
        <span>{new Date(item.created_at).toLocaleString('zh-CN')}</span>
        <span>第 {revisionNumber(item.revision_id) ?? '?'} 版</span>
        <code>{item.input_digest.slice(0, 12)}…</code>
        <button type="button" className="text-button" disabled={busy}
          aria-label={`载入分析 ${item.id.slice(0, 8)}`} onClick={() => void loadSaved(item.id)}>载入</button>
      </li>)}</ul>}
    </section>
  </section>
}
