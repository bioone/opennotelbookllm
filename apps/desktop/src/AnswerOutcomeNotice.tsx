import { AlertCircle, GitFork } from 'lucide-react'
import { INSUFFICIENT_MARKER, type AnswerOutcomeKind, type StoredAnswerOutcome } from './types'
import './answer-outcome.css'

function statusOf(outcome: StoredAnswerOutcome | null | undefined, content: string, references: number): AnswerOutcomeKind {
  const status = typeof outcome === 'object' ? outcome?.kind : outcome
  switch (status) {
    case 'answered': case 'cited': return 'cited'
    case 'insufficient': case 'insufficient_evidence': return 'insufficient_evidence'
    case 'partial': case 'partial_evidence': return 'partial_evidence'
    case 'conflict': case 'conflicting_evidence': return 'conflicting_evidence'
    case 'model_omitted_citations': return status
    case 'legacy_unverified': return 'legacy_unverified'
    default:
      // A reference list survives legacy imports even when no verification result does.
      if (references) return 'legacy_unverified'
      return content.includes(INSUFFICIENT_MARKER) ? 'insufficient_evidence' : 'model_omitted_citations'
  }
}

export function committedAnswer(content: string, references: number, outcome?: StoredAnswerOutcome | null) {
  if (statusOf(outcome, content, references) !== 'insufficient_evidence') return content
  // Older notebook turns can have a model guess before the system's refusal.
  const marker = content.lastIndexOf(INSUFFICIENT_MARKER)
  return marker >= 0 ? content.slice(marker) : content
}

export function AnswerOutcomeNotice({ outcome, content, references, scope }: {
  outcome?: StoredAnswerOutcome | null; content: string; references: number; scope: string
}) {
  const kind = statusOf(outcome, content, references)
  if (kind === 'cited') return null
  const counts = references > 0 ? ` · ${references} 条引文` : ''
  if (kind === 'model_omitted_citations') return <p className="answer-outcome" role="status" data-testid="answer-outcome" data-kind={kind}>
    <AlertCircle size={14} />本次回答没有给出引用，无法据此核对原文。</p>
  // A plain-text reply (or an answer restored from before outcomes existed)
  // was never checked quote by quote: it stays readable, as a lead, not as
  // grounded evidence.
  if (kind === 'legacy_unverified') return <p className="answer-outcome" role="status" data-testid="answer-outcome" data-kind={kind}>
    <AlertCircle size={14} /><strong>未验证</strong><span>{scope}{counts} · 本回答没有经过逐字依据核对，请自行复核。</span></p>
  const label = kind === 'insufficient_evidence' ? '依据不足' : kind === 'partial_evidence' ? '部分有据' : '资料有分歧'
  const Icon = kind === 'conflicting_evidence' ? GitFork : AlertCircle
  return <p className="answer-outcome" role="status" data-testid="answer-outcome" data-kind={kind}>
    <Icon size={14} /><strong>{label}</strong><span>{scope}{counts}</span>
  </p>
}
