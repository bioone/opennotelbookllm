import { useEffect, useRef, useState } from 'react'
import { Eye, RotateCcw, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from '../api'

// R4-T16. The per-concept depth switch for the learning reader.
//
// The switch never guesses: every click first asks the core for a preview of
// what the choice would emphasize or simplify, which memory entries it would
// use and the request-cost delta. Only the explicit "应用这次选择" writes the
// directions; "撤销全部" clears them and leaves the article untouched. The
// component renders plain JSON from the local core only — no model call, no
// external resource.

export type ReaderLevelName = 'brief' | 'core' | 'deep'

export type DepthConceptPlan = {
  id: string
  statement: string
  qualification: string
  caveatFixed: boolean
  knowledge: { state: string; independent?: number; assisted?: number; unknown?: number; objectiveId?: string }
  selfReport: { state: string; basis?: string[] }
  currentDepth: ReaderLevelName
  proposedDepth: ReaderLevelName
  origin: string
  basis: string[]
  emphasis: string[]
  simplified: string[]
  why: string[]
}

export type ReaderDepthPlan = {
  plan: {
    minutes: number
    mode: string
    defaultDepth: ReaderLevelName
    applied: boolean
    estimate: { unit: string; current: number; proposed: number; delta: number; note?: string }
    ignored: { signal: string; reason: string }[]
    memory: { enabled: boolean; degraded?: boolean; used: { id: string; reason: string }[]; refused: { id: string; reason: string }[]; count: number }
    events: { at_ms?: number; conceptId: string; from: string; to: string; action: string }[]
    stored: { conceptId: string; depth: ReaderLevelName; origin: string; updatedMs?: number }[]
    specDigest?: string
  }
  concepts: DepthConceptPlan[]
}

const depthLabels: Record<ReaderLevelName, string> = { brief: '速读', core: '精读', deep: '深读' }
const knowledgeLabels: Record<string, string> = {
  independent: '已有独立解释',
  assisted: '只有带帮助的作答',
  attempted: '有未完成作答',
  unassessed: '尚无客观证据',
}
const selfReportLabels: Record<string, string> = {
  self_reported_known: '自评已知',
  wants_deep: '自评想深入',
  wants_brief: '自评想简明',
  none: '无自评',
}

/** One article-scoped depth switch. `onPlan` receives every computed or
 *  applied plan so the reader can render the per-concept layers immediately. */
export function DepthSwitch({ artifactId, revisionId, level, onPlan }: {
  artifactId: string
  revisionId: string
  level: ReaderLevelName
  onPlan?: (plan: ReaderDepthPlan) => void
}) {
  const [notebookId, setNotebookId] = useState('')
  const [plan, setPlan] = useState<ReaderDepthPlan | null>(null)
  const [pending, setPending] = useState<Record<string, ReaderLevelName>>({})
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [open, setOpen] = useState(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    let current = true
    setError('')
    ;(async () => {
      const detail = await request<{ artifact: { notebook_id: string } }>('GET', `/api/artifacts/${artifactId}`)
      const loaded = await request<ReaderDepthPlan>('GET',
        `/api/notebooks/${detail.artifact.notebook_id}/reading-depth?artifact_id=${artifactId}&revision_id=${revisionId}&default_depth=${level}`)
      if (!current) return
      setNotebookId(detail.artifact.notebook_id)
      setPlan(loaded)
      onPlan?.(loaded)
    })().catch(cause => { if (current) setError(errorMessage(cause)) })
    return () => { current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactId, revisionId, level])

  const concepts = plan?.concepts ?? []
  const stored = plan?.plan.stored ?? []

  function depthUrl() {
    return `/api/notebooks/${notebookId}/reading-depth`
  }

  async function previewChoice(conceptId: string, depth: ReaderLevelName) {
    if (!notebookId || busy) return
    const next = { ...pending, [conceptId]: depth }
    setBusy(true); setError(''); setNotice('')
    try {
      const preview = await request<ReaderDepthPlan>('POST', `/api/notebooks/${notebookId}/context-preview`, {
        artifact_id: artifactId, revision_id: revisionId, default_depth: level,
        choices: Object.entries(next).map(([concept_id, value]) => ({ concept_id, depth: value })),
      })
      if (!alive.current) return
      setPending(next); setPlan(preview); onPlan?.(preview)
      setNotice('这是预览：确认后再应用，文章本身不会改变。')
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function apply() {
    if (!notebookId || busy || !dirty) return
    setBusy(true); setError(''); setNotice('')
    try {
      const applied = await request<ReaderDepthPlan>('POST', depthUrl(), {
        artifact_id: artifactId, revision_id: revisionId, default_depth: level,
        choices: Object.entries(pending).map(([concept_id, depth]) => ({ concept_id, depth })),
      })
      if (!alive.current) return
      setPlan(applied); setPending({}); setDirty(false); onPlan?.(applied)
      setNotice('已应用按概念的阅读深度；可以随时切回或撤销全部。')
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function reset() {
    if (!notebookId || busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      const cleared = await request<ReaderDepthPlan>('DELETE', depthUrl())
      if (!alive.current) return
      setPlan(cleared); setPending({}); setDirty(false); onPlan?.(cleared)
      setNotice('已撤销全部阅读深度；下一个请求不再带任何个性化。')
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  if (error && !plan) return <p className="form-hint" role="alert">阅读深度不可用：{error}</p>
  if (!plan) return <p className="form-hint" role="status">正在读取阅读深度…</p>
  const changed = concepts.filter(concept => concept.currentDepth !== concept.proposedDepth)
  const delta = plan.plan.estimate.delta

  return <section aria-label="按概念的阅读深度" data-testid="depth-switch" className="depth-switch"
    data-applied={plan.plan.applied ? 'true' : 'false'} data-dirty={dirty ? 'true' : 'false'}>
    <header style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
      <strong style={{ fontSize: 13 }}><Eye size={13} aria-hidden="true" /> 按概念调深度</strong>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" className="button secondary small" disabled={busy} onClick={() => setOpen(value => !value)}>
          {open ? '收起预览' : '查看预览'}
        </button>
        <button type="button" className="button primary small" disabled={busy || !dirty} onClick={() => void apply()}>应用这次选择</button>
        <button type="button" className="button secondary small" disabled={busy || (!stored.length && !concepts.some(concept => concept.currentDepth !== 'core'))}
          onClick={() => void reset()}><RotateCcw size={12} />撤销全部</button>
      </div>
    </header>
    {notice && <p className="form-hint" role="status" style={{ margin: '6px 0 0' }}>{notice}</p>}
    {error && <p className="error-box" role="alert" style={{ margin: '6px 0 0' }}>{error}</p>}
    {open && <div style={{ marginTop: 8 }}>
      <p className="form-hint" style={{ margin: '0 0 6px' }}>
        <ShieldCheck size={12} aria-hidden="true" /> 事实、限定与证据不随深度改变；速读只是折叠解释，并在原处说明省略了什么。
      </p>
      <p className="form-hint" style={{ margin: '0 0 6px' }} data-testid="depth-estimate">
        预测变化 {changed.length} 处 · 请求成本 {delta > 0 ? '+' : ''}{delta} {plan.plan.estimate.unit}（估算）
      </p>
      {concepts.map(concept => <div key={concept.id} data-concept-id={concept.id} data-origin={concept.origin}
        className="depth-switch-row">
        <p style={{ margin: 0, fontWeight: 600 }}>{concept.statement.slice(0, 90)}{concept.statement.length > 90 ? '…' : ''}</p>
        <p className="form-hint" style={{ margin: '2px 0' }}>
          {knowledgeLabels[concept.knowledge.state] ?? concept.knowledge.state} · 自评：{selfReportLabels[concept.selfReport.state] ?? concept.selfReport.state}
          {concept.origin === 'derived' ? ' · 建议来源：学习证据' : concept.origin === 'user' ? ' · 来源：你的选择' : ''}
        </p>
        <div role="group" aria-label={`${concept.statement.slice(0, 24)} 的深度`} style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {(['brief', 'core', 'deep'] as ReaderLevelName[]).map(depth => <button key={depth} type="button"
            className="button secondary small" aria-pressed={concept.proposedDepth === depth} disabled={busy}
            data-depth-choice={depth}
            onClick={() => { setDirty(true); void previewChoice(concept.id, depth) }}>{depthLabels[depth]}</button>)}
          <span className="form-hint" style={{ alignSelf: 'center' }}>
            当前 {depthLabels[concept.currentDepth]} → 预览 {depthLabels[concept.proposedDepth]}
            {concept.simplified.length ? ` · 折叠 ${concept.simplified.length} 项` : ''}
          </span>
        </div>
        {concept.why.length > 0 && <ul className="form-hint" style={{ margin: '2px 0 0', paddingLeft: 18 }}>
          {concept.why.map((reason, index) => <li key={index}>{reason}</li>)}
        </ul>}
      </div>)}
      {plan.plan.ignored.length > 0 && <div data-testid="depth-ignored">
        <p style={{ margin: '6px 0 2px', fontSize: 13 }}>已忽略的阅读信号</p>
        <ul className="form-hint" style={{ margin: 0, paddingLeft: 18 }}>
          {plan.plan.ignored.map(item => <li key={item.signal}>{item.signal}：{item.reason}</li>)}
        </ul>
      </div>}
      {plan.plan.memory.enabled && plan.plan.memory.used.length > 0 && <p className="form-hint" style={{ margin: '6px 0 0' }} data-testid="depth-memory">
        使用了 {plan.plan.memory.used.length} 条学习记忆：{plan.plan.memory.used.map(item => item.id.slice(0, 8)).join('、')}
      </p>}
    </div>}
  </section>
}
