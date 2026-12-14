import { useCallback, useRef } from 'react'
import { BookMarked, BookOpen, Check, Copy, Sparkles } from 'lucide-react'
import { AnswerOutcomeNotice, committedAnswer } from './AnswerOutcomeNotice'
import { TurnChatSettings } from './ChatPreferences'
import { Markdown, citationTag, citationTitle } from './CitationMarkdown'
import type { Citation, ContextPlan, Message } from './types'

type Props = {
  message: Message
  plan?: ContextPlan
  copied: boolean
  onCitation: (citation: Citation, message: Message) => void
  onSave: (message: Message) => void
  onCopy: (message: Message) => Promise<void>
}

export function MessageRow({ message, plan, copied, onCitation, onSave, onCopy }: Props) {
  // Keep the inline button mounted through notification polls and draft changes.
  // The callback and its message now live only as long as this row.
  const open = useRef(onCitation)
  open.current = onCitation
  const showCitation = useCallback((citation: Citation) => open.current(citation, message), [message])
  const assistant = message.role === 'assistant'
  const { citations, content, answer_outcome } = message
  return <article data-message-id={message.id} className={`message ${message.role}`}>
    <div className="message-avatar">{assistant ? <Sparkles size={15} /> : '我'}</div>
    <div className="message-body">
      <div className="message-author">{assistant ? '研究助手' : '你'}</div>
      <Markdown citations={citations} onCitation={showCitation}>
        {assistant ? committedAnswer(content, citations.length, answer_outcome) : content}
      </Markdown>
      {assistant && <AnswerOutcomeNotice outcome={answer_outcome} content={content} references={citations.length} scope="本轮所选材料" />}
      {assistant && <TurnChatSettings settings={message.chat_settings} />}
      <ContextCoverageNotice plan={plan} />
      {citations.length > 0 && <div className="citation-list">{citations.map(citation =>
        <button key={citation.label} className="citation-chip" onClick={() => showCitation(citation)} title={citationTitle(citation)}>
          <span>{citation.label}</span>{citationTitle(citation)}{citationTag(citation) && <small>{citationTag(citation)}</small>}
        </button>)}</div>}
      {assistant && <div className="message-actions">
        <button onClick={() => onSave(message)}><BookMarked size={13} />保存为笔记</button>
        <button aria-label="复制回答" onClick={() => void onCopy(message)}>
          {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : '复制'}
        </button>
      </div>}
    </div>
  </article>
}

// T06. What the turn actually read. The core measures the request in UTF-8 bytes
// with one byte counted as one token, so every number here is an estimate and
// says so; the section list is what makes a whole-document answer auditable. The
// plan is computed per turn and is not stored with the answer, so reopening a
// session shows nothing here — see docs/validation.md.
const COVERAGE_MODE: Record<ContextPlan['coverage']['mode'], string> = {
  complete: '整篇已送出',
  full_text: '全文上下文模式',
  ranked_with_tail: '按相关度选取，另补了来源结尾',
  ranked: '仅按相关度选取，未覆盖全部章节',
  unmapped: '没有可报告的章节结构',
}

function ContextCoverageNotice({ plan }: { plan?: ContextPlan }) {
  if (!plan) return null
  const { coverage, estimate } = plan
  const named = (row: ContextPlan['coverage']['sections'][number]) => row.page !== null
    ? `第 ${row.page} 页`
    : row.kind === 'note' || row.kind === 'insight' ? row.source_title : `第 ${row.first_ordinal + 1}–${row.last_ordinal + 1} 段`
  return <div className="context-coverage" role="status" data-testid="context-coverage"
    data-mode={coverage.mode} data-sections-covered={coverage.sections_covered}
    data-sections-total={coverage.sections_total} data-tail-covered={String(coverage.tail_covered)}
    data-swaps={coverage.coverage_swaps}>
    <BookOpen size={13} />
    <div>
      <p className="context-coverage-head">{COVERAGE_MODE[coverage.mode] ?? coverage.mode}<span>{coverage.sections_covered}/{coverage.sections_total} 节</span>{coverage.tails_total > 0 && coverage.tail_covered && <span>含来源结尾</span>}</p>
      <p className="context-coverage-sections">{coverage.sections.length
        ? `这次读过：${coverage.sections.map(named).join('、')}${coverage.sections_truncated ? '（列表已截断，上面的计数仍然完整）' : ''}`
        : '这次没有送出可报告的章节。'}</p>
      {coverage.coverage_swaps > 0 && <p className="form-hint">为读到来源结尾，换出了 {coverage.coverage_swaps} 条靠前的证据。</p>}
      <p className="form-hint">按字节估算：输入预算 {estimate.input_budget_tokens}，本轮约 {estimate.request_estimate_tokens}，余量约 {estimate.margin_estimate_tokens}。1 字节按 1 token 计，不是供应商 tokenizer 的精确 token 数。</p>
    </div>
  </div>
}
