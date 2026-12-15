// phase-3 task-lessons: prerequisite relations, the personalized study path
// and the continue-learning entry inside the learning-goals panel.
//
// Knowledge points are the existing versioned learning objectives. The server
// returns the graph, the ordered path with reason codes and the last recorded
// position; this panel only renders them, validates nothing locally, and opens
// the exact quiz, source citation or overview chapter the next step names. A
// cycle, self edge, dangling target or cross-notebook edge is refused by the
// server and its message is shown unchanged.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link2, RefreshCw, Trash2 } from 'lucide-react'
import { errorMessage, request } from './api'
import type {
  LearningContinue, LearningPath, LearningRelations, LearningStepTarget,
  SavedCitationResolution, SourceCitation,
} from './types'

const stateLabels: Record<string, string> = {
  not_assessed: '未评估', developing: '发展中', demonstrated: '已展示', needs_practice: '需练习',
}
const reasonLabels: Record<string, string> = {
  weak_point: '薄弱点', prerequisite: '先修', next: '下一步', due: '已到期',
}
const actionLabels: Record<string, string> = {
  independent_check: '独立检验', review: '到期复习', review_source: '回原文复习', continue_reading: '继续阅读',
}

type AttemptDetail = {
  result?: { feedback: { question_id: string; citations?: SourceCitation[] }[] }
}

function actionable(target: LearningStepTarget | null | undefined) {
  if (!target) return false
  if ((target.action === 'independent_check' || target.action === 'review') && target.quiz_id) return true
  if (target.action === 'review_source') {
    return Boolean(target.source_id && target.quiz_id && target.attempt_id && target.question_id)
  }
  return target.action === 'continue_reading' && Boolean(target.overview_id)
}

export function LearningPath({ notebookId, locked = false, reloadToken = 0, onOpenQuiz, onOpenSourceEvidence, onOpenOverview }: {
  notebookId: string
  locked?: boolean
  /** Bumped by the parent after it mutates an objective or binds evidence. */
  reloadToken?: number
  onOpenQuiz?: (quizId: string) => void
  onOpenSourceEvidence?: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  onOpenOverview?: (overviewId: string, chapterId?: string) => void
}) {
  const base = `/api/notebooks/${notebookId}`
  const alive = useRef(false)
  const [relations, setRelations] = useState<LearningRelations | null>(null)
  const [path, setPath] = useState<LearningPath | null>(null)
  const [continued, setContinued] = useState<LearningContinue | null>(null)
  const [dependentId, setDependentId] = useState('')
  const [prerequisiteId, setPrerequisiteId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  async function reload() {
    setBusy(true); setError('')
    try {
      const [relationData, pathData, continueData] = await Promise.all([
        request<LearningRelations>('GET', `${base}/learning-objectives/relations`),
        request<LearningPath>('GET', `${base}/learning-path`),
        request<LearningContinue>('GET', `${base}/learning-continue`),
      ])
      if (!alive.current) return
      setRelations(relationData); setPath(pathData); setContinued(continueData)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    void reload()
    // The parent bumps reloadToken after creating, editing, deleting or binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, reloadToken])

  async function addEdge(event: FormEvent) {
    event.preventDefault()
    if (!dependentId || !prerequisiteId) { setError('请选择后续目标和先修目标。'); return }
    setBusy(true); setError(''); setNotice('')
    try {
      const data = await request<LearningRelations & { created: number }>('POST',
        `${base}/learning-objectives/relations`, { dependent_id: dependentId, prerequisite_id: prerequisiteId })
      if (!alive.current) return
      setNotice(data.created > 0
        ? '已添加先修关系：先修目标必须先于后续目标学习。'
        : '这条先修关系已经存在，没有重复写入。')
      setDependentId(''); setPrerequisiteId('')
      await reload()
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function removeEdge(dependent: string, prerequisite: string) {
    setBusy(true); setError(''); setNotice('')
    try {
      const data = await request<LearningRelations & { removed: number }>('DELETE',
        `${base}/learning-objectives/relations/${dependent}/${prerequisite}`)
      if (!alive.current) return
      setNotice(data.removed > 0 ? '已删除先修关系，学习顺序已按当前掌握度重新计算。' : '这条先修关系已经不存在。')
      await reload()
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  // Every target is the server's own projection target: this panel never
  // invents a quiz, source or chapter, it only opens the one named.
  async function openTarget(target: LearningStepTarget) {
    setBusy(true); setError(''); setNotice('')
    try {
      if ((target.action === 'independent_check' || target.action === 'review') && target.quiz_id) {
        if (onOpenQuiz) onOpenQuiz(target.quiz_id)
        else if (alive.current) setNotice('请从学习目标面板打开关联测验。')
        return
      }
      if (target.action === 'review_source' && target.source_id && target.quiz_id && target.attempt_id && target.question_id) {
        if (!onOpenSourceEvidence) { if (alive.current) setNotice('当前面板没有打开原文的入口。'); return }
        const attempt = await request<AttemptDetail>('GET',
          `/api/notebooks/${notebookId}/quizzes/${target.quiz_id}/attempts/${target.attempt_id}`)
        const citation = (attempt.result?.feedback ?? []).find(item => item.question_id === target.question_id)?.citations?.[0]
        if (!citation) { if (alive.current) setNotice('这条证据没有可打开的原句引用。'); return }
        const resolution = await request<SavedCitationResolution & { citation: SourceCitation }>('GET',
          `/api/notebooks/${notebookId}/quizzes/${target.quiz_id}/attempts/${target.attempt_id}/questions/${target.question_id}/citations/${citation.label}/resolve`)
        if (alive.current) onOpenSourceEvidence(citation, resolution)
        return
      }
      if (target.action === 'continue_reading' && target.overview_id) {
        if (onOpenOverview) onOpenOverview(target.overview_id, target.chapter_id ?? undefined)
        else if (alive.current) setNotice('当前面板没有打开学习概览的入口。')
        return
      }
      if (alive.current) setNotice('这条建议暂时没有可在本面板打开的入口。')
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  const disabled = locked || busy
  const nodes = relations?.nodes ?? []
  const edges = relations?.edges ?? []
  const steps = path?.steps ?? []
  const titleOf = (id: string) => nodes.find(node => node.id === id)?.title ?? id
  const position = continued?.position ?? null
  const nextTarget = continued?.next ?? steps[0]?.next_step ?? null

  return <section className="learning-path" aria-label="学习路径"
    style={{ display: 'grid', gap: 12, borderTop: '1px solid #edf1e6', paddingTop: 10 }}>
    <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <h4 style={{ margin: 0 }}>学习路径与先修关系</h4>
      <button type="button" className="text-button" disabled={disabled} aria-label="刷新学习路径"
        onClick={() => void reload()}><RefreshCw size={13} />刷新</button>
    </header>
    <p className="form-hint" style={{ margin: 0 }}>
      学习顺序由服务端按先修关系和真实掌握度重新计算：先修目标在前，未满足的先修不会被跳过；薄弱点在同层中先学。
    </p>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}

    <section aria-label="继续学习" style={{ display: 'grid', gap: 6 }}>
      <h5 style={{ margin: 0 }}>继续学习</h5>
      {!continued
        ? <p role="status" style={{ margin: 0 }}>正在读取上次位置…</p>
        : continued.empty
          ? <p role="status" data-empty="true" style={{ margin: 0 }}>
            还没有学习记录。提交一次作答、给卡片评分或阅读一个概览章节后，这里会显示上次位置和下一步。
          </p>
          : <>
            {position
              ? <p role="status" aria-label="上次学习位置" data-kind={position.kind} data-at-ms={position.at_ms} style={{ margin: 0 }}>
                上次位置：{position.label}
              </p>
              : <p role="status" aria-label="上次学习位置" data-kind="none" style={{ margin: 0 }}>还没有可恢复的学习位置。</p>}
            {nextTarget && <p style={{ margin: 0 }}>
              下一步：{nextTarget.label}（{actionLabels[nextTarget.action] ?? nextTarget.action}）
            </p>}
            {nextTarget && !actionable(nextTarget) && <p className="form-hint" style={{ margin: 0 }}>
              这条下一步还没有可打开的测验证据或章节目标。
            </p>}
            {nextTarget && actionable(nextTarget) &&
              <div><button type="button" className="button primary" disabled={disabled} aria-label="继续学习"
                onClick={() => void openTarget(nextTarget)}>继续学习</button></div>}
          </>}
    </section>

    <form className="form" aria-label="添加先修关系" onSubmit={addEdge} style={{ gap: 10 }}>
      <h5 style={{ margin: 0 }}>先修关系</h5>
      <label>后续目标<select aria-label="后续目标" value={dependentId} disabled={disabled}
        onChange={event => { setDependentId(event.target.value); setError(''); setNotice('') }}>
        <option value="">请选择后续目标</option>
        {nodes.map(node => <option key={node.id} value={node.id}>{node.title}（第 {node.revision} 版）</option>)}
      </select></label>
      <label>先修目标<select aria-label="先修目标" value={prerequisiteId} disabled={disabled}
        onChange={event => { setPrerequisiteId(event.target.value); setError(''); setNotice('') }}>
        <option value="">请选择先修目标</option>
        {nodes.map(node => <option key={node.id} value={node.id}>{node.title}（第 {node.revision} 版）</option>)}
      </select></label>
      <footer><button type="submit" className="button primary" disabled={disabled || !dependentId || !prerequisiteId}>
        <Link2 size={14} />添加先修关系</button></footer>
      <p className="form-hint" style={{ margin: 0 }}>
        先修关系只在同一笔记本的目标之间建立。自依赖、循环、缺失目标或跨本目标都会被服务端拒绝；重复添加不会写第二条。
      </p>
    </form>

    <section aria-label="先修关系" style={{ display: 'grid', gap: 6 }}>
      <h5 style={{ margin: 0 }}>已建立的先修关系（{edges.length}）</h5>
      {!edges.length
        ? <p className="form-hint" style={{ margin: 0 }}>还没有先修关系。</p>
        : <ul aria-label="先修关系列表" style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
          {edges.map(edge => <li key={`${edge.dependent_id}:${edge.prerequisite_id}`}
            data-dependent-id={edge.dependent_id} data-prerequisite-id={edge.prerequisite_id}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span>{titleOf(edge.prerequisite_id)} → {titleOf(edge.dependent_id)}</span>
            <button type="button" className="text-button" disabled={disabled}
              aria-label={`删除先修关系 ${titleOf(edge.prerequisite_id)} → ${titleOf(edge.dependent_id)}`}
              onClick={() => void removeEdge(edge.dependent_id, edge.prerequisite_id)}>
              <Trash2 size={13} />删除
            </button>
          </li>)}
        </ul>}
    </section>

    <section aria-label="学习顺序" style={{ display: 'grid', gap: 6 }}>
      <h5 style={{ margin: 0 }}>推荐学习顺序（{steps.length}）</h5>
      {!path
        ? <p role="status" style={{ margin: 0 }}>正在计算学习顺序…</p>
        : !steps.length
          ? <p className="form-hint" style={{ margin: 0 }}>还没有学习目标，先在上方创建目标并建立先修关系。</p>
          : <ol aria-label="推荐学习顺序" style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
            {steps.map(step => <li key={step.objective_id} data-objective-id={step.objective_id}
              data-state={step.state} data-reasons={step.reasons.join(',')}
              style={{ display: 'grid', gap: 3, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
              <strong>{step.index + 1}. {step.title}</strong>
              <span data-reason-codes={step.reasons.join(',')}>
                原因：{step.reasons.map(code => reasonLabels[code] ?? code).join(' · ')}
              </span>
              <span>{step.reason}</span>
              <small>状态 {step.state}（{stateLabels[step.state] ?? step.state}）· 第 {step.revision} 版
                {step.prerequisite_ids.length ? ` · 先修 ${step.prerequisite_ids.map(titleOf).join('、')}` : ' · 无先修'}
                {step.dependent_ids.length ? ` · 后续 ${step.dependent_ids.map(titleOf).join('、')}` : ''}
              </small>
              <div><button type="button" className="text-button" disabled={disabled}
                aria-label={`路径下一步 ${step.title}`} onClick={() => void openTarget(step.next_step)}>
                {step.next_step.label}
              </button></div>
            </li>)}
          </ol>}
    </section>
  </section>
}
