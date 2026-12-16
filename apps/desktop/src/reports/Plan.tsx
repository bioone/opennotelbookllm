import type { ReportCoverageReceipt, ReportUnread } from '../ContextCoverage'
import { ReportCoverage } from '../ContextCoverage'

// R4-T12. The server-rendered plan, shown before generation so a person can
// change the purpose/depth/reader and confirm the outline. The component is
// intentionally presentation-only: the preview comes from
// `POST /api/notebooks/{id}/report-plans`, and the confirmed `digest` is sent
// back with the generation request. No model call is made by previewing.
export type PlanEvidenceBinding = {
  kind: 'source' | 'note'
  source_id?: string | null
  note_id?: string | null
  source_title: string
  source_version_id?: string | null
  version_legal?: boolean
  chunk_id?: string
  chunk_number?: number
  page?: number | null
  ref?: number | null
  relation?: string
  content_hash?: string
  updated_at?: string
}

export type PlanOutlineItem = {
  id: string
  heading: string
  question: string
  intent: 'frame' | 'difference' | 'evidence' | 'limits' | 'self_check' | 'decision' | 'unread' | string
  state: 'ready' | 'unresolved'
  evidence: PlanEvidenceBinding[]
  limits: string[]
  bridge?: string
}

export type PlanContradiction = {
  kind: 'different_conditions' | 'opposite_conclusion' | 'conflicting_values' | string
  question: string
  sides: { source_id: string; source_title: string; source_version_id?: string | null; text: string; conditions?: string[] }[]
  note: string
}

export type PlanNote = {
  note_id: string
  title: string
  ref?: number | null
  state: 'current' | 'edited' | 'deleted'
  read?: boolean
  excerpt?: string | null
  content_hash: string
}

export type PlanBudget = {
  tier: string
  calls_limit: number
  calls_planned: number
  input_limit: number
  output_limit: number
  input_effective: number
  output_effective: number
  input_used: number
  margin: number
  within_budget: boolean
}

export type ReportPlan = {
  version: 1
  digest: string
  kind: string
  purpose: string
  purpose_label: string
  depth: string
  reader: string
  question: string
  task_brief: {
    question: string
    purpose: string
    purpose_label: string
    reader: string
    comparable_conditions: string[]
    selection: string
  }
  budget: PlanBudget
  outline: PlanOutlineItem[]
  contradictions: PlanContradiction[]
  notes: PlanNote[]
  unread: ReportUnread[]
  coverage: ReportCoverageReceipt
  follow?: {
    addressed: { outline_id: string; heading: string; section_id: string; section_heading: string }[]
    missing: { outline_id: string; heading: string }[]
  }
}

const intentLabels: Record<string, string> = {
  frame: '问题', difference: '差异', evidence: '证据', limits: '边界',
  self_check: '自测', decision: '行动', unread: '未读',
}
const noteStateLabels: Record<PlanNote['state'], string> = {
  current: '与当前批注一致', edited: '批注已被修改（计划保留原引用）', deleted: '批注已删除（计划保留原引用）',
}

export function ReportPlanPreview({ plan, busy, onConfirm, onCancel }: {
  plan: ReportPlan
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return <section data-testid="report-plan-preview" data-digest={plan.digest} data-purpose={plan.purpose} data-depth={plan.depth}>
    <header>
      <h3>报告计划 · {plan.purpose_label} · {plan.depth}</h3>
      <p data-testid="plan-question">{plan.question}</p>
      <p>
        读者：{plan.reader}；
        可比条件：{plan.task_brief.comparable_conditions.join('、') || '未声明'}；
        {plan.task_brief.selection}
      </p>
    </header>

    {plan.contradictions.length > 0 && <div data-testid="plan-contradictions">
      <h4>先解释差异，不合并结论</h4>
      <ul>{plan.contradictions.map((item, index) => <li key={index} data-kind={item.kind}>
        {item.sides.map(side => `${side.source_title}：${side.text}`).join(' ↔ ')}
        <p>{item.note}</p>
      </li>)}</ul>
    </div>}

    <ol data-testid="plan-outline">
      {plan.outline.map(item => <li key={item.id} data-outline-id={item.id} data-intent={item.intent} data-state={item.state}>
        <strong>{item.heading}</strong>
        <small>（{intentLabels[item.intent] ?? item.intent}{item.state === 'unresolved' ? ' · 未解' : ''}）</small>
        <p>{item.question}</p>
        {item.evidence.length > 0 && <ul>{item.evidence.map((entry, index) => <li key={index} data-binding-kind={entry.kind}>
          {entry.kind === 'note' ? `批注《${entry.source_title}》（只读）` : `资料《${entry.source_title}》`}
          {entry.kind === 'source' && (entry.version_legal === false
            ? ' · 没有可用的来源版本'
            : entry.chunk_number ? ` · 第 ${entry.chunk_number} 个片段` : '')}
        </li>)}</ul>}
        {item.limits.length > 0 && <p data-testid="plan-limits">必须保留：{item.limits.join('；')}</p>}
      </li>)}
    </ol>

    {plan.notes.length > 0 && <div data-testid="plan-notes">
      <h4>我的批注（只读证据）</h4>
      <ul>{plan.notes.map(note => <li key={note.note_id} data-note-state={note.state}>
        <strong>{note.title}</strong> · {noteStateLabels[note.state]}
        {note.ref ? ` · 证据 [${note.ref}]` : ' · 未送入本次证据'}
      </li>)}</ul>
    </div>}

    <ReportCoverage coverage={plan.coverage} />

    <p data-testid="plan-budget">
      预算 {plan.budget.tier}：调用 {plan.budget.calls_planned}/{plan.budget.calls_limit}，
      输入 {plan.budget.input_used}/{plan.budget.input_limit} 字节估算，
      输出预留 {plan.budget.output_effective}
      {plan.budget.within_budget ? '' : '（超出上限，需要降低深度或缩小范围）'}
    </p>

    {plan.follow && <p data-testid="plan-follow">
      大纲落实：{plan.follow.addressed.length} 项写入小节，{plan.follow.missing.length} 项仍未写入。
    </p>}

    <footer>
      <button type="button" disabled={busy} onClick={onConfirm}>确认大纲并生成</button>
      <button type="button" disabled={busy} onClick={onCancel}>取消</button>
    </footer>
  </section>
}
