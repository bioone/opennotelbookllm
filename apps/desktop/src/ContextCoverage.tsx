import type { ReactNode } from 'react'
import './context-coverage.css'

type Interval = [number, number]
type CoverageSource = {
  source_id: string
  source_title: string
  version_id: string | null
  total_chunks: number
  sent_chunks: number
  clipped_chunks: number
  total_pages: number
  sent_pages: number[]
  unread_page_ranges: Interval[]
  unread_chunk_ranges: Interval[]
}
type StudioPlan = {
  version: 1
  task_kind: string
  focus: string
  partial: boolean
  partial_reasons: string[]
  sources: CoverageSource[]
  window: number
  request_estimate: number
  output_reserve: number
}
export type WithContextPlan<T> = T & { context_plan?: StudioPlan | null }
export type GuideReceipt = {
  plan_version: 1
  mode: 'partial' | 'complete'
  total_chunks: number
  sent_chunks: number
  clipped_chunks: number
  total_sections: number
  sent_sections: number
  sent_pages: number[]
  sent_chars: number
  window_tokens: number
  input_estimate: number
  output_reserve: number
}

// These are the original page labels. Never infer missing pages from a maximum
// page number, which can include pages with no extracted text.
function pageRanges(pages: number[]) {
  const ranges: Interval[] = []
  for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && last[1] + 1 === page) last[1] = page
    else ranges.push([page, page])
  }
  return formatRanges(ranges)
}

function formatRanges(ranges: Interval[]) {
  return ranges.map(([start, end]) => start === end ? start : `${start}–${end}`).join('、')
}

function chunks(sent: number, total: number, clipped: number) {
  return `已送出 ${sent}/${total} 个片段` +
    (clipped ? `，其中 ${clipped} 个仅送出部分正文` : '') +
    (sent < total ? `，另有 ${total - sent} 个未送出` : '')
}

function budget(window: number, input: number, output: number) {
  return <small>模型窗口 {window} token，输入估算 {input} token，预留输出 {output} token。</small>
}

function Coverage({ guide, partial, summary, children }: {
  guide?: boolean; partial: boolean; summary: string; children: ReactNode
}) {
  return <details className="material-coverage" data-testid={guide ? 'guide-coverage' : 'studio-coverage'}
    data-mode={partial ? 'partial' : 'complete'}>
    <summary tabIndex={0}>
      <strong>{partial ? '部分覆盖' : '完整覆盖'}</strong>
      <span>{summary}</span>
    </summary>
    <div className="material-coverage-detail">{children}</div>
  </details>
}

function unknownCoverage(guide = false) {
  return <p className="material-coverage" data-testid={guide ? 'guide-coverage' : 'studio-coverage'} data-mode="unknown">
    覆盖范围未知。此版本没有可用的选材记录。
  </p>
}

const reasonLabels: Record<string, string> = {
  window_budget: '模型窗口预算', excerpt_limit: '单个片段长度', selection_limit: '片段数量上限',
}

export function ContextCoverage({ plan }: { plan?: StudioPlan | null }) {
  if (plan?.version !== 1 || !plan.sources.length) return unknownCoverage()
  const total = plan.sources.reduce((sum, item) => sum + item.total_chunks, 0)
  const sent = plan.sources.reduce((sum, item) => sum + item.sent_chunks, 0)
  const clipped = plan.sources.reduce((sum, item) => sum + item.clipped_chunks, 0)
  const partial = plan.partial || sent < total || clipped > 0
  const reasons = plan.partial_reasons.map(key => reasonLabels[key]).filter(Boolean)
  return <Coverage partial={partial} summary={chunks(sent, total, clipped)}>
    {plan.focus && <p data-testid="coverage-focus">选材重点 · {plan.focus}</p>}
    {partial && reasons.length > 0 && <p>选材受限于{reasons.join('、')}。</p>}
    <ul>{plan.sources.map(item => <li key={item.source_id} data-testid="coverage-source">
      <strong>{item.source_title}</strong> · {chunks(item.sent_chunks, item.total_chunks, item.clipped_chunks)}
      {item.sent_pages.length > 0 && <p>取自第 {pageRanges(item.sent_pages)} 页</p>}
      {item.unread_page_ranges.length > 0 && <p>未送出第 {formatRanges(item.unread_page_ranges)} 页</p>}
      {item.unread_chunk_ranges.length > 0 && <p>未送出第 {formatRanges(item.unread_chunk_ranges)} 个片段</p>}
    </li>)}</ul>
    {budget(plan.window, plan.request_estimate, plan.output_reserve)}
  </Coverage>
}

export function GuideCoverage({ coverage }: { coverage?: GuideReceipt | null }) {
  if (coverage?.plan_version !== 1) return unknownCoverage(true)
  const { sent_chunks, total_chunks, clipped_chunks, sent_sections, total_sections } = coverage
  const partial = coverage.mode === 'partial' || sent_chunks < total_chunks || clipped_chunks > 0 || sent_sections < total_sections
  return <Coverage guide partial={partial} summary={chunks(sent_chunks, total_chunks, clipped_chunks)}>
    <p>生成时取自 {sent_sections}/{total_sections} 个章节或分段
      {sent_sections < total_sections && `，有 ${total_sections - sent_sections} 个未送出`}。</p>
    {coverage.sent_pages.length > 0 && <p>取自第 {pageRanges(coverage.sent_pages)} 页</p>}
    <p>送出正文共 {coverage.sent_chars} 字符，含片段间重复的文字。</p>
    {budget(coverage.window_tokens, coverage.input_estimate, coverage.output_reserve)}
  </Coverage>
}
