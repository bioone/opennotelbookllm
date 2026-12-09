import { useId, useState, type ReactNode } from 'react'
import { CheckCircle2, CircleX, Lightbulb } from 'lucide-react'
import type { QuizAnswer, QuizAttempt, QuizFeedback, QuizQuestion } from '../types'
import './attempt-questions.css'

const kinds: Record<QuizQuestion['kind'], string> = {
  single_choice: '单选题', multiple_choice: '多选题', fill_blank: '填空题',
}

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

function Question({ question, index, answer, onAnswer, submitted, busy, feedback, renderEvidence }: {
  question: QuizQuestion; index: number; answer?: QuizAnswer; onAnswer: (answer: QuizAnswer) => void
  submitted: boolean; busy: boolean; feedback?: QuizFeedback; renderEvidence: (feedback: QuizFeedback) => ReactNode
}) {
  const id = useId()
  const [hintOpen, setHintOpen] = useState(false)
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
      {question.hint && !submitted && <button type="button" className="text-button" aria-expanded={hintOpen}
        aria-controls={id + '-hint'} onClick={() => setHintOpen(open => !open)}>
        <Lightbulb size={13} aria-hidden="true" />{hintOpen ? '收起提示' : '显示提示'}
      </button>}
    </div>
    {hintOpen && !submitted && <p className="quiz-hint" id={id + '-hint'}>{question.hint}</p>}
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

export function AttemptQuestions({ attempt, answers, onAnswer, busy, renderEvidence }: {
  attempt: QuizAttempt; answers: QuizAnswer[]; onAnswer: (answer: QuizAnswer) => void; busy: boolean;
  renderEvidence: (feedback: QuizFeedback) => ReactNode
}) {
  const submitted = attempt.status === 'submitted'
  const byQuestion = new Map((submitted ? attempt.answers : answers).map(answer => [answer.question_id, answer]))
  const feedback = new Map((submitted ? attempt.result?.feedback ?? [] : []).map(item => [item.question_id, item]))
  return <div className="quiz-questions">{attempt.questions.map((question, index) =>
    <Question key={attempt.id + ':' + question.id} question={question} index={index} answer={byQuestion.get(question.id)}
      submitted={submitted} busy={busy} onAnswer={onAnswer} feedback={feedback.get(question.id)} renderEvidence={renderEvidence} />
  )}</div>
}
