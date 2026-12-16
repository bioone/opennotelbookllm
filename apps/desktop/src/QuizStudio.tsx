import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, Save } from 'lucide-react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { ContextCoverage, type WithContextPlan } from './ContextCoverage'
import { StudioSourceCitation } from './StudioSourceCitation'
import { AttemptQuestions } from './quizzes/AttemptQuestions'
import { QuizGeneration, type QuizGenerationInput } from './quizzes/QuizGeneration'
import { QuizOverview } from './quizzes/QuizOverview'
import { WrongAnswers } from './quizzes/WrongAnswers'
import type { StudioPreset } from './StudioGenerationInputs'
import type { Provider, QuizAnswer, QuizAttempt, QuizAttemptSummary, QuizDetail as Quiz, QuizFeedback, QuizHelpResult, SavedCitationResolution, Source, SourceCitation, WrongAnswerEntry } from './types'
import './quizzes/studio.css'

type QuizDetail = WithContextPlan<Quiz>

function attemptSummary(attempt: QuizAttempt): QuizAttemptSummary {
  const { id, revision, version, status, answered, total, updated_at, correct } = attempt
  return { id, revision, version, status, answered, total, updated_at, correct }
}

export function QuizStudio({ notebookId, initialQuizId, providers, sources, preset, onChanged, onCreated, renderEditor, renderSource }: {
  notebookId: string; initialQuizId?: string; providers: Provider[]; sources: Source[]; preset?: StudioPreset
  onChanged: () => void; onCreated?: (id: string) => void
  renderEditor: (content: ReactNode, locked?: boolean) => ReactNode
  renderSource: (citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void) => ReactNode
}) {
  const base = `/api/notebooks/${notebookId}/quizzes`
  const task = useStudioTask(notebookId)
  const [quiz, setQuiz] = useState<QuizDetail | null>(null)
  const [attempt, setAttempt] = useState<QuizAttempt | null>(null)
  const [answers, setAnswers] = useState<QuizAnswer[]>([])
  const [regenerating, setRegenerating] = useState(false)
  const [lastInput, setLastInput] = useState<QuizGenerationInput>()
  const [reading, setReading] = useState<{ citation: SourceCitation; resolution: SavedCitationResolution } | null>(null)
  const [picked, setPicked] = useState<{ questionId: string; label: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [book, setBook] = useState(false)
  const [retry, setRetry] = useState(0)
  const feedbackRef = useRef<HTMLDivElement>(null)
  const returning = useRef(false)
  const pending = useRef(false)
  const alive = useRef(false)
  const path = `${base}/${quiz?.id ?? initialQuizId}`
  const attemptPath = `${path}/attempts/${attempt?.id}`
  const answering = attempt?.status === 'answering'
  const dirty = answering && JSON.stringify(answers) !== JSON.stringify(attempt?.answers)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!initialQuizId) return
    let live = true
    setError('')
    request<QuizDetail>('GET', `${base}/${initialQuizId}`)
      .then(data => { if (live) setQuiz(data) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [base, initialQuizId, retry])
  useEffect(() => {
    if (!reading && returning.current) {
      returning.current = false
      feedbackRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [reading])

  async function run<T>(action: () => Promise<T>, done: (value: T) => void) {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(''); setNotice('')
    try {
      const value = await action()
      if (alive.current) done(value)
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      pending.current = false
      if (alive.current) setBusy(false)
    }
  }
  function showAttempt(data: QuizAttempt) {
    setAttempt(data); setAnswers(data.answers); setPicked(null)
    setQuiz(old => old && { ...old, attempts: [...old.attempts.filter(item => item.id !== data.id), attemptSummary(data)] })
  }
  function generate(input: QuizGenerationInput) {
    const { title, ...options } = input
    const regeneratingQuiz = regenerating && quiz
    void run(() => regeneratingQuiz
      ? task.run<QuizDetail>(`${path}/regenerate`, { ...options, base_revision: regeneratingQuiz.revision })
      : task.run<QuizDetail>(base, { ...options, title }), data => {
      setQuiz(data); setLastInput(input); setRegenerating(false); onChanged()
      if (!regeneratingQuiz) onCreated?.(data.id)
    })
  }
  function start() {
    void run(() => request<QuizAttempt>('POST', `${path}/attempts`, {}), showAttempt)
  }
  /// 再练一次 from the wrong-answer book. It starts one labeled attempt that
  /// keeps the collected question keys; the source attempt is never touched.
  /// Two windows asking at once receive the same attempt with the same scope.
  function practice(entry: WrongAnswerEntry) {
    void run(async () => {
      const detail = quiz && quiz.id === entry.quiz_id
        ? quiz
        : await request<QuizDetail>('GET', `${base}/${entry.quiz_id}`)
      const attempt = await request<QuizAttempt>('POST', `${base}/${entry.quiz_id}/attempts`,
        { re_practice: { attempt_id: entry.attempt_id, question_ids: [entry.question_id] } })
      return { detail, attempt }
    }, ({ detail, attempt }) => {
      setQuiz(detail)
      setBook(false)
      showAttempt(attempt)
    })
  }
  function openAttempt(id: string) {
    void run(() => request<QuizAttempt>('GET', `${path}/attempts/${id}`), showAttempt)
  }
  function changeAnswer(answer: QuizAnswer) {
    if (!attempt || !answering || busy) return
    setNotice(''); setError('')
    setAnswers(previous => {
      const byId = new Map(previous.map(item => [item.question_id, item]))
      if (answer.selected_ids?.length || answer.text?.trim()) byId.set(answer.question_id, answer)
      else byId.delete(answer.question_id)
      return attempt.questions.flatMap(question => byId.get(question.id) ?? [])
    })
  }
  function save(submit: boolean, leave = false) {
    if (!attempt || !answering) return
    void run(() => request<QuizAttempt>(submit ? 'POST' : 'PATCH', submit ? `${attemptPath}/submit` : attemptPath,
      { base_version: attempt.version, answers }), data => {
      showAttempt(data)
      if (!submit) setNotice('进度已保存。')
      if (leave) setAttempt(null)
    })
  }
  function overview() {
    if (dirty) { save(false, true); return }
    setAttempt(null); setPicked(null); setError(''); setNotice('')
  }
  function feedbackEvidence(feedback: QuizFeedback) {
    if (attempt?.status !== 'submitted') return null
    const citation = picked?.questionId === feedback.question_id && feedback.citations.find(item => item.label === picked.label)
    return <div className="quiz-evidence">
      <div className="quiz-cites">{feedback.citations.map(item => <button type="button" key={item.label}
        aria-label={`核对引用 ${item.label} ${item.source_title}`} aria-pressed={!!citation && citation.label === item.label}
        onClick={() => setPicked({ questionId: feedback.question_id, label: item.label })}>
        [{item.label}] {item.source_title}{item.page != null && ` · 第 ${item.page} 页`}</button>)}</div>
      {citation && <div ref={feedbackRef}><StudioSourceCitation key={`${attempt.id}:${feedback.question_id}:${citation.label}`}
        citation={citation} path={`${attemptPath}/questions/${feedback.question_id}/citations/${citation.label}/resolve`}
        title="题目引用快照" versionLabel="查看出题时的解析段落" className="quiz-citation"
        onOpen={(snapshot, resolution) => setReading({ citation: snapshot, resolution })} /></div>}
    </div>
  }
  if (reading) return renderSource(reading.citation, reading.resolution, () => { returning.current = true; setReading(null) })
  return renderEditor(<div className="modal-body quiz-studio">
    {task.controls}
    {task.running && onCreated && !regenerating && <p className="quiz-notice">如先关闭活动，生成的测验可稍后从 Studio 添加到章节。</p>}
    {error && <div className="quiz-error" role="alert"><p>{error}</p>
      {attempt && <button className="text-button" type="button" disabled={busy} onClick={() => openAttempt(attempt.id)}>重新读取已保存进度</button>}
      {!attempt && quiz && <button className="text-button" type="button" disabled={busy} onClick={() => void run(() => request<QuizDetail>('GET', path), setQuiz)}>重新读取测验</button>}
      {!quiz && initialQuizId && <button className="text-button" type="button" onClick={() => setRetry(n => n + 1)}>重试</button>}
    </div>}
    {notice && <p className="quiz-notice" role="status"><CheckCircle2 size={14} />{notice}</p>}
    {!quiz && initialQuizId && !error && <p role="status">正在读取测验…</p>}
    {((!initialQuizId && !quiz) || regenerating) &&
      <QuizGeneration sources={sources} providers={providers} busy={busy} initial={lastInput}
        title={regenerating ? quiz?.title : undefined} previousFocus={regenerating ? quiz?.context_plan?.focus : undefined}
        preset={preset} onGenerate={generate}
        onCancel={regenerating ? () => { setRegenerating(false); setError('') } : undefined} />}
    {quiz && !regenerating && book && <WrongAnswers notebookId={notebookId} busy={busy}
      onPractice={practice} onClose={() => { setBook(false); setError(''); setNotice('') }}
      onOpenCitation={(citation, resolution) => setReading({ citation, resolution })} />}
    {quiz && !regenerating && !book && !attempt && <>
      <QuizOverview quiz={quiz} busy={busy} onStart={start}
        onRegenerate={() => { setRegenerating(true); setError(''); setNotice('') }} onOpen={openAttempt}
        onOpenBook={() => { setBook(true); setError(''); setNotice('') }} />
      <ContextCoverage plan={quiz.context_plan} />
    </>}
    {quiz && attempt && !book && <><header className="quiz-attempt-head"><div><h3>{quiz.title}</h3>
      <p>第 {attempt.revision} 版 · {attempt.total} 题 · {answering ? '作答中' : '已交卷'}</p>
      {attempt.practice && <p className="quiz-practice" role="status">错题再练 · 重点 {attempt.practice.question_ids.length} 题</p>}</div>
      {attempt.status === 'submitted' && attempt.result && <strong className="quiz-score">得分 {attempt.result.correct} / {attempt.result.total}</strong>}
      {attempt.status === 'submitted' && attempt.result && attempt.answers.length < attempt.total &&
        <span className="quiz-unanswered" role="status" data-unanswered={attempt.total - attempt.answers.length} style={{ alignSelf: 'center' }}>
          未答 {attempt.total - attempt.answers.length} 题（不计错，也不计独立证据）
        </span>}
      <button type="button" className="text-button" disabled={busy} onClick={() => setBook(true)}>错题本</button>
      <button type="button" className="text-button" disabled={busy} onClick={overview}>{dirty ? '保存并返回概览' : '返回测验概览'}</button>
    </header>
    <AttemptQuestions key={attempt.id} attempt={attempt} answers={answers} onAnswer={changeAnswer}
      onHelp={async (questionId, kind) => {
        try {
          return await request<QuizHelpResult>('POST', `/api/notebooks/${attempt.notebook_id}/quizzes/${attempt.quiz_id}/attempts/${attempt.id}/help`, { question_id: questionId, kind })
        } catch (cause) {
          setError(errorMessage(cause))
          throw cause
        }
      }}
      busy={busy} renderEvidence={feedbackEvidence} />
    <footer className="quiz-actions">{answering ? <>
      <span aria-live="polite">已答 {answers.length} / {attempt.total}{dirty ? ' · 尚未保存' : ''}</span>
      {dirty && <button type="button" className="text-button" disabled={busy} onClick={() => { setAnswers(attempt.answers); setError(''); setNotice('') }}>撤销未保存的修改</button>}
      <button type="button" className="button secondary" disabled={busy || !dirty} onClick={() => save(false)}><Save size={14} />保存进度</button>
      <button type="button" className="button primary" disabled={busy} onClick={() => save(true)}>交卷</button>
    </> : <>
      {attempt.revision !== quiz.revision && <span>复测使用当前第 {quiz.revision} 版。</span>}
      <button type="button" className="button secondary" disabled={busy} onClick={start}>重新测验</button>
    </>}</footer></>}
  </div>, (busy && !task.running) || !!dirty)
}
