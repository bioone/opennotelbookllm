// R3-T18: versioned learning objectives and the submitted-attempt evidence
// linked to them. Evidence kinds and help state are read from the server and
// shown unchanged; the panel never grades an answer itself, never fetches an
// unsubmitted attempt, and keeps reading completion, self-assessment, hinted
// practice and the independent check in separate sections.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link2, Plus, Save } from 'lucide-react'
import { errorMessage, request } from './api'
import { LearningPath } from './LearningPath'
import { LearningJournal } from './LearningJournal'
import { Explain, type EvidenceVector } from './learning/Explain'
import type { LearningDeckSummary, LearningOverviewSummary, QuizAttemptSummary, QuizDetail, QuizSummary, SavedCitationResolution, Source, SourceCitation } from './types'

type EvidenceKind = 'independent' | 'assisted' | 'unknown' | 'incorrect'

type Evidence = {
  id: string; attempt_id: string; quiz_id: string; quiz_revision: number; question_id: string
  kind: EvidenceKind; help_seen: boolean; created_at: string; submitted_at: string | null
  submitted_at_ms: number | null; objective_revision: number; stale: boolean
  time_trusted?: boolean; family?: string; family_label?: string; context?: string; context_sources?: string[]
  has_checkable_points?: boolean; point_count?: number
}
type ObjectiveRevision = { revision: number; title: string; description: string; created_at: string }
type ObjectiveSummary = {
  id: string; title: string; description: string; revision: number; status: string; created_at: string; updated_at: string
  independent_count: number; assisted_count: number; unknown_count: number
}
type ObjectiveDetail = ObjectiveSummary & { revisions: ObjectiveRevision[]; evidence: Evidence[]; state_v2?: EvidenceVector; state_model_version?: number }
type AttemptDetail = {
  id: string; status: string; revision: number; correct?: number; total: number
  questions: { id: string }[]
  answers: { question_id: string }[]
  result?: { feedback: { question_id: string; citations?: SourceCitation[] }[] }
}
// R4-T05: the server answers every selected question with its own observation,
// and a blank is `omitted` with no evidence row instead of an incorrect score.
type BindObservation = {
  id: string | null; evidence_id: string | null; question_id: string; kind: string
  help_seen: boolean; answer_state: string; help_state: string; grade: string; reason: string
}
type BindReceipt = { created: number; skipped: number; reconciled: number; evidence: BindObservation[] }
type DeckDetail = { id: string; title: string; cards: { mastery: string }[] }
type DeckStat = { id: string; title: string; total: number; rated: number }

// R3-T19: the queue decision and its reason come from the server policy and are
// shown unchanged; the maps below only translate the raw codes for reading.
type ReviewQueueItem = {
  objective_id: string; title: string; state: string; next_action: string; due_at: number; due: boolean
  reason: string; policy_version: number; evidence_count: number; last_evidence_at: number
  basis_evidence_id: string | null; basis_attempt_id: string | null; basis_question_id: string | null
  basis_kind: string | null; basis_at_ms: number | null; basis_stale: boolean
}
type ReviewQueue = { policy_version: number; now_ms: number; items: ReviewQueueItem[] }

const DAY_MS = 24 * 60 * 60 * 1000
const reviewStateLabels: Record<string, string> = {
  not_assessed: '未评估', developing: '发展中', demonstrated: '已展示', needs_practice: '需练习',
}
const reviewActionLabels: Record<string, string> = {
  independent_check: '独立检验', review: '到期复习', review_source: '回原文复习',
}
// The server orders evidence by submission time, then outcome severity, then
// the stable row ids; the panel mirrors that order when it must pick a row
// itself and prefers the exact basis the queue named when one is given.
const evidenceSeverity: Record<EvidenceKind, number> = { independent: 2, assisted: 3, unknown: 4, incorrect: 5 }

const evidenceSections: { kind: EvidenceKind; label: string; title: string; hint: string }[] = [
  { kind: 'independent', label: '独立检验证据', title: '独立检验', hint: '未查看提示或答案的独立正确作答，作为独立通过证据。' },
  { kind: 'assisted', label: '提示练习证据', title: '提示练习', hint: '看提示或看答案后答对，记为练习，不产生独立通过证据。' },
  { kind: 'unknown', label: '未记录帮助的证据', title: '未知帮助记录', hint: '旧作答没有帮助记录，迁移和重开不会追认为独立。' },
  { kind: 'incorrect', label: '答题错误证据', title: '答题错误', hint: '答错保留原始作答，不产生通过证据。' },
]

const helpLabels: Record<EvidenceKind, string> = {
  independent: '独立',
  assisted: '已提示',
  unknown: '未知',
  incorrect: '不适用',
}

function EvidenceRow({ item, number, quizzes, score, basisMissing }: {
  item: Evidence; number?: number; quizzes: QuizSummary[]
  score?: { correct?: number; total: number }; basisMissing: boolean
}) {
  const quiz = quizzes.find(entry => entry.id === item.quiz_id)
  return <li className="learning-goal-evidence" data-evidence-id={item.id} data-kind={item.kind}
    data-help-seen={String(item.help_seen)} data-question-number={number ?? ''} data-quiz-revision={item.quiz_revision}
    data-objective-revision={item.objective_revision} data-attempt-id={item.attempt_id} data-stale={String(item.stale)}
    data-basis-missing={String(basisMissing)}
    style={{ display: 'grid', gap: 3, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
    <small>测验 {quiz?.title ?? item.quiz_id} · 第 {item.quiz_revision} 版</small>
    <span>原始作答 {item.attempt_id}</span>
    <span>题目修订 第 {item.quiz_revision} 版</span>
    <span>{number == null ? '题号 未知' : `题号 第 ${number} 题`}</span>
    <span>目标修订 第 {item.objective_revision} 版</span>
    <span data-help-status={item.kind}>帮助状态 {item.kind}（{helpLabels[item.kind]}）</span>
    <small>记录于 {item.created_at}</small>
    {item.submitted_at && <small>提交于 {item.submitted_at}</small>}
    {score && <span>作答得分 {score.correct ?? '—'} / {score.total}</span>}
    {item.stale && <strong role="status">当前依据已过期</strong>}
    {item.time_trusted === false && <strong role="status">提交时间无法核对，未计入跨日判定</strong>}
    {item.family_label && <small>题族 {item.family_label}{item.point_count ? ` · 可核对要点 ${item.point_count} 条` : ''}</small>}
    {basisMissing && <strong role="status">当前依据的资料已移除，已过期</strong>}
  </li>
}

const noDecks: LearningDeckSummary[] = []

export function LearningGoals({ notebookId, quizzes, overviews, decks = noDecks, sources, locked = false, onOpenQuiz, onOpenSourceEvidence, onOpenOverview }: {
  notebookId: string
  quizzes: QuizSummary[]
  overviews: LearningOverviewSummary[]
  decks: LearningDeckSummary[]
  sources: Source[]
  locked?: boolean
  onOpenQuiz?: (quizId: string) => void
  onOpenSourceEvidence?: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  onOpenOverview?: (overviewId: string, chapterId?: string) => void
}) {
  const base = `/api/notebooks/${notebookId}/learning-objectives`
  const queueBase = `/api/notebooks/${notebookId}/review-queue`
  const alive = useRef(false)
  const seq = useRef(0)
  const [objectives, setObjectives] = useState<ObjectiveSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<ObjectiveDetail | null>(null)
  const [questionNumbers, setQuestionNumbers] = useState<Record<string, number>>({})
  const [questionSourceIds, setQuestionSourceIds] = useState<Record<string, string[]>>({})
  const [attemptScores, setAttemptScores] = useState<Record<string, { correct?: number; total: number }>>({})
  const [deckStats, setDeckStats] = useState<DeckStat[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [editing, setEditing] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [quizId, setQuizId] = useState('')
  const [attempts, setAttempts] = useState<QuizAttemptSummary[]>([])
  const [attemptId, setAttemptId] = useState('')
  const [attemptsLoading, setAttemptsLoading] = useState(false)
  // R4-T05: what the selected attempt actually answered. Blanks are shown as
  // unanswered and never count as errors or as independent evidence.
  const [attemptPreview, setAttemptPreview] = useState<{ answered: number; total: number } | null>(null)
  const [reviewQueue, setReviewQueue] = useState<ReviewQueue | null>(null)
  const [queueBusy, setQueueBusy] = useState(false)
  // Bumped after every mutation that changes the graph, a revision or the
  // evidence behind a step, so the path panel re-reads the server projection.
  const [pathToken, setPathToken] = useState(0)

  useEffect(() => () => { alive.current = false }, [])
  useEffect(() => {
    alive.current = true
    let live = true
    setObjectives([]); setSelectedId(null); setDetail(null); setQuestionNumbers({}); setQuestionSourceIds({}); setAttemptScores({})
    setQuizId(''); setAttempts([]); setAttemptId(''); setError(''); setNotice('')
    setReviewQueue(null)
    request<ObjectiveSummary[]>('GET', base)
      .then(items => { if (live && alive.current) setObjectives(items) })
      .catch(cause => { if (live && alive.current) setError(errorMessage(cause)) })
    request<ReviewQueue>('GET', queueBase)
      .then(data => { if (live && alive.current) setReviewQueue(data) })
      .catch(cause => { if (live && alive.current) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [base, queueBase])
  // Self-assessment comes from the flashcard ratings stored in learner_state.
  useEffect(() => {
    let live = true
    Promise.all(decks.map(deck => request<DeckDetail>('GET', `/api/learning-decks/${deck.id}`).catch(() => null)))
      .then(results => {
        if (!live || !alive.current) return
        setDeckStats(results.flatMap(data => data ? [{
          id: data.id, title: data.title, total: data.cards.length,
          rated: data.cards.filter(card => card.mastery !== 'new').length,
        }] : []))
      })
    return () => { live = false }
  }, [decks])

  async function loadDetail(id: string) {
    const ticket = ++seq.current
    setBusy(true); setError('')
    try {
      const data = await request<ObjectiveDetail>('GET', `${base}/${id}`)
      if (!alive.current || ticket !== seq.current) return
      setDetail(data)
      setEditTitle(data.title); setEditDescription(data.description); setEditing(false)
      // The question number is the position in the attempt the evidence came
      // from, and its stored citations name the sources the row rests on. Only
      // submitted attempts appear in evidence, so only they are read.
      const attemptsInEvidence = [...new Map(data.evidence.map(item => [`${item.quiz_id}:${item.attempt_id}`, item])).values()]
      const maps = await Promise.all(attemptsInEvidence.map(async item => {
        try {
          const attempt = await request<AttemptDetail>('GET', `/api/notebooks/${notebookId}/quizzes/${item.quiz_id}/attempts/${item.attempt_id}`)
          return {
            questions: attempt.questions.map((question, index) => [question.id, index + 1] as const),
            citations: (attempt.result?.feedback ?? []).map(feedback => [
              feedback.question_id,
              [...new Set((feedback.citations ?? []).flatMap(citation => citation.source_id ? [citation.source_id] : []))],
            ] as [string, string[]]),
            score: [item.attempt_id, { correct: attempt.correct, total: attempt.total }] as const,
          }
        } catch { return { questions: [] as (readonly [string, number])[], citations: [] as [string, string[]][], score: null } }
      }))
      if (!alive.current || ticket !== seq.current) return
      setQuestionNumbers(Object.fromEntries(maps.flatMap(group => group.questions)))
      setQuestionSourceIds(Object.fromEntries(maps.flatMap(group => group.citations)))
      setAttemptScores(Object.fromEntries(maps.flatMap(group => group.score ? [group.score] : [])))
    } catch (cause) {
      if (alive.current && ticket === seq.current) setError(errorMessage(cause))
    } finally {
      if (alive.current && ticket === seq.current) setBusy(false)
    }
  }

  function selectObjective(id: string) {
    setSelectedId(id); setNotice(''); setQuizId(''); setAttempts([]); setAttemptId(''); setAttemptPreview(null)
    setDetail(null); setQuestionNumbers({}); setQuestionSourceIds({}); setAttemptScores({})
    void loadDetail(id)
  }

  async function refreshList() {
    const items = await request<ObjectiveSummary[]>('GET', base)
    if (alive.current) setObjectives(items)
  }

  async function refreshQueue() {
    setQueueBusy(true); setError('')
    try {
      const data = await request<ReviewQueue>('GET', queueBase)
      if (alive.current) setReviewQueue(data)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setQueueBusy(false) }
  }

  // The queue names the objective, the policy action and the exact basis row.
  // The fallback mirrors the server order (submission time, severity, then the
  // stable ids) so a suggestion never follows the binding time.
  function latestEvidence(data: ObjectiveDetail, kind?: EvidenceKind) {
    return [...data.evidence]
      .filter(item => !kind || item.kind === kind)
      .sort((a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? '')
        || evidenceSeverity[a.kind] - evidenceSeverity[b.kind]
        || a.question_id.localeCompare(b.question_id) || a.attempt_id.localeCompare(b.attempt_id))
      .at(-1) ?? null
  }

  async function openSuggestion(item: ReviewQueueItem) {
    setQueueBusy(true); setError(''); setNotice('')
    try {
      const data = selectedId === item.objective_id && detail
        ? detail
        : await request<ObjectiveDetail>('GET', `${base}/${item.objective_id}`)
      const basis = item.basis_evidence_id
        ? data.evidence.find(row => row.id === item.basis_evidence_id) ?? null
        : null
      if (item.next_action === 'independent_check') {
        const linked = basis ?? latestEvidence(data)
        if (!linked || !onOpenQuiz) {
          setNotice(`${item.title}：还没有可继续的测验证据，请先在下方关联测验并绑定作答。`)
          if (selectedId !== item.objective_id) selectObjective(item.objective_id)
          return
        }
        onOpenQuiz(linked.quiz_id)
        return
      }
      if (item.next_action === 'review_source') {
        const wrong = basis ?? latestEvidence(data, 'incorrect') ?? latestEvidence(data)
        if (!wrong || !onOpenSourceEvidence) {
          setNotice(`${item.title}：这条目标还没有可定位的错误证据。`)
          return
        }
        const attempt = await request<AttemptDetail>('GET',
          `/api/notebooks/${notebookId}/quizzes/${wrong.quiz_id}/attempts/${wrong.attempt_id}`)
        const citation = (attempt.result?.feedback ?? []).find(entry => entry.question_id === wrong.question_id)?.citations?.[0]
        if (!citation) { setNotice(`${item.title}：这条证据没有可打开的原句引用。`); return }
        const resolution = await request<SavedCitationResolution & { citation: SourceCitation }>('GET',
          `/api/notebooks/${notebookId}/quizzes/${wrong.quiz_id}/attempts/${wrong.attempt_id}/questions/${wrong.question_id}/citations/${citation.label}/resolve`)
        if (!alive.current) return
        onOpenSourceEvidence(citation, resolution)
      }
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      if (alive.current) setQueueBusy(false)
    }
  }

  // Skip and defer append one review_action row; neither changes the policy
  // state, and the panel never presents them as completion.
  async function reviewAction(objectiveId: string, action: 'skip' | 'defer') {
    setQueueBusy(true); setError(''); setNotice('')
    try {
      const until = (reviewQueue?.now_ms ?? Date.now()) + DAY_MS
      const updated = await request<ReviewQueueItem>('POST', `${queueBase}/${objectiveId}/${action}`,
        action === 'defer' ? { until_ms: until } : {})
      if (!alive.current) return
      setNotice(action === 'skip'
        ? `${updated.title}：已跳过。跳过只是追加一条动作记录，不会把目标记为完成。`
        : `${updated.title}：已延期 24 小时。延期只是追加一条动作记录，不会把目标记为完成。`)
      const data = await request<ReviewQueue>('GET', queueBase)
      if (alive.current) setReviewQueue(data)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setQueueBusy(false) }
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    const title = newTitle.trim()
    if (!title) { setError('请填写学习目标标题。'); return }
    setBusy(true); setError(''); setNotice('')
    try {
      const created = await request<ObjectiveSummary>('POST', base, { title, description: newDescription.trim() })
      if (!alive.current) return
      setNewTitle(''); setNewDescription('')
      setObjectives(previous => [created, ...previous.filter(item => item.id !== created.id)])
      setNotice(`已创建学习目标第 ${created.revision} 版。`)
      setSelectedId(created.id)
      await loadDetail(created.id)
      void refreshQueue()
      setPathToken(token => token + 1)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function saveRevision(event: FormEvent) {
    event.preventDefault()
    if (!detail) return
    setBusy(true); setError(''); setNotice('')
    try {
      const updated = await request<ObjectiveSummary>('PATCH', `${base}/${detail.id}`, {
        base_revision: detail.revision, title: editTitle.trim(), description: editDescription.trim(),
      })
      if (!alive.current) return
      setObjectives(previous => previous.map(item => item.id === updated.id ? { ...item, ...updated } : item))
      setNotice(`已保存学习目标第 ${updated.revision} 版；旧证据保留并标记为过期。`)
      await loadDetail(updated.id)
      setPathToken(token => token + 1)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function selectQuiz(id: string) {
    setQuizId(id); setAttemptId(''); setAttempts([]); setAttemptPreview(null); setError(''); setNotice('')
    if (!id) return
    setAttemptsLoading(true)
    try {
      const quiz = await request<QuizDetail>('GET', `/api/notebooks/${notebookId}/quizzes/${id}`)
      if (alive.current) setAttempts([...quiz.attempts].sort((a, b) => a.revision - b.revision || a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id)))
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setAttemptsLoading(false) }
  }

  // The committed answers decide what a bind may claim: read them when the
  // attempt is selected so the unanswered count is visible before any write.
  async function previewAttempt(id: string) {
    if (!id) { setAttemptPreview(null); return }
    try {
      const attempt = await request<AttemptDetail>('GET', `/api/notebooks/${notebookId}/quizzes/${quizId}/attempts/${id}`)
      if (alive.current) setAttemptPreview({ answered: attempt.answers.length, total: attempt.total })
    } catch { if (alive.current) setAttemptPreview(null) }
  }

  async function bind() {
    if (!detail || !attemptId) return
    setBusy(true); setError(''); setNotice('')
    try {
      // Read the committed attempt first: only the questions it actually
      // answered may create evidence, so the request names them explicitly
      // instead of asking the server to bind the whole sheet.
      const attempt = await request<AttemptDetail>('GET', `/api/notebooks/${notebookId}/quizzes/${quizId}/attempts/${attemptId}`)
      if (!alive.current) return
      setAttemptPreview({ answered: attempt.answers.length, total: attempt.total })
      const questionIds = attempt.answers.map(answer => answer.question_id)
      if (!questionIds.length) {
        setNotice('这份作答还没有已作答的题目；未作答不计错，也不会成为独立证据。')
        return
      }
      const receipt = await request<BindReceipt>('POST', `${base}/${detail.id}/evidence`, {
        attempt_id: attemptId,
        question_ids: questionIds,
      })
      if (!alive.current) return
      const skipped = receipt.skipped ?? 0
      const stored = (receipt.evidence ?? []).some(item => item.evidence_id)
      setNotice(receipt.created > 0
        ? `已绑定 ${receipt.created} 条证据。${skipped ? `未作答 ${skipped} 题不计入证据。` : ''}`
        : stored
          ? '重复绑定同一份作答不会重复计数，原有证据与统计保持不变。'
          : `没有可计入的证据：未作答 ${skipped} 题不计入证据。`)
      await loadDetail(detail.id)
      await refreshList()
      void refreshQueue()
      setPathToken(token => token + 1)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  const groups = Object.fromEntries(evidenceSections.map(section => [
    section.kind, (detail?.evidence ?? []).filter(item => item.kind === section.kind),
  ])) as Record<EvidenceKind, Evidence[]>
  const disabled = locked || busy
  // A row whose stored citations no longer match a source linked to this
  // notebook rests on a basis the server cannot see: revision counters do not
  // move when a source is unlinked, so the panel marks that basis expired here.
  const currentSourceIds = new Set(sources.map(source => source.id))
  function basisMissing(item: Evidence) {
    return (questionSourceIds[item.question_id] ?? []).some(id => !currentSourceIds.has(id))
  }

  return <section className="modal-body learning-goals" aria-label="学习目标"
    style={{ display: 'grid', gap: 14, alignContent: 'start', borderTop: '1px solid #edf1e6' }}>
    <header>
      <h3>学习目标与独立作答证据</h3>
      <p className="form-hint" style={{ margin: 0 }}>在概览中建立有版本的学习目标，关联现有测验；阅读完成、自评、提示练习与独立检验分别显示。</p>
    </header>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}

    <section aria-label="复习队列解释" style={{ display: 'grid', gap: 6 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <h4 style={{ margin: 0 }}>复习队列</h4>
        <button type="button" className="text-button" disabled={disabled || queueBusy}
          aria-label="刷新复习队列" onClick={() => void refreshQueue()}>刷新</button>
      </header>
      <p className="form-hint" style={{ margin: 0 }}>
        状态、建议动作、到期时间与原因均由服务端策略计算后原样显示；跳过和延期只追加动作记录，不构成完成。升级需要两次独立正确、不同题族与不同作答、间隔至少 24 小时，且都在最近一次错误之后。
      </p>
      {reviewQueue && <p role="status" aria-label="复习策略版本" style={{ margin: 0 }}>
        策略版本 {reviewQueue.policy_version} · 服务端时间 {new Date(reviewQueue.now_ms).toISOString()}
      </p>}
      {!reviewQueue
        ? <p className="form-hint" style={{ margin: 0 }}>正在读取复习队列…</p>
        : !reviewQueue.items.length
          ? <p className="form-hint" style={{ margin: 0 }}>复习队列为空。</p>
          : <ul aria-label="复习队列条目" style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
            {reviewQueue.items.map(item => <li key={item.objective_id} data-objective-id={item.objective_id}
              data-state={item.state} data-next-action={item.next_action} data-due={String(item.due)}
              data-due-at={item.due_at} data-policy-version={item.policy_version}
              data-evidence-count={item.evidence_count} data-last-evidence-at={item.last_evidence_at}
              style={{ display: 'grid', gap: 3, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
              <strong>{item.title}</strong>
              <span data-review-state={item.state}>状态 {item.state}（{reviewStateLabels[item.state] ?? item.state}）</span>
              <span data-review-next-action={item.next_action}>建议动作 {item.next_action}（{item.next_action === 'review_source' && item.basis_stale ? '先核对原文' : reviewActionLabels[item.next_action] ?? item.next_action}）</span>
              <span>到期时间 {new Date(item.due_at).toISOString()}（{item.due ? '已到期' : '未到期'}）</span>
              <span>原因 {item.reason}</span>
              <span data-basis-evidence={item.basis_evidence_id ?? ''} data-basis-attempt={item.basis_attempt_id ?? ''} data-basis-kind={item.basis_kind ?? ''}>
                决策依据 {item.basis_evidence_id
                  ? `证据 ${item.basis_evidence_id} · 作答 ${item.basis_attempt_id} · 题目 ${item.basis_question_id} · ${item.basis_kind}`
                  : '暂无作答证据'}
              </span>
              <span>策略版本 v{item.policy_version} · 依据事件 {item.evidence_count} 条 · 最近依据 {item.last_evidence_at > 0 ? new Date(item.last_evidence_at).toISOString() : '无'}</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {item.next_action === 'independent_check' && <button type="button" className="button primary" disabled={disabled || queueBusy}
                  aria-label={`独立检验 ${item.title}`} onClick={() => void openSuggestion(item)}>开始独立检验</button>}
                {item.next_action === 'review_source' && <button type="button" className="button primary" disabled={disabled || queueBusy}
                  aria-label={`回原文复习 ${item.title}`} onClick={() => void openSuggestion(item)}>回原文复习</button>}
                <button type="button" className="text-button" disabled={disabled || queueBusy}
                  aria-label={`跳过 ${item.title}`} onClick={() => void reviewAction(item.objective_id, 'skip')}>跳过</button>
                <button type="button" className="text-button" disabled={disabled || queueBusy}
                  aria-label={`延期 24 小时 ${item.title}`} onClick={() => void reviewAction(item.objective_id, 'defer')}>延期 24 小时</button>
              </div>
            </li>)}
          </ul>}
    </section>

    <LearningPath notebookId={notebookId} locked={locked} reloadToken={pathToken}
      onOpenQuiz={onOpenQuiz} onOpenSourceEvidence={onOpenSourceEvidence} onOpenOverview={onOpenOverview} />

    <section aria-label="阅读完成证据" style={{ display: 'grid', gap: 6 }}>
      <h4>阅读完成</h4>
      {!overviews.length
        ? <p className="form-hint" style={{ margin: 0 }}>还没有学习概览的阅读记录。</p>
        : <ul style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
          {overviews.map(item => <li key={item.id} data-completed={item.completed_count} data-total={item.chapter_count}>
            {item.title}：已完成 {item.completed_count} / {item.chapter_count} 章
          </li>)}
        </ul>}
    </section>

    <section aria-label="自评记录" style={{ display: 'grid', gap: 6 }}>
      <h4>自评</h4>
      {!deckStats.length
        ? <p className="form-hint" style={{ margin: 0 }}>还没有学习卡片组。</p>
        : <ul style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
          {deckStats.map(stat => <li key={stat.id} data-rated={stat.rated} data-total={stat.total}>
            {stat.title}：已自评 {stat.rated} / {stat.total} 张
          </li>)}
        </ul>}
    </section>

    <form className="form" aria-label="新建学习目标" onSubmit={create} style={{ gap: 10 }}>
      <label>目标标题<input required disabled={disabled} value={newTitle} placeholder="例如：掌握响应时间条件"
        onChange={event => setNewTitle(event.target.value)} /></label>
      <label>目标说明<textarea rows={2} disabled={disabled} value={newDescription} placeholder="选填，例如：能区分干燥与湿润两种条件"
        onChange={event => setNewDescription(event.target.value)} /></label>
      <footer><button type="submit" className="button primary" disabled={disabled}><Plus size={14} />创建学习目标</button></footer>
    </form>

    <section aria-label="学习目标列表" style={{ display: 'grid', gap: 6 }}>
      <h4>已有目标</h4>
      {!objectives.length
        ? <p className="form-hint" style={{ margin: 0 }}>还没有学习目标。</p>
        : <ul style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
          {objectives.map(item => <li key={item.id}>
            <button type="button" style={{ width: '100%', textAlign: 'start' }} aria-pressed={selectedId === item.id}
              aria-label={`打开学习目标 ${item.title}`} disabled={busy && selectedId !== item.id}
              onClick={() => selectObjective(item.id)}>
              <strong>{item.title}</strong>
              <small style={{ display: 'block' }}>第 {item.revision} 版 · 独立 {item.independent_count} · 提示 {item.assisted_count} · 未知 {item.unknown_count}</small>
            </button>
          </li>)}
        </ul>}
    </section>

    {detail && <section aria-label="学习目标详情" style={{ display: 'grid', gap: 10 }}>
      <header style={{ display: 'grid', gap: 3 }}>
        <h4>{detail.title}</h4>
        {detail.description && <p style={{ margin: 0 }}>{detail.description}</p>}
        <small>当前第 {detail.revision} 版 · 共 {detail.revisions.length} 个版本</small>
        <p role="status" aria-label="证据计数" style={{ margin: 0 }}>共 {detail.evidence.length} 条证据</p>
      </header>
      <Explain vector={detail.state_v2} sources={sources} />
      {editing
        ? <form className="form" aria-label="修订学习目标" onSubmit={saveRevision} style={{ gap: 10 }}>
          <label>修订后标题<input required disabled={disabled} value={editTitle}
            onChange={event => setEditTitle(event.target.value)} /></label>
          <label>修订后说明<textarea rows={2} disabled={disabled} value={editDescription}
            onChange={event => setEditDescription(event.target.value)} /></label>
          <footer><button type="submit" className="button primary" disabled={disabled}><Save size={14} />保存目标修订</button>
            <button type="button" className="text-button" disabled={disabled}
              onClick={() => { setEditing(false); setEditTitle(detail.title); setEditDescription(detail.description) }}>取消修订</button></footer>
        </form>
        : <div><button type="button" className="button secondary" disabled={disabled} onClick={() => setEditing(true)}>修订目标</button></div>}

      {evidenceSections.map(section => {
        const rows = groups[section.kind]
        return <section key={section.kind} aria-label={section.label} style={{ display: 'grid', gap: 6 }}>
          <h4>{section.title}（{rows.length} 条）</h4>
          <p className="form-hint" style={{ margin: 0 }}>{section.hint}</p>
          {!rows.length
            ? <p className="form-hint" style={{ margin: 0 }}>暂无{section.title}证据。</p>
            : <ul aria-label={`${section.title}记录`} style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
              {rows.map(item => <EvidenceRow key={item.id} item={item} number={questionNumbers[item.question_id]} quizzes={quizzes}
                score={attemptScores[item.attempt_id]} basisMissing={basisMissing(item)} />)}
            </ul>}
        </section>
      })}

      <section aria-label="关联现有测验" style={{ display: 'grid', gap: 8 }}>
        <h4>关联现有测验</h4>
        {!quizzes.length
          ? <p className="form-hint" style={{ margin: 0 }}>这个笔记本还没有可关联的测验。</p>
          : <>
            <label>选择测验<select value={quizId} disabled={disabled} onChange={event => void selectQuiz(event.target.value)}>
              <option value="">请选择测验</option>
              {quizzes.map(quiz => <option key={quiz.id} value={quiz.id}>{quiz.title}（第 {quiz.revision} 版）</option>)}
            </select></label>
            {quizId && <label>选择作答<select value={attemptId} disabled={disabled || attemptsLoading}
              onChange={event => { const value = event.target.value; setAttemptId(value); setAttemptPreview(null); setError(''); setNotice(''); void previewAttempt(value) }}>
              <option value="">{attemptsLoading ? '正在读取作答…' : '请选择作答'}</option>
              {attempts.map((attempt, index) => <option key={attempt.id} value={attempt.id}>
                第 {index + 1} 次作答 · {attempt.status === 'submitted' ? '已交卷' : '作答中（未提交）'} · 已答 {attempt.answered} / {attempt.total}
              </option>)}
            </select></label>}
            {quizId && !attemptsLoading && !attempts.length && <p className="form-hint" style={{ margin: 0 }}>这份测验还没有作答记录。</p>}
            {attemptPreview && attemptPreview.answered < attemptPreview.total && <p className="form-hint" role="status"
              data-unanswered={attemptPreview.total - attemptPreview.answered} style={{ margin: 0 }}>
              这份作答有 {attemptPreview.total - attemptPreview.answered} 题未作答；未答不计错，也不会成为独立证据。
            </p>}
            <div><button type="button" className="button primary" disabled={disabled || !attemptId} onClick={() => void bind()}>
              <Link2 size={14} />绑定整份作答</button></div>
            <p className="form-hint" style={{ margin: 0 }}>帮助状态由服务端根据作答记录判定；未提交的作答不能绑定，未作答的题目只报告不计入证据，重复绑定同一份作答不会重复计数。</p>
          </>}
      </section>
    </section>}

    <LearningJournal notebookId={notebookId} locked={locked} onOpenQuiz={onOpenQuiz} onOpenSourceEvidence={onOpenSourceEvidence} />
  </section>
}
