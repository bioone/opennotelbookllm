import { useId, useState, type ReactNode } from 'react'
import { CheckCircle2, CircleX, Lightbulb, Quote } from 'lucide-react'
import type { QuizAnswer, QuizAttempt, QuizFeedback, QuizHelpResult, QuizQuestion, SourceCitation } from '../types'
import './attempt-questions.css'

const kinds: Record<QuizQuestion['kind'], string> = {
  single_choice: '单选题', multiple_choice: '多选题', fill_blank: '填空题',
}

// A fixed, bounded sequence derived from fields the question already has. Each
// step is recorded through the one help route before its content is shown, so
// a locally revealed step can never look like an independent attempt.
type Step = { kind: 'hint' | 'evidence' | 'reasoning'; text?: string; evidence?: SourceCitation[] }
const stepActions = {
  hint: '显示提示',
  evidence: '查看关键证据',
  reasoning: '查看解题思路',
} as const

function Feedback({ question, feedback, renderEvidence }: {
  question: QuizQuestion; feedback: QuizFeedback; renderEvidence: (feedback: QuizFeedback) => ReactNode
}) {
  const correctAnswers = question.kind === 'fill_blank'
    ? feedback.accepted_answers ?? []
    : question.options.filter(option => feedback.correct_option_ids?.includes(option.id)).map(option => option.text)
  return <section className="quiz-feedback" aria-label="答题反馈">
    <strong className={feedback.correct ? 'quiz-correct' : 'quiz-incorrect'}>
      {feedback.correct ? <CheckCircle2 size={16} aria-hidden="true" /> : <CircleX size={16} aria-hidden="true" />}
      {feedback.correct ? '正确' : '错误'}
    </strong>
    {correctAnswers.length > 0 && <dl><dt>正确答案</dt><dd>{correctAnswers.join('、')}</dd></dl>}
    {feedback.explanation && <dl><dt>解析</dt><dd>{feedback.explanation}</dd></dl>}
    {renderEvidence(feedback)}
  </section>
}

function Question({ question, index, answer, onAnswer, onHelp, submitted, busy, feedback, renderEvidence, focused }: {
  question: QuizQuestion; index: number; answer?: QuizAnswer; onAnswer: (answer: QuizAnswer) => void
  onHelp: (questionId: string, kind: 'hint' | 'evidence' | 'reasoning') => Promise<QuizHelpResult>
  submitted: boolean; busy: boolean; feedback?: QuizFeedback; renderEvidence: (feedback: QuizFeedback) => ReactNode
  focused: boolean
}) {
  const id = useId()
  const [steps, setSteps] = useState<Step[]>([])
  const [stepBusy, setStepBusy] = useState(false)
  const nextStep = steps.length === 0 ? 'hint' : steps.length === 1 ? 'evidence' : steps.length === 2 ? 'reasoning' : null
  async function reveal(kind: 'hint' | 'evidence' | 'reasoning') {
    if (stepBusy) return
    setStepBusy(true)
    try {
      // The server records the reveal before returning its payload; a failed
      // record keeps the step hidden and the attempt view reports the error.
      const result = await onHelp(question.id, kind)
      setSteps(previous => [...previous, kind === 'evidence'
        ? { kind, evidence: result.evidence ?? [] }
        : kind === 'reasoning' ? { kind, text: result.explanation ?? '' } : { kind, text: question.hint }])
    } catch { /* reported by the attempt view */ }
    finally { setStepBusy(false) }
  }
  const selected = answer?.selected_ids ?? []
  function select(optionId: string, checked: boolean) {
    if (submitted || busy) return
    const ids = question.kind === 'single_choice' ? [optionId]
      : question.options
        .filter(option => option.id === optionId ? checked : selected.includes(option.id))
        .map(option => option.id)
    onAnswer({ question_id: question.id, selected_ids: ids })
  }
  return <fieldset className="quiz-question" aria-label={question.prompt}>
    <legend>{question.prompt}</legend>
    <div className="quiz-question-meta">
      <span>第 {index + 1} 题 · {kinds[question.kind]}</span>
      {focused && <span className="quiz-focus">错题再练重点</span>}
    </div>
    {!submitted && (steps.length > 0 || nextStep) && <div className="quiz-steps">
      {steps.map(step => step.kind === 'evidence'
        ? <div className="quiz-step" key={step.kind}>
          <strong><Quote size={12} aria-hidden="true" />关键证据</strong>
          {(step.evidence ?? []).map(citation => <div key={citation.label}>
            <p className="quiz-step-source">[{citation.label}] {citation.source_title}{citation.page != null && ` · 第 ${citation.page} 页`}</p>
            <blockquote>{citation.content}</blockquote>
          </div>)}</div>
        : <p className="quiz-hint quiz-step" key={step.kind}>{step.text}</p>)}
      {nextStep && <button type="button" className="text-button" disabled={stepBusy} onClick={() => void reveal(nextStep)}>
        <Lightbulb size={13} aria-hidden="true" />{stepActions[nextStep]}</button>}
    </div>}
    {question.kind === 'fill_blank' ? <input className="quiz-fill" type="text" aria-label="填空答案"
      value={answer?.text ?? ''} disabled={submitted || busy} placeholder={submitted ? '未作答' : '输入答案'}
      onChange={event => onAnswer({ question_id: question.id, text: event.target.value })} />
      : <div className="quiz-options">{question.options.map(option =>
        <label key={option.id} className="quiz-option" data-checked={selected.includes(option.id)}>
          <input type={question.kind === 'single_choice' ? 'radio' : 'checkbox'} name={id}
            disabled={submitted || busy} checked={selected.includes(option.id)}
            onChange={event => select(option.id, event.target.checked)} />
          <span>{option.text}</span>
        </label>
      )}</div>}
    {submitted && feedback && <Feedback question={question} feedback={feedback} renderEvidence={renderEvidence} />}
  </fieldset>
}

export function AttemptQuestions({ attempt, answers, onAnswer, onHelp, busy, renderEvidence }: {
  attempt: QuizAttempt; answers: QuizAnswer[]; onAnswer: (answer: QuizAnswer) => void
  onHelp: (questionId: string, kind: 'hint' | 'evidence' | 'reasoning') => Promise<QuizHelpResult>
  busy: boolean;
  renderEvidence: (feedback: QuizFeedback) => ReactNode
}) {
  const submitted = attempt.status === 'submitted'
  const focused = new Set(attempt.practice?.question_ids ?? [])
  const byQuestion = new Map((submitted ? attempt.answers : answers).map(answer => [answer.question_id, answer]))
  const feedback = new Map((submitted ? attempt.result?.feedback ?? [] : []).map(item => [item.question_id, item]))
  return <div className="quiz-questions">{attempt.questions.map((question, index) =>
    <Question key={attempt.id + ':' + question.id} question={question} index={index} answer={byQuestion.get(question.id)}
      submitted={submitted} busy={busy} onAnswer={onAnswer} onHelp={onHelp} feedback={feedback.get(question.id)}
      focused={focused.has(question.id)} renderEvidence={renderEvidence} />
  )}</div>
}
