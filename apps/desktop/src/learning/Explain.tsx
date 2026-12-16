// R4-T14: the honest explanation of a learning state. Every claim shown here
// comes from the server projection: the exact evidence pair behind a promotion,
// the concrete reasons a promotion is held, the recall/comprehension/transfer
// vector, and the independent evidence a newer error marked for review. The
// panel never grades anything itself and never turns a self-report into
// evidence.
import type { Source } from '../types'

export type EvidenceDimension = {
  dimension: string; label: string; state: string
  independent_count: number; trusted_count: number
  latest_evidence_id: string | null; latest_at_ms: number | null
  review_required: boolean; reason: string
}
export type EvidenceConcept = {
  family: string; family_label: string; context: string; context_sources: string[]
  latest_kind: string; latest_at_ms: number; time_trusted: boolean
  independent_count: number; error_count: number
  review_required: boolean; review_reason: string; evidence_ids: string[]; reason: string
}
export type PromotionPair = {
  first_evidence_id: string; second_evidence_id: string
  first_at_ms: number; second_at_ms: number; gap_ms: number
  family_changed: boolean; context_changed: boolean
  first_family_label: string; second_family_label: string
  first_context_sources: string[]; second_context_sources: string[]
}
export type EvidenceVector = {
  state_model_version: number; rubric_version: number
  promotion: {
    state: string; policy_version: number; reason: string
    pair: PromotionPair | null; held: string[]; trusted_time_note: string
  }
  dimensions: EvidenceDimension[]
  concepts: EvidenceConcept[]
  unknowns: { evidence_id: string; question_id: string; kind: string; reasons: string[] }[]
}

const stateLabels: Record<string, string> = {
  not_assessed: '未评估', developing: '发展中', demonstrated: '已展示', needs_practice: '需练习',
}
const kindLabels: Record<string, string> = {
  independent: '独立正确', assisted: '提示后答对', unknown: '帮助未知',
  incorrect: '答错', reading: '阅读', self_rated: '自评',
}

function sourceLabel(ids: string[], sources: Source[]) {
  if (!ids.length) return '情境未知'
  return ids.map(id => sources.find(source => source.id === id)?.title ?? `来源 ${id.slice(0, 8)}`).join('、')
}

function stamp(ms: number) {
  return ms > 0 ? new Date(ms).toLocaleString('zh-CN') : '时间未知'
}

export function Explain({ vector, sources }: { vector?: EvidenceVector | null; sources: Source[] }) {
  if (!vector) return null
  const pair = vector.promotion.pair
  return <section className="learning-explain" aria-label="学习状态说明"
    data-state={vector.promotion.state} data-state-model={vector.state_model_version} data-rubric-version={vector.rubric_version}
    style={{ display: 'grid', gap: 8, border: '1px solid #d8e3d0', borderRadius: 8, padding: '10px 12px', background: '#f7faf3' }}>
    <header style={{ display: 'grid', gap: 3 }}>
      <h4 style={{ margin: 0 }}>为什么是这个状态：{stateLabels[vector.promotion.state] ?? vector.promotion.state}</h4>
      <p style={{ margin: 0 }} data-promotion-reason>{vector.promotion.reason}</p>
      <small>{vector.promotion.trusted_time_note}。自评、把握度和打开原文都不是独立证据。</small>
    </header>

    {pair && <div data-promotion-pair={`${pair.first_evidence_id}:${pair.second_evidence_id}`}
      style={{ display: 'grid', gap: 2, border: '1px solid #e3eadd', borderRadius: 7, padding: '8px 10px' }}>
      <strong>升级依据（两次独立正确）</strong>
      <span data-pair-first>第一次：{pair.first_family_label || '题族未知'} · {sourceLabel(pair.first_context_sources, sources)} · {stamp(pair.first_at_ms)}</span>
      <span data-pair-second>第二次：{pair.second_family_label || '题族未知'} · {sourceLabel(pair.second_context_sources, sources)} · {stamp(pair.second_at_ms)}</span>
      <span>间隔 {Math.round(pair.gap_ms / 3_600_000)} 小时 · {pair.family_changed ? '不同题族' : '同一题族'} · {pair.context_changed ? '跨情境' : '同一情境'}</span>
    </div>}

    {!pair && vector.promotion.held.length > 0 && <div style={{ display: 'grid', gap: 2 }}>
      <strong>暂不升级的原因</strong>
      <ul aria-label="未升级原因" style={{ margin: 0, paddingInlineStart: 18 }}>
        {vector.promotion.held.map((reason, index) => <li key={index} data-held-reason>{reason}</li>)}
      </ul>
    </div>}

    <div aria-label="三个维度" style={{ display: 'grid', gap: 6 }}>
      {vector.dimensions.map(item => <div key={item.dimension} data-dimension={item.dimension} data-dimension-state={item.state}
        style={{ display: 'grid', gap: 2, borderTop: '1px solid #e9efe3', paddingTop: 5 }}>
        <strong>{item.label}（{item.dimension}）</strong>
        <span>可核对的独立表现 {item.trusted_count} 次 / 共 {item.independent_count} 次 · 最近 {stamp(item.latest_at_ms ?? 0)}</span>
        <span>{item.reason}</span>
        {item.review_required && <strong role="status" data-dimension-review>出现了更新的错误，先复核这个维度</strong>}
      </div>)}
    </div>

    {vector.concepts.length > 0 && <div style={{ display: 'grid', gap: 4 }}>
      <strong>题族与情境</strong>
      <ul aria-label="题族与情境" style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
        {vector.concepts.map(item => <li key={`${item.family}:${item.context}`} data-concept-family={item.family}
          data-concept-review={String(item.review_required)} data-context-sources={item.context_sources.join(',')}
          style={{ display: 'grid', gap: 2, border: '1px solid #e3eadd', borderRadius: 7, padding: '7px 9px' }}>
          <span>{item.family_label || '题族未知'} · {sourceLabel(item.context_sources, sources)}</span>
          <span>最近 {kindLabels[item.latest_kind] ?? item.latest_kind}{item.time_trusted ? '' : '（提交时间无法核对）'} · 独立 {item.independent_count} · 错误 {item.error_count}</span>
          <span>{item.reason}</span>
          {item.review_required && <strong role="status" data-concept-review-reason>{item.review_reason}</strong>}
        </li>)}
      </ul>
    </div>}

    {vector.unknowns.length > 0 && <div style={{ display: 'grid', gap: 4 }}>
      <strong>未计入判定的记录</strong>
      <ul aria-label="未计入判定的记录" style={{ margin: 0, paddingInlineStart: 18 }}>
        {vector.unknowns.map(item => <li key={item.evidence_id} data-unknown-evidence={item.evidence_id}>
          {kindLabels[item.kind] ?? item.kind}：{item.reasons.join('；')}
        </li>)}
      </ul>
    </div>}
  </section>
}
