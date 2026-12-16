// R4-T18 style-rule review surface.
//
// This is where the genre rules become reviewable: each rule shows its slot,
// its human-readable value, the works and exact edit signals that justify it,
// and the counterexamples. The author accepts or rejects a rule and the choice
// is recorded as an explicit edit signal (never as a writing sample).
//
// The same surface starts a blind A/B: one control draft and one style-adjusted
// draft are shown under labels A/B, and which label carries the rules stays
// sealed in the core until the author decides. The rigor line reports that the
// two drafts passed the same claim/caveat comparison.
//
// Every comparison is a single-use authorization: the consent is off by
// default, names what is sent, where it is sent and how many model calls it
// costs, and resets on genre/section/round changes or stale scope. The panel
// also lets a reopened session continue an undecided review without calling
// the model again.
//
// Routes used (the desktop IPC allowlist must allow them before this page is
// mounted):
//   GET  /api/notebooks/{id}/style-rules?genre=...
//   POST /api/notebooks/{id}/style-rules/{rule_id}/decision
//   GET  /api/notebooks/{id}/style-reviews
//   POST /api/notebooks/{id}/style-reviews
//   GET  /api/notebooks/{id}/style-reviews/{review_id}
//   POST /api/notebooks/{id}/style-reviews/{review_id}/decision
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Eye, Loader2, Pencil, RefreshCw, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from '../api'
import './rule-review.css'

type RuleDecision = { state: string; at_ms: number }
type RuleEvidence = {
  signal_id: string
  intent: string
  work_id: string
  work_title?: string | null
  at_ms?: number | null
  revision_id?: string | null
  base_revision_id?: string | null
  block_id?: string | null
  section_heading?: string | null
  before?: string | null
  after?: string | null
  source?: string | null
}
type StyleRule = {
  id: string
  genre: string
  slot: string
  action: string
  value: string
  label: string
  state: string
  applied: boolean
  support_works: number
  support_families: string[]
  basis_signal_ids: string[]
  counterexample_works: number
  counterexample_families?: string[]
  counterexample_signal_ids: string[]
  sample_ids: string[]
  evidence?: RuleEvidence[]
  last_evidence_ms?: number | null
  decision?: RuleDecision | null
}
type StyleExample = { sample_id: string; work_id: string; stats: { chars: number; words: number; sentences: number }; state: string }
type PlanRule = { id: string; slot: string; action: string; value?: string }
type StylePlan = {
  genre: string
  revision: string
  applied: boolean
  sealed?: boolean
  rules: PlanRule[]
  examples: StyleExample[]
  explain_ids: string[]
  protected: string[]
  max_rules?: number
  max_examples?: number
  descriptive?: { documents: number; paragraph_chars: { p25: number; p50: number; p75: number } }
}
type RulesView = {
  notebook_id?: string
  genre: string | null
  sealed?: boolean
  genres: { genre: string; works: number; samples: number; rules_active: number; rules_pending: number; rules_blocked: number }[]
  rules: StyleRule[]
  plan: StylePlan | null
  policy: { sample_policy: string; min_support_works: number; max_rules: number; max_examples: number; protected: string[] }
  provenance?: { text_stored?: boolean; prompt_stored?: boolean; remote?: boolean; ai_pool_guard?: boolean }
}
type Rigor = {
  equivalent: boolean
  differences?: string[]
  claims: { control: { total: number; trusted: number }; adjusted: { total: number; trusted: number } }
  evidence?: { control: { labels: string[] }; adjusted: { labels: string[] } }
  caveats: { control: { missing_limits: number; markers?: string[] }; adjusted: { missing_limits: number; markers?: string[] } }
  protected: { matched: boolean; measurements?: { control: string[]; adjusted: string[] } }
}
type Review = {
  review_id: string
  artifact_id?: string
  revision_id?: string
  section_id?: string
  genre: string
  model_name?: string | null
  blind: boolean
  decided: boolean
  drafts: { label: string; body: string }[]
  rules: { id: string; slot: string; action: string; value: string }[]
  explain_ids: string[]
  rigor: Rigor
  created_ms?: number
  revealed?: { a: string | null; b: string | null }
  decision?: { choice: string; adjusted: boolean; at_ms?: number }
}
type ReviewListItem = {
  review_id: string
  artifact_id: string
  revision_id: string
  section_id: string
  genre: string
  blind: boolean
  decided: boolean
  choice?: string | null
  created_ms?: number
}

const stateLabel: Record<string, string> = {
  active: '已启用',
  needs_confirmation: '待确认',
  collecting: '证据收集中',
  blocked: '被反例阻止',
  rejected: '已拒绝',
}
const genreNames: Record<string, string> = {
  review: '文献综述',
  brief: '组会简报',
  decision: '决策备忘',
}
const slotNames: Record<string, string> = {
  opening: '开头',
  closing: '结尾',
  general: '全文',
  structure: '结构',
  transition: '过渡',
  measurement: '测量与数字',
}
const choiceLabel: Record<string, string> = {
  a: '更喜欢稿 A',
  b: '更喜欢稿 B',
  tie: '两稿相当',
  skip: '跳过并结束本轮',
}

function genreName(name: string) { return genreNames[name] ?? name }
function slotName(slot: string) { return slotNames[slot] ?? slot }
function formatTime(ms?: number | null) {
  if (!ms) return ''
  const value = new Date(ms)
  if (Number.isNaN(value.getTime())) return ''
  return value.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function RuleReview({ notebookId, artifactId, revisionId, revisionNumber, sections = [], genre: initialGenre, providerId, providerLabel, onEditSection, onClose }: {
  notebookId: string
  artifactId?: string
  revisionId?: string
  revisionNumber?: number
  sections?: { id: string; heading: string }[]
  genre: string
  providerId?: string
  providerLabel?: string
  onEditSection?: (sectionId: string) => void
  onClose?: () => void
}) {
  const [genre, setGenre] = useState(initialGenre)
  const [knownGenres, setKnownGenres] = useState<RulesView['genres']>([])
  const [view, setView] = useState<RulesView | null>(null)
  const [viewLoading, setViewLoading] = useState(true)
  const [viewError, setViewError] = useState('')
  const [sectionId, setSectionId] = useState(sections[0]?.id ?? '')
  const [includeExamples, setIncludeExamples] = useState(false)
  const [consent, setConsent] = useState(false)
  const [review, setReview] = useState<Review | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  const [resumeCandidate, setResumeCandidate] = useState<ReviewListItem | null>(null)
  const [activeDraft, setActiveDraft] = useState('a')
  const [busy, setBusy] = useState(false)
  const [busyAction, setBusyAction] = useState('')
  const [failedAction, setFailedAction] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const panelRef = useRef<HTMLElement | null>(null)
  const consentInput = useRef<HTMLInputElement | null>(null)
  const mounted = useRef(true)
  const loadSeq = useRef(0)
  const resumeSeq = useRef(0)
  const genreRef = useRef(genre)
  const scrollPositions = useRef<Record<string, number>>({})
  const pendingScroll = useRef<{ label: string; value: number } | null>(null)
  genreRef.current = genre

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; loadSeq.current++; resumeSeq.current++ }
  }, [])

  const load = useCallback(async (name: string): Promise<RulesView | null> => {
    const seq = ++loadSeq.current
    setViewLoading(true)
    setViewError('')
    try {
      const value = await request<RulesView>('GET', `/api/notebooks/${notebookId}/style-rules?genre=${encodeURIComponent(name)}`)
      if (!mounted.current || seq !== loadSeq.current || genreRef.current !== name) return null
      setView(value)
      if (value.genres?.length) setKnownGenres(value.genres)
      return value
    } catch (cause) {
      if (mounted.current && seq === loadSeq.current && genreRef.current === name) setViewError(errorMessage(cause))
      return null
    } finally {
      if (mounted.current && seq === loadSeq.current) setViewLoading(false)
    }
  }, [notebookId])

  useEffect(() => { void load(genre) }, [genre, load])

  useEffect(() => {
    if (sectionId && sections.some(section => section.id === sectionId)) return
    const next = sections[0]?.id ?? ''
    if (next === sectionId) return
    setSectionId(next)
    setReview(null)
    setConsent(false)
    setIncludeExamples(false)
  }, [sections, sectionId])

  const checkResume = useCallback(async () => {
    if (!artifactId || !revisionId) { setResumeCandidate(null); return }
    const seq = ++resumeSeq.current
    try {
      const data = await request<{ reviews: ReviewListItem[] }>('GET', `/api/notebooks/${notebookId}/style-reviews`)
      if (!mounted.current || seq !== resumeSeq.current) return
      const found = (data.reviews ?? [])
        .filter(item => !item.decided && item.blind && item.artifact_id === artifactId && item.revision_id === revisionId && item.genre === genre)
        .sort((left, right) => (right.created_ms ?? 0) - (left.created_ms ?? 0))[0] ?? null
      setResumeCandidate(found)
    } catch {
      if (mounted.current && seq === resumeSeq.current) setResumeCandidate(null)
    }
  }, [notebookId, artifactId, revisionId, genre])

  useEffect(() => { void checkResume() }, [checkResume])

  useLayoutEffect(() => {
    const pending = pendingScroll.current
    if (!pending || pending.label !== activeDraft) return
    pendingScroll.current = null
    const container = panelRef.current?.closest('.modal-body') as HTMLElement | null
    if (container) container.scrollTop = Math.min(pending.value, Math.max(0, container.scrollHeight - container.clientHeight))
  }, [activeDraft])

  const rules = view?.rules ?? []
  const activeRules = rules.filter(rule => rule.state === 'active')
  const plannedRules = view?.plan?.rules ?? []
  const appliedRuleIds = new Set(plannedRules.map(rule => rule.id))
  const minSupport = view?.policy.min_support_works ?? 3
  const maxRules = view?.policy.max_rules ?? view?.plan?.max_rules ?? 3
  const maxExamples = view?.policy.max_examples ?? view?.plan?.max_examples ?? 2
  const exampleCount = view?.plan?.examples?.length ?? 0
  const currentGenre = view?.genres.find(item => item.genre === genre)
  const genreWorks = currentGenre?.works ?? 0
  const currentSection = sections.find(section => section.id === sectionId)
  const sealed = Boolean(view?.sealed || view?.plan?.sealed)
  const canReview = Boolean(artifactId && revisionId && sectionId && view?.plan?.applied && !sealed && activeRules.length > 0)
  const modelName = providerLabel || '默认模型连接'

  // A single-use authorization belongs to one exact scope. Any change to the
  // genre, section, revision, rule plan, example choice, provider or round
  // makes the old confirmation stale, so it is cleared and must be re-granted.
  const scopeKey = [
    genre,
    sectionId,
    revisionId ?? '',
    view?.plan?.revision ?? '',
    activeRules.map(rule => rule.id).join(','),
    includeExamples ? 'examples' : 'no-examples',
    providerId ?? '',
    review?.review_id ?? 'no-review',
    review?.decided ? 'decided' : 'open',
  ].join('|')
  const scopeKeyRef = useRef(scopeKey)
  useEffect(() => {
    if (scopeKeyRef.current === scopeKey) return
    scopeKeyRef.current = scopeKey
    setConsent(false)
  }, [scopeKey])

  function changeGenre(next: string) {
    if (busy || next === genre) return
    loadSeq.current++
    resumeSeq.current++
    genreRef.current = next
    setGenre(next)
    setView(null)
    setViewLoading(true)
    setViewError('')
    setReview(null)
    setConsent(false)
    setIncludeExamples(false)
    setResumeCandidate(null)
    setError('')
    setNotice('')
    setFailedAction('')
  }

  function changeSection(next: string) {
    if (busy || next === sectionId) return
    setSectionId(next)
    setReview(null)
    setConsent(false)
    setIncludeExamples(false)
    setError('')
    setNotice('')
    setFailedAction('')
  }

  async function perform(kind: string, action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setBusyAction(kind)
    setFailedAction('')
    setError('')
    setNotice('')
    try {
      await action()
    } catch (cause) {
      setError(errorMessage(cause))
      setFailedAction(kind)
    } finally {
      setBusy(false)
      setBusyAction('')
    }
  }

  function decideRule(rule: StyleRule, decision: 'accept' | 'reject') {
    const label = rule.value || rule.label
    const revoking = rule.state === 'active' || rule.decision?.state === 'accepted'
    void perform('rule', async () => {
      const value = await request<{ rule: StyleRule }>('POST', `/api/notebooks/${notebookId}/style-rules/${rule.id}/decision`, { decision })
      setNotice(decision === 'accept'
        ? `已启用「${value.rule.value || label}」，下次生成会按计划应用。不会改写你的正文。`
        : revoking
          ? `已撤销偏好「${value.rule.value || label}」：规则立即停用，不再进入下次生成；不会删除你的正文或作品。`
          : `已拒绝「${value.rule.value || label}」，规则立即停用；不会删除你的正文或作品。`)
      await load(genre)
    })
  }

  function excludeEvidence(rule: StyleRule, item: RuleEvidence) {
    const label = rule.value || rule.label
    void perform('exclude', async () => {
      await request('POST', `/api/notebooks/${notebookId}/edit-signals/${encodeURIComponent(item.signal_id)}/exclude`, {})
      const next = await load(genre)
      if (!mounted.current || !next) return
      const updated = next.rules.find(entry => entry.id === rule.id)
      if (!updated) {
        setNotice(`已排除这条依据「${label}」：剩余依据不足以保留这条规则，规则已不再出现。`)
        return
      }
      const stateText = stateLabel[updated.state] ?? updated.state
      setNotice(`已排除这条依据「${label}」：支持作品从 ${rule.support_works} 篇变为 ${updated.support_works} 篇，规则状态变为「${stateText}」${updated.state === 'active' ? '，仍会进入本次生成计划。' : '，不再进入本次生成计划。'}`)
    })
  }

  function startReview() {
    if (!artifactId || !revisionId || !sectionId || !canReview || !consent || busy || viewLoading) return
    const include = includeExamples && exampleCount > 0
    void perform('start', async () => {
      setConsent(false)
      try {
        const value = await request<Review>('POST', `/api/notebooks/${notebookId}/style-reviews`, {
          artifact_id: artifactId,
          revision_id: revisionId,
          section_id: sectionId,
          genre,
          include_examples: include,
          ...(providerId ? { provider_id: providerId } : {}),
        })
        if (!mounted.current) return
        setReview(value)
        setActiveDraft(value.drafts[0]?.label ?? 'a')
        setResumeCandidate(null)
        setNotice('两份草稿已生成，哪一份应用了风格规则在选择前不会揭晓。请先读完两稿再选择；选择不会改动正文。')
      } finally {
        setIncludeExamples(false)
      }
    })
  }

  function decide(choice: 'a' | 'b' | 'tie' | 'skip') {
    if (!review || busy) return
    void perform('decide', async () => {
      const value = await request<Review>('POST', `/api/notebooks/${notebookId}/style-reviews/${review.review_id}/decision`, { choice })
      setReview(value)
      setConsent(false)
      setIncludeExamples(false)
      if (choice === 'a' || choice === 'b') {
        const adjusted = value.decision?.adjusted === true
        setNotice(adjusted
          ? '已记录：你更喜欢风格调整稿。这条偏好增加一次支持；正文没有改变，也不会自动加入写作样本。'
          : '已记录：你更喜欢未调整稿。相关规则会记为一次反例并暂停生效；正文没有改变，也不会自动加入写作样本。')
      } else if (choice === 'tie') {
        setNotice('已记录：两稿相当。本轮不写入偏好或反例，规则状态不变，正文没有改变。')
      } else {
        setNotice('本轮已跳过并结束：不记录偏好，规则状态不变，正文没有改变。')
      }
      await load(genre)
      void checkResume()
    })
  }

  async function resumeReview() {
    if (!resumeCandidate || reviewLoading || busy) return
    setReviewLoading(true)
    setError('')
    setNotice('')
    setFailedAction('')
    try {
      const value = await request<Review>('GET', `/api/notebooks/${notebookId}/style-reviews/${resumeCandidate.review_id}`)
      if (!mounted.current) return
      if (artifactId && value.artifact_id && value.artifact_id !== artifactId) throw new Error('这轮对比不属于当前作品，未恢复。')
      if (revisionId && value.revision_id && value.revision_id !== revisionId) throw new Error('这轮对比针对其他修订版本，未恢复。')
      setReview(value)
      if (value.section_id && sections.some(section => section.id === value.section_id)) setSectionId(value.section_id)
      setActiveDraft(value.drafts[0]?.label ?? 'a')
      setResumeCandidate(null)
      setConsent(false)
      setIncludeExamples(false)
      setNotice('已恢复上次未完成的对比，没有重新调用模型。')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setReviewLoading(false)
    }
  }

  function discardReview() {
    const wasDecided = Boolean(review?.decided)
    setReview(null)
    setActiveDraft('a')
    setConsent(false)
    setIncludeExamples(false)
    setError('')
    setFailedAction('')
    setNotice(wasDecided ? '本轮对比已收起。如需再次对比，请重新授权。' : '已暂时收起本轮对比；需要时可从上方继续。')
    void checkResume()
  }

  function switchDraft(label: string) {
    if (label === activeDraft) return
    const container = panelRef.current?.closest('.modal-body') as HTMLElement | null
    if (container) scrollPositions.current[activeDraft] = container.scrollTop
    pendingScroll.current = { label, value: scrollPositions.current[label] ?? 0 }
    setActiveDraft(label)
  }

  const rigor = review?.rigor
  const rigorSummary = rigor
    ? `主张核对：两稿各 ${rigor.claims.control.total} 处，可信 ${rigor.claims.control.trusted} 处${rigor.claims.control.total === rigor.claims.adjusted.total && rigor.claims.control.trusted === rigor.claims.adjusted.trusted ? '（一致）' : '（不一致）'}；受保护内容${rigor.protected.matched ? '一致' : '不一致'}`
    : ''

  const reviewChoice = review?.decision?.choice ?? ''
  const docTitle = currentSection?.heading ?? '未选择小节'
  const errorText = viewError || error

  return <section id="rule-review-panel" className="rule-review" data-testid="rule-review" aria-label="体裁风格规则与盲评" ref={panelRef} aria-busy={viewLoading || busy}>
    <header className="rule-review-header">
      <div className="rule-review-title">
        <strong><ShieldCheck size={15} />体裁风格与盲评</strong>
        <span>只有你手动启用的同体裁偏好会进入生成；原文和已写正文不会被替换。</span>
      </div>
      <div className="rule-review-header-actions">
        <label className="rule-review-field">风格体裁
          <select aria-label="风格体裁" value={genre} disabled={busy} onChange={event => changeGenre(event.target.value)}>
            {(view?.genres.length ? view.genres : knownGenres.length ? knownGenres : [{ genre, works: 0, samples: 0, rules_active: 0, rules_pending: 0, rules_blocked: 0 }]).map(item =>
              <option key={item.genre} value={item.genre}>{genreName(item.genre)}（作品 {item.works}）</option>)}
          </select>
        </label>
        <button type="button" className="button secondary compact" disabled={busy || viewLoading} onClick={() => void load(genre)}><RefreshCw size={13} className={viewLoading ? 'spin' : ''} />刷新</button>
        {onClose && <button type="button" className="button secondary compact" onClick={onClose}>关闭面板</button>}
      </div>
    </header>

    <p className="form-hint">规则只来自你在同体裁作品里明确表达的编辑偏好；事实更正、一次性要求和模型文本永远不会成为风格来源。范文只存本机指针，默认不进入远端；只有你在本次授权里明确勾选并选择后才随规则发送。</p>

    {errorText && <div className="rule-review-error" role="alert">
      <AlertTriangle size={15} />
      <span>{errorText}</span>
      {viewError && <button type="button" className="button secondary compact" disabled={viewLoading} onClick={() => void load(genre)}>重试</button>}
      {!viewError && failedAction === 'start' && <button type="button" className="button secondary compact" onClick={() => { setError(''); consentInput.current?.focus() }}>重新授权</button>}
    </div>}
    {notice && <p className="rule-review-notice" role="status"><CheckCircle2 size={15} />{notice}</p>}
    {viewLoading && <p className="rule-review-status" role="status"><Loader2 size={14} className="spin" />正在读取风格规则…</p>}

    {resumeCandidate && !review && <div className="rule-review-resume" data-testid="resume-review">
      <div>
        <strong>有一轮未完成的对比</strong>
        <p className="form-hint">体裁「{genreName(resumeCandidate.genre)}」· 小节「{sections.find(section => section.id === resumeCandidate.section_id)?.heading ?? '原小节'}」{resumeCandidate.created_ms ? ` · ${formatTime(resumeCandidate.created_ms)}` : ''}。继续查看不会重新调用模型，也不会再次发送你的内容。</p>
      </div>
      <button type="button" className="button secondary" disabled={busy || reviewLoading} onClick={() => void resumeReview()}>{reviewLoading ? <Loader2 size={14} className="spin" /> : <Eye size={14} />}{reviewLoading ? '正在恢复…' : '继续上次对比'}</button>
    </div>}

    {view && view.genres.length > 1 && <p className="form-hint">其他体裁：{view.genres.filter(item => item.genre !== genre).map(item => `${genreName(item.genre)}（待确认 ${item.rules_pending}，已启用 ${item.rules_active}，阻止 ${item.rules_blocked}）`).join('；')}</p>}

    {view && !viewError && rules.length === 0 && <div className="rule-review-empty" data-testid="rule-review-empty">
      <p className="rule-review-empty-lead">这个体裁还没有可审阅的规则。先给这一段标记一种写法。</p>
      <div className="rule-progress-row">
        <span className="rule-progress" aria-hidden="true">{Array.from({ length: minSupport }, (_, index) => <i key={index} className={index < genreWorks ? 'done' : ''} />)}</span>
        <span className="rule-progress-label">已有 {genreWorks} / {minSupport} 篇不同作品</span>
      </div>
      <p>在正文里点「编辑此节」，把这次修改的意图选为「编辑偏好候选」并保存。系统只从你明确标记的修改里学习写法；同一篇作品反复修改只算 1 篇，必须是 {minSupport} 篇不同作品出现同一种偏好。</p>
      <p>达到 {minSupport} 篇不同作品后，规则会进入「待确认」；只有你点「启用」才会进入下次生成计划（每次最多 {maxRules} 条规则）。事实更正、一次性要求和模型文本永远不会成为风格来源。</p>
      {onEditSection && sectionId && <div className="rule-review-empty-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={() => onEditSection(sectionId)}><Pencil size={14} />编辑此节并标记写法</button>
      </div>}
    </div>}

    {view?.plan && <div className="rule-review-plan" data-testid="rule-plan" data-plan-applied={String(view.plan.applied)}>
      <p className="form-hint">这次生成会应用 {view.plan.rules.length} 条规则（已启用 {activeRules.length} 条，每次最多 {maxRules} 条），最多附 {maxExamples} 段已确认短示范；受保护内容：{view.plan.protected.join('、')}。</p>
      {plannedRules.length > 0 && <p className="rule-plan-rules">本次入选：{plannedRules.map(rule => rule.value || rule.action).join('；')}</p>}
      {activeRules.length > plannedRules.length && !sealed && <p className="form-hint">另有 {activeRules.length - plannedRules.length} 条已启用规则超出每次最多 {maxRules} 条的上限，未进入本次生成计划。</p>}
      {sealed && <p className="rule-review-warning" role="status"><AlertTriangle size={14} />备份恢复尚未确认：规则在确认恢复前不会应用，盲评也不可用。</p>}
      <details className="rule-details">
        <summary>计划技术详情</summary>
        <p>体裁：{genreName(view.plan.genre)} · 计划版本：{view.plan.revision.slice(0, 12)}</p>
        <p>解释引用 {view.plan.explain_ids.length} 项 · 范文指针 {view.plan.examples.length} 个 · 样例作品 {view.plan.descriptive?.documents ?? 0} 份</p>
        <p>策略：{view.policy.sample_policy === 'local_only' ? '范文只存本机指针' : view.policy.sample_policy}；规则来自明确编辑意图；最少 {minSupport} 篇不同作品支持。</p>
      </details>
    </div>}
    {view && !view.plan && <p className="form-hint">这次生成会应用 0 条规则。</p>}

    <ul className="rule-list" aria-label="可审阅的风格规则">
      {rules.map(rule => {
        const ruleValue = rule.value || rule.action || rule.label
        const applied = Boolean(rule.applied) && Boolean(view?.plan?.applied) && !sealed
        const inPlan = appliedRuleIds.has(rule.id)
        const stateText = stateLabel[rule.state] ?? rule.state
        const showProgress = rule.state === 'collecting' || rule.state === 'needs_confirmation'
        const canRevoke = rule.state === 'active' || rule.decision?.state === 'accepted'
        const evidence = rule.evidence ?? []
        return <li key={rule.id} data-rule-id={rule.id} data-rule-state={rule.state} data-rule-applied={String(applied)}>
          <div className="rule-card-head">
            <div className="rule-card-heading">
              <h3>{ruleValue}</h3>
              <p className="rule-card-state">{stateText} · 位置：{slotName(rule.slot)}</p>
            </div>
            <span className={`rule-badge rule-badge-${rule.state}`}>{applied || inPlan ? '已进入本次生成计划' : (sealed && rule.state === 'active' ? '恢复封存中，暂不应用' : rule.state === 'active' ? '已启用，未进入本次计划' : stateText)}</span>
          </div>
          {evidence.length > 0 && <details className="rule-evidence-details" open data-testid="rule-evidence">
            <summary>依据与改动（{evidence.length} 条）</summary>
            <ul className="rule-evidence-list">
              {evidence.map(item => {
                const title = item.work_title || '未命名作品'
                const heading = item.section_heading || ''
                const when = formatTime(item.at_ms)
                const provenance = `出处：${title}${heading ? ` · 小节「${heading}」` : ''}${when ? ` · ${when}` : ''}`
                const hasDiff = item.before != null || item.after != null
                const kind = item.intent === 'reject' ? '反例' : item.intent === 'preference' ? '偏好依据' : (item.intent || '依据')
                return <li key={item.signal_id} className="rule-evidence-item" data-signal-id={item.signal_id} data-evidence-source={item.source || 'declared'} data-evidence-intent={item.intent}>
                  <div className="rule-evidence-item-head">
                    <span className="rule-evidence-kind">{kind}</span>
                    <span className="rule-evidence-provenance">{provenance}</span>
                  </div>
                  {hasDiff ? <>
                    {item.before != null
                      ? <p className="rule-diff rule-diff-before">改前：{item.before}</p>
                      : <p className="rule-diff rule-diff-missing">改前：（原版本没有这一句）</p>}
                    {item.after != null
                      ? <p className="rule-diff rule-diff-after">改后：{item.after}</p>
                      : <p className="rule-diff rule-diff-missing">改后：（新版本删除了这一句）</p>}
                  </> : <p className="rule-evidence-declared">声明的偏好：这条依据没有附带的改前/改后句</p>}
                  <div className="rule-evidence-actions">
                    <button type="button" className="button secondary compact" disabled={busy || viewLoading || sealed} onClick={() => excludeEvidence(rule, item)} aria-label={`排除这条依据：${title}${heading ? ` · ${heading}` : ''}`}>排除这条依据</button>
                  </div>
                </li>
              })}
            </ul>
          </details>}
          {showProgress && <div className="rule-progress-row">
            <span className="rule-progress" aria-hidden="true">{Array.from({ length: minSupport }, (_, index) => <i key={index} className={index < rule.support_works ? 'done' : ''} />)}</span>
            <span>{rule.support_works} / {minSupport} 篇不同作品支持{rule.support_works < minSupport ? '（同一篇反复修改只算 1 篇）' : ''}</span>
          </div>}
          <p className="rule-evidence">依据：支持作品 {rule.support_works} 篇 · {rule.basis_signal_ids.length} 条明确偏好{rule.counterexample_works > 0 ? `；反例作品 ${rule.counterexample_works} 篇 · ${rule.counterexample_signal_ids.length} 条反例` : '；无反例'}{rule.last_evidence_ms ? ` · 最近依据 ${formatTime(rule.last_evidence_ms)}` : ''}</p>
          {rule.state === 'active' && (inPlan || applied) && !sealed && <p className="form-hint">已启用，会进入本次生成计划。</p>}
          {rule.state === 'active' && sealed && <p className="form-hint">已启用，但备份恢复尚未确认，暂不进入本次生成计划。</p>}
          {rule.state === 'needs_confirmation' && <p className="form-hint">待确认：已有 {rule.support_works} 篇不同作品支持。点「启用」后，这条规则才会进入下次生成计划。</p>}
          {rule.state === 'collecting' && <p className="form-hint">证据收集中，还差 {Math.max(0, minSupport - rule.support_works)} 篇不同作品（同一篇反复修改只算 1 篇）；达到 {minSupport} 篇后进入待确认。</p>}
          {rule.state === 'blocked' && <p className="form-hint">被反例阻止：有 {rule.counterexample_works} 篇作品给出了反例，规则先停用；你仍可手动启用覆盖。</p>}
          {rule.state === 'rejected' && <p className="form-hint">已拒绝（已撤销偏好）：这条偏好已停用；需要时可以重新启用。不会删除你的正文或作品。</p>}
          {!applied && rule.state === 'active' && !sealed && activeRules.length > plannedRules.length && <p className="form-hint">已启用，但每次最多应用 {maxRules} 条规则，本次未进入计划。</p>}
          <div className="rule-card-actions">
            {rule.state !== 'active' && <button type="button" className="button secondary compact" disabled={busy || viewLoading || sealed} onClick={() => decideRule(rule, 'accept')} aria-label={`启用 ${ruleValue}`}>{rule.state === 'rejected' ? '重新启用' : '启用'}</button>}
            {rule.state !== 'rejected' && <button type="button" className="button secondary compact" disabled={busy || viewLoading || sealed} onClick={() => decideRule(rule, 'reject')} aria-label={`拒绝 ${ruleValue}`}>{canRevoke ? '撤销偏好' : '拒绝'}</button>}
          </div>
          <details className="rule-details">
            <summary>查看依据与技术记录</summary>
            <p>规则位置：{rule.slot || 'general'} · 动作：{rule.action}</p>
            <p>支持作品族：{rule.support_families.length ? rule.support_families.join('、') : '无'}</p>
            <p>反例作品族：{rule.counterexample_families?.length ? rule.counterexample_families.join('、') : '无'}</p>
            <p>依据信号（{rule.basis_signal_ids.length}）：{rule.basis_signal_ids.length ? rule.basis_signal_ids.join('、') : '无'}</p>
            {rule.counterexample_signal_ids.length > 0 && <p>反例信号（{rule.counterexample_signal_ids.length}）：{rule.counterexample_signal_ids.join('、')}</p>}
            <p>样例指针：{rule.sample_ids.length ? `${rule.sample_ids.length} 个已确认样例` : '无'}</p>
            {rule.decision && <p>最近人工决定：{rule.decision.state === 'accepted' ? '启用' : '拒绝'} · {formatTime(rule.decision.at_ms)}</p>}
          </details>
        </li>
      })}
    </ul>

    {artifactId && <div className="rule-review-start" data-testid="review-authorization">
      <div className="rule-auth-head">
        <h3>本次授权</h3>
        <p className="form-hint">只授权这一次盲评；切换体裁、小节、示范范围或开始新一轮后需要重新确认。</p>
      </div>
      <dl className="rule-scope">
        <div>
          <dt>发送内容</dt>
          <dd>{plannedRules.length} 条本次入选规则{plannedRules.length ? `（${plannedRules.map(rule => rule.value || rule.action).join('；')}）` : ''}{activeRules.length > plannedRules.length ? `，已启用共 ${activeRules.length} 条，每次最多 ${maxRules} 条` : ''}；{exampleCount > 0 ? (includeExamples ? `另附 ${exampleCount} 段已确认本人短示范` : `不附示范（有 ${exampleCount} 段已确认短示范可选，默认不发送）`) : '没有已确认短示范，只发送规则'}；模型连接：{modelName}；预计调用模型 2 次（对照稿 1 次 + 风格稿 1 次）。</dd>
        </div>
        <div>
          <dt>作用范围</dt>
          <dd>体裁「{genreName(genre)}」· 小节「{docTitle}」· {revisionNumber ? `第 ${revisionNumber} 版` : '当前修订'}；只生成这一节的对照草稿，不覆盖正文。</dd>
        </div>
        <div>
          <dt>不会发送</dt>
          <dd>事实更正、一次性要求、模型生成文本、未确认的段落。</dd>
        </div>
      </dl>
      <div className="rule-review-controls">
        <label className="rule-review-field">盲评小节
          <select aria-label="盲评小节" value={sectionId} disabled={busy || viewLoading || !sections.length} onChange={event => changeSection(event.target.value)}>
            {sections.map(section => <option key={section.id} value={section.id}>{section.heading}</option>)}
          </select>
        </label>
        {exampleCount > 0 ? <label className="rule-review-field rule-example-field">已确认短示范
          <select aria-label="是否附上已确认短示范" value={includeExamples ? 'include' : 'none'} disabled={busy || viewLoading || !canReview} onChange={event => { setIncludeExamples(event.target.value === 'include'); setConsent(false) }}>
            <option value="none">不发送（默认只发规则）</option>
            <option value="include">本次附上 {exampleCount} 段已确认短示范</option>
          </select>
        </label> : <p className="form-hint">没有已确认的本人短示范；本次只发送规则，不发送任何范文。</p>}
      </div>
      <div className="rule-consent-row">
        <label className="check-label"><input ref={consentInput} type="checkbox" checked={consent} disabled={busy || viewLoading || !canReview} onChange={event => setConsent(event.target.checked)} />本次允许按以上范围发送请求并调用模型 2 次（只生效一次）</label>
        <p className="form-hint">{!canReview ? (sealed ? '备份恢复尚未确认，暂时不能授权盲评。' : '先启用至少 1 条规则，才能授权盲评。') : consent ? '已确认本次范围；请求完成或切换范围后会自动取消勾选。' : '勾选后才能开始盲评；不会自动发送你的内容。'}</p>
      </div>
      {busyAction === 'start' && <p className="rule-review-status" role="status"><Loader2 size={14} className="spin" />正在调用模型生成两份草稿…（共 2 次调用）</p>}
      <div className="rule-start-actions">
        <button type="button" className="button primary" disabled={busy || viewLoading || !canReview || !consent} onClick={startReview}>{busyAction === 'start' ? <Loader2 size={14} className="spin" /> : <Eye size={14} />}{busyAction === 'start' ? '正在生成两稿…' : '开始盲评'}</button>
        <span className="form-hint">生成两稿需调用模型 2 次；正文保持不变。</span>
      </div>
    </div>}

    {review && <section className="blind-review" data-testid="blind-review" data-review-id={review.review_id} aria-label="盲评对比">
      <div className="blind-heading">
        <div>
          <h3>{review.decided ? '本轮对比结果' : '哪一稿更适合这一节？'}</h3>
          <p className="form-hint">两稿引用同一份材料，原文保持不变。{review.decided ? '本轮选择已记录。' : '选择前不会揭晓哪一稿使用了你的风格偏好。'}选择只记录你的判断，不会改动正文，也不会自动提交写作样本。</p>
        </div>
        {!review.decided && <div className="blind-tabs" role="tablist" aria-label="切换草稿">
          {review.drafts.map(draft => <button key={draft.label} type="button" role="tab" aria-selected={activeDraft === draft.label} className={activeDraft === draft.label ? 'active' : ''} onClick={() => switchDraft(draft.label)}>稿 {draft.label.toUpperCase()}</button>)}
        </div>}
      </div>
      <div className="blind-drafts" data-active={activeDraft}>
        {review.drafts.map(draft => {
          const label = draft.label.toLowerCase()
          const selected = review.decision?.choice === label
          return <article key={draft.label} className="blind-draft" data-label={label} data-selected={selected ? 'true' : undefined}>
            <h4>稿 {draft.label.toUpperCase()}</h4>
            <p className="blind-draft-body">{draft.body}</p>
            {!review.decided && <div className="blind-draft-actions">
              <button type="button" className="button secondary blind-choice" disabled={busy} onClick={() => decide(label === 'a' ? 'a' : 'b')}>更喜欢 {draft.label.toUpperCase()}</button>
            </div>}
            {review.decided && selected && <p className="blind-draft-mark" role="status">你更喜欢这一稿</p>}
          </article>
        })}
      </div>
      {!review.decided && <div className="blind-footer">
        <p className="form-hint">「两稿相当」与「跳过并结束本轮」都只结束本轮，不写入偏好或反例，也不会改变正文；跳过不记录任何偏好。</p>
        <div className="blind-decisions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => decide('tie')}>两稿相当</button>
          <button type="button" className="button secondary" disabled={busy} onClick={() => decide('skip')}>跳过并结束本轮</button>
        </div>
      </div>}
      {review.decided && review.revealed && <div className="blind-result" role="status" data-testid="blind-result">
        <p><strong>你的选择：{choiceLabel[reviewChoice] || reviewChoice || '已记录'}</strong></p>
        <p>揭晓：稿 A 是{review.revealed.a === 'adjusted' ? '风格调整稿' : '未调整稿'}，稿 B 是{review.revealed.b === 'adjusted' ? '风格调整稿' : '未调整稿'}。</p>
        <p>正文保持不变；这次选择只作为本地编辑信号，不会自动加入写作样本，也不会覆盖当前小节。</p>
      </div>}
      <div className="blind-footer-actions">
        <button type="button" className="text-button" disabled={busy} onClick={discardReview}>{review.decided ? '收起本轮对比' : '稍后再看（保留本轮）'}</button>
      </div>
      <details className="rule-details blind-details">
        <summary>核对依据与技术记录</summary>
        <p>本次对照规则（{review.rules.length}）：{review.rules.length ? review.rules.map(rule => rule.value || rule.action).join('；') : '无'}</p>
        {rigor && <p>严谨性核对：{rigor.equivalent ? '两稿一致通过' : '两稿未通过'} · {rigorSummary}；引用编号与限定条件已比较。</p>}
        {rigor?.differences && rigor.differences.length > 0 && <p>差异：{rigor.differences.join('；')}</p>}
        {review.model_name && <p>模型：{review.model_name}</p>}
        {review.created_ms ? <p>创建时间：{formatTime(review.created_ms)}</p> : null}
        <p>解释引用 {review.explain_ids.length} 项 · 对比编号：{review.review_id}</p>
      </details>
    </section>}
  </section>
}
