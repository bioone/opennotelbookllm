import { useEffect, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, Download } from 'lucide-react'
import { errorMessage, request } from './api'
import { useStudioTask } from './useStudioTask'
import { useVerifiedVideo } from './useVerifiedVideo'
import type { Source } from './types'
import { bindScenes, sceneInput, type Deck, type Line, type NarratedVideo, type PageBinding, type SceneDecision, type SlidePage } from './slides/sceneBindings'
import { SceneHistory, SceneNarration } from './slides/SceneNarration'

type PageDraft = { id: string; title: string; bullets: string; instruction: string }
// R3-T16: plan-mode decks carry the content plan and its generated revisions
// next to the pages. The UI only edits plan text and reviews the plan; every
// other field is owned by the core routes and sent back unchanged.
type PlanFact = { text: string; source_id: string; version_id?: string | null; page?: number | null; quote?: string | null }
type PlanNumber = { label?: string; value: string; unit?: string | null; source_cell: string; source_id?: string | null }
type PlanPage = { page_id: string | null; position: number; layout: string; title: string; bullets: string[]; instruction?: string | null; creative: boolean; placeholder?: boolean; facts: PlanFact[]; numbers: PlanNumber[] }
type ContentPlan = { version: number; goal: string; purpose: string; source_ids: string[]; sources: { source_id: string; version_id: string | null }[]; pages: PlanPage[]; plan_revision?: number; review_state?: string; reviewed_revision?: number | null }
type PlanRevision = { revision: number; saved_at: string }
type PlanOutline = NonNullable<Deck['outline']> & { revisions?: PlanRevision[]; deleted_pages?: string[] }
type PlanDeck = Deck & { plan?: ContentPlan | null; plan_revision?: number; plan_review_state?: string; outline?: PlanOutline }
type PlanDraft = { index: number; title: string; bullets: string }
const planStateLabel: Record<string, string> = { draft: '待审核', reviewed: '已审核', stale: '来源已变化' }
const planLayoutLabel: Record<string, string> = { note: '备注页', metric: '数值页' }
const durationReason: Record<string, string> = {
  decoder_missing: '本机没有独立的解码器，未核验成片时长',
  encoder_missing: '本机没有可用的编码器，未生成可播放的成片',
  verification_failed: '解码器读出的成片不符合旁白时间线，已删除半成品',
  artifact_missing: '记录中的成片文件不在工作区',
  artifact_mismatch: '目录里的影片与记录不一致，未声称可播放',
  artifact_unrecorded: '这份记录早于摘要记录，无法确认文件身份',
}
function durationLabel(check: NarratedVideo['duration_check']) {
  if (!check) return '时长检查：这份记录早于检查功能，未做核验。'
  if (check.ok === true) {
    return `时长检查：解码器量出 ${check.decoded_ms} 毫秒，旁白合计 ${check.planned_ms} 毫秒（允许相差 ${check.tolerance_ms} 毫秒），由 ${check.checked_by} 核验。`
  }
  return `时长检查：${durationReason[check.reason ?? ''] ?? check.reason ?? '未完成'}；旁白合计 ${check.planned_ms} 毫秒。`
}
const kindLabel: Record<string, string> = { title: '标题', chart: '数值', unit: '单位', citation: '引文', note: '备注' }

export function SlideEditor({ sources, notebookId, onCreateShort, deckId, initialRenderId, onChanged }: { sources: Source[]; notebookId: string; onCreateShort?: (deck: Deck) => void; deckId?: string; initialRenderId?: string; onChanged?: () => void }) {
  const task = useStudioTask(notebookId)
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '')
  const [deck, setDeck] = useState<PlanDeck | null>(null)
  const [unitDraft, setUnitDraft] = useState<{ id: string; text: string } | null>(null)
  const [drafts, setDrafts] = useState(() => new Map<string, Line>())
  const [video, setVideo] = useState<NarratedVideo | null>(null)
  const { bindings, history } = bindScenes(deck?.pages ?? [], video, drafts)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // G56: creation is a mode choice. The two-page demo keeps the old route;
  // plan mode collects goal, purpose and sources and runs the real plan route.
  const [createMode, setCreateMode] = useState<'demo' | 'plan'>('demo')
  const [planTitle, setPlanTitle] = useState('')
  const [planGoal, setPlanGoal] = useState('')
  const [planPurpose, setPlanPurpose] = useState('slides')
  // G57: the outline is reviewed here, and one page is edited without touching
  // the others. The backend keeps every page's own hash and review state.
  const [draft, setDraft] = useState<PageDraft | null>(null)
  const [planDraft, setPlanDraft] = useState<PlanDraft | null>(null)
  const [planNotice, setPlanNotice] = useState('')
  const [confirmDelete, setConfirmDelete] = useState('')
  const [speak, setSpeak] = useState(true)
  const needsReview = deck?.pages.some(page => page.review_state === 'needs_review') ?? false
  const plan = deck?.plan ?? null
  const planRevision = plan?.plan_revision ?? deck?.plan_revision ?? 0
  const planReviewed = plan?.review_state === 'reviewed' && plan.reviewed_revision === planRevision
  const planRevisions = deck?.outline?.revisions ?? []
  const planGeneratedCurrent = planRevisions.some(item => item.revision === planRevision)
  // A drafted page with no evidence keeps its placeholder mark until a person
  // edits and saves it; the review stays closed while any remain.
  const planPlaceholders = plan?.pages.flatMap((page, index) => page.placeholder ? [index + 1] : []) ?? []
  const planPageHash = (position: number) => deck?.pages.find(page => page.position === position)?.content_hash ?? null

  // R2-T18: reopening an existing deck loads its pages, outline, narration and
  // the render that was already made for it. The new-deck controls stay away.
  useEffect(() => {
    if (!deckId) return
    let cancelled = false
    setBusy(true); setError('')
    void (async () => {
      try {
        const loaded = await request<Deck>('GET', `/api/slides/${deckId}`)
        if (cancelled) return
        setDeck(loaded)
        setSourceId(loaded.source_id)
        setUnitDraft(null)
        setDrafts(new Map())
        setPlanDraft(null)
        setPlanNotice('')
        setVideo(null)
        const renderId = initialRenderId ?? loaded.video_id
        if (renderId) {
          const current = await request<NarratedVideo>('GET', `/api/videos/${renderId}`)
          if (cancelled) return
          if (current.deck_id !== loaded.id) throw new Error('视频与所选幻灯片不匹配，请重新打开任务。')
          setVideo(current)
        }
      } catch (cause) {
        if (!cancelled) setError(errorMessage(cause))
      } finally {
        if (!cancelled) setBusy(false)
      }
    })()
    return () => { cancelled = true }
  }, [deckId, initialRenderId])

  async function generate() {
    setBusy(true); setError('')
    try {
      const created = await request<Deck>('POST', `/api/notebooks/${notebookId}/slides`, { source_id: sourceId })
      setDeck(created)
      setUnitDraft(null)
      setDrafts(new Map())
      setPlanDraft(null)
      setPlanNotice('')
      setVideo(null)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** The desktop draft is a core service now: the goal ranks the source's own
   * lines and the purpose shapes the page roles. Placeholder pages come back
   * explicitly and cannot be approved until a person edits and confirms them. */
  async function createPlan(event: FormEvent) {
    event.preventDefault()
    const goal = planGoal.trim()
    if (!sourceId || !goal) { setError('内容计划需要选择来源并填写目标。'); return }
    setBusy(true); setError('')
    try {
      const drafted = await request<{ pages: PlanPage[]; placeholder_pages: number; missing?: string | null }>(
        'POST', `/api/notebooks/${notebookId}/slide-plans/draft`, { source_ids: [sourceId], goal, purpose: planPurpose })
      const created = await request<PlanDeck>('POST', `/api/notebooks/${notebookId}/slide-plans`, {
        title: planTitle.trim() || goal, goal, purpose: planPurpose, source_ids: [sourceId], pages: drafted.pages,
      })
      setDeck(created)
      setUnitDraft(null)
      setDrafts(new Map())
      setPlanDraft(null)
      setPlanNotice(drafted.placeholder_pages > 0
        ? (drafted.missing ?? `有 ${drafted.placeholder_pages} 页仍是待补证据的模板，请逐页编辑确认后再确认计划。`)
        : '')
      setVideo(null)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function saveUnit(objectId: string, text: string) {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const updated = await request<Deck>('PATCH', `/api/slides/${deck.id}/objects/${objectId}`, { text })
      setDeck(updated)
      setUnitDraft(null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** Re-read the deck so a changed source table shows its review state. */
  async function reloadDeck() {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const current = await request<Deck>('GET', `/api/slides/${deck.id}`)
      setDeck(current)
      const renderId = video?.id ?? current.video_id
      setVideo(renderId ? await request<NarratedVideo>('GET', `/api/videos/${renderId}`) : null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  function beginEdit(page: SlidePage) {
    const outline = page.outline
    setDraft({ id: page.id, title: outline?.title ?? page.title ?? '', bullets: (outline?.bullets ?? []).join('\n'), instruction: outline?.instruction ?? '' })
    setConfirmDelete('')
  }

  async function savePage() {
    if (!deck || !draft) return
    setBusy(true); setError('')
    try {
      const updated = await request<Deck>('PATCH', `/api/slides/${deck.id}/pages/${draft.id}`, {
        title: draft.title.trim(),
        bullets: draft.bullets.split('\n').map(line => line.trim()).filter(Boolean),
        instruction: draft.instruction.trim(),
      })
      setDeck(updated); setDraft(null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  function beginPlanEdit(index: number, page: PlanPage) {
    setPlanDraft({ index, title: page.title, bullets: page.bullets.join('\n') })
    setPlanNotice('')
  }

  /** Replace one page's text. The core validates the whole plan and bumps the
   * revision, which re-arms the review gate before any page can be generated. */
  async function savePlanPage() {
    if (!deck || !plan || !planDraft) return
    setBusy(true); setError('')
    try {
      const pages = plan.pages.map((page, index) => index === planDraft.index
        ? { ...page, title: planDraft.title.trim(), bullets: planDraft.bullets.split('\n').map(line => line.trim()).filter(Boolean), placeholder: false }
        : page)
      const updated = await request<PlanDeck>('PATCH', `/api/slides/${deck.id}/plan`, {
        base_revision: planRevision,
        goal: plan.goal,
        purpose: plan.purpose,
        source_ids: plan.source_ids,
        pages,
      })
      setDeck(updated); setPlanDraft(null)
      setPlanNotice(`已保存为第 ${updated.plan?.plan_revision ?? updated.plan_revision} 修订，需重新审核后才能生成页面。`)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** Approve exactly this plan revision. The core refuses when a cited source
   * was reparsed or the revision moved on since the reviewer saw it; the UI
   * shows the stale state instead of approving silently. */
  async function reviewPlan() {
    if (!deck || !plan) return
    setBusy(true); setError('')
    try {
      const updated = await request<PlanDeck>('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: planRevision })
      setDeck(updated)
      setPlanNotice(`第 ${updated.plan?.plan_revision ?? updated.plan_revision} 修订已审核，可以生成页面。`)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function generatePlanPages() {
    if (!deck || !plan) return
    setBusy(true); setError('')
    try {
      const updated = await request<PlanDeck>('POST', `/api/slides/${deck.id}/generate`, {})
      setDeck(updated); setPlanDraft(null)
      setPlanNotice(`第 ${updated.plan?.plan_revision ?? updated.plan_revision} 修订已生成 ${updated.pages.length} 页。`)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function adoptValue(page: SlidePage) {
    if (!deck) return
    setBusy(true); setError('')
    try {
      setDeck(await request<Deck>('PATCH', `/api/slides/${deck.id}/pages/${page.id}`, { adopt_source_value: true }))
      if (page.objects.some(object => object.id === unitDraft?.id)) setUnitDraft(null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function removePage(page: SlidePage) {
    if (!deck) return
    if (confirmDelete !== page.id) { setConfirmDelete(page.id); return }
    setBusy(true); setError('')
    try {
      setDeck(await request<Deck>('DELETE', `/api/slides/${deck.id}/pages/${page.id}`))
      editLine(page.id, null)
      setConfirmDelete('')
      setDraft(null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** Bring a deleted page back under its plan identity. Restore is its own
   * action: a generate never resurrects a deleted page by itself. */
  async function restorePage(pageId: string) {
    if (!deck) return
    setBusy(true); setError('')
    try {
      setDeck(await request<PlanDeck>('POST', `/api/slides/${deck.id}/pages/${pageId}/restore`, {}))
      setPlanNotice('已恢复这一页；生成页面时会按计划位置重排。')
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** Move one page a step. The route rewrites positions only: page ids,
   * content hashes and the narration bound to each page id stay untouched. */
  async function movePage(page: SlidePage, direction: 1 | -1) {
    if (!deck || busy) return
    const from = deck.pages.findIndex(item => item.id === page.id)
    const to = from + direction
    if (from < 0 || to < 0 || to >= deck.pages.length) return
    const order = deck.pages.map(item => item.id)
    const [moved] = order.splice(from, 1)
    order.splice(to, 0, moved)
    setBusy(true); setError('')
    try {
      setDeck(await request<PlanDeck>('PATCH', `/api/slides/${deck.id}/pages/order`, { order }))
    } catch (cause) {
      setError(errorMessage(cause))
      // A refused order leaves the server list authoritative; re-read it so the
      // rows keep the positions the core actually holds.
      try { setDeck(await request<PlanDeck>('GET', `/api/slides/${deck.id}`)) } catch { /* keep the refusal message */ }
    } finally { setBusy(false) }
  }

  function editLine(pageId: string, line: Line | null) {
    setDrafts(current => {
      const next = new Map(current)
      if (line) next.set(pageId, line)
      else next.delete(pageId)
      return next
    })
  }

  async function renderVideo() {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const scenes = bindings.map(sceneInput)
      setVideo(await task.run<NarratedVideo>(`/api/slides/${deck.id}/video`, { scenes, speak }))
      setDrafts(new Map())
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function rebuildScene(binding: PageBinding) {
    const { scene, page } = binding
    if (!video || !scene) return
    setBusy(true); setError('')
    try {
      // The existing route identifies a stored scene by its original position
      // in this render, even when the deck now displays its page elsewhere.
      const body = { ...sceneInput(binding), base_revision_id: scene.revision_id }
      const updated = await task.run<NarratedVideo>(`/api/videos/${video.id}/scenes/${scene.position}`, body, 'PATCH')
      // A task result is reopened through GET. Compare the originally edited
      // scene's revision since GET deliberately has no transient rebuilt flags.
      setVideo({ ...updated, scenes: updated.scenes.map(item => ({
        ...item, rebuilt: item.position === scene.position && item.revision_id !== scene.revision_id,
      })) })
      editLine(page.id, null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function reviewScene({ page, scene, dirty }: PageBinding, decision: SceneDecision) {
    if (!video || !scene?.revision_id || busy || dirty) return
    setBusy(true); setError('')
    try {
      const response = await request<NarratedVideo>('POST', `/api/videos/${video.id}/scenes/${scene.position}/reviews`, {
        decision, request_id: crypto.randomUUID(), page_id: page.id, revision_id: scene.revision_id,
      })
      setVideo(current => current?.id === video.id ? response : current)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** Current head, or a pinned generated revision (`?revision=N`), which the
   * core serves from the snapshot saved when that revision was generated. */
  async function download(revision?: number) {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const file = await request<{ filename: string; base64: string }>(
        'GET', revision ? `/api/slides/${deck.id}/pptx?revision=${revision}` : `/api/slides/${deck.id}/pptx`)
      const bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }))
      const link = document.createElement('a')
      link.href = url
      link.download = file.filename.endsWith('.pptx') ? file.filename : `${file.filename}.pptx`
      link.click()
      URL.revokeObjectURL(url)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  return <div className="artifact-editor" data-deck-id={deck?.id}>
    {task.controls}
    {!deckId && <label>{createMode === 'plan' ? '计划来源' : '来源表格'}<select aria-label={createMode === 'plan' ? '计划来源' : '来源表格'} value={sourceId} onChange={event => setSourceId(event.target.value)}>{sources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}</select></label>}
    {!deckId && <fieldset className="slide-create-mode" style={{ display: 'grid', gap: 4 }}>
      <legend>创建方式</legend>
      <label className="check-label"><input type="radio" name="slide-create-mode" checked={createMode === 'demo'} disabled={busy} onChange={() => setCreateMode('demo')} />两页演示（现有）</label>
      <label className="check-label"><input type="radio" name="slide-create-mode" checked={createMode === 'plan'} disabled={busy} onChange={() => setCreateMode('plan')} />计划式内容计划（5–8 页，先审核后生成）</label>
    </fieldset>}
    {!deckId && createMode === 'plan' && <form className="form" aria-label="创建内容计划" onSubmit={createPlan} style={{ gap: 10 }}>
      <label>计划标题<input aria-label="计划标题" disabled={busy} value={planTitle} placeholder="留空则使用目标作为标题" onChange={event => setPlanTitle(event.target.value)} /></label>
      <label>计划目标<input aria-label="计划目标" required disabled={busy} value={planGoal} placeholder="例如：解释实验的测量结果" onChange={event => setPlanGoal(event.target.value)} /></label>
      <label>用途<select aria-label="计划用途" disabled={busy} value={planPurpose} onChange={event => setPlanPurpose(event.target.value)}>
        <option value="slides">幻灯片</option><option value="report">报告</option><option value="guide">指南</option><option value="faq">常见问题</option>
      </select></label>
      <p className="form-hint" style={{ margin: 0 }}>计划会从所选资料起草 5 页带证据的内容；提交后逐页编辑、确认计划，再生成页面。</p>
      <footer><button type="submit" className="button primary" disabled={busy || !sourceId || !planGoal.trim()}>创建内容计划</button></footer>
    </form>}
    <div className="artifact-actions">
      {!deckId && createMode === 'demo' && <button className="button primary" type="button" disabled={busy || !sourceId} onClick={() => void generate()}>生成幻灯片</button>}
      {deck && <button className="button secondary" type="button" disabled={busy || Boolean(plan && !(planReviewed && planGeneratedCurrent))} onClick={() => void download()}>导出 PPTX</button>}
      {deck && <button className="button secondary" type="button" disabled={busy} onClick={() => void reloadDeck()}>刷新核对</button>}
      {deck && <button className="button secondary" type="button" disabled={busy || needsReview || deck.pages.length < 2} onClick={() => void renderVideo()}>生成叙述视频</button>}
      {deck && <label className="check-label"><input type="checkbox" aria-label="朗读旁白" checked={speak} disabled={busy} onChange={event => setSpeak(event.target.checked)} />朗读旁白（使用默认语音模型）</label>}
      {deck && onCreateShort && <button className="button secondary" type="button" disabled={busy} onClick={() => onCreateShort(deck)}>从幻灯片制作短视频</button>}
    </div>
    {deck && !plan && deck.pages.length < 2 && <p className="form-hint">生成新视频至少需要两页。</p>}
    {deck && needsReview && <p className="form-hint" data-testid="video-needs-review">请先核对变更页的最新数值，再重建对应场景或生成新视频。</p>}
    {error && <p className="task-center-error" role="alert">{error}</p>}
    {plan && <section className="slide-plan" data-testid="slide-plan" aria-label="内容计划">
      <h3>内容计划 · 第 {planRevision} 修订 · {planStateLabel[plan.review_state ?? ''] ?? plan.review_state ?? '未知'}</h3>
      <div className="slide-page-meta">
        <small data-testid="plan-boundaries">页数边界 5–8 页，当前 {plan.pages.length} 页</small>
        <small>目标：{plan.goal}</small>
        <small data-testid="plan-generated">{planGeneratedCurrent ? `第 ${planRevision} 修订已生成页面` : `第 ${planRevision} 修订尚未生成页面`}</small>
      </div>
      <div className="artifact-actions">
        <button className="button primary" type="button" data-testid="plan-review" disabled={busy || planReviewed || plan.review_state === 'stale' || planPlaceholders.length > 0} onClick={() => void reviewPlan()}>确认计划</button>
        <button className="button primary" type="button" data-testid="plan-generate" disabled={busy || !planReviewed} onClick={() => void generatePlanPages()}>生成页面</button>
        {planRevisions.map(item => <button key={item.revision} className="button secondary" type="button" disabled={busy} onClick={() => void download(item.revision)}>{item.revision === planRevision ? `导出第 ${item.revision} 修订（当前）` : `导出第 ${item.revision} 修订（已固定）`}</button>)}
      </div>
      {!planReviewed && <p className="form-hint" data-testid="plan-review-gate">审核门：计划尚未审核通过，暂不生成页面；每次修改都会产生新修订，需要重新确认。</p>}
      {planPlaceholders.length > 0 && <p className="form-hint" data-testid="plan-placeholder-gate">第 {planPlaceholders.join('、')} 页仍是未填写的模板；请逐页编辑并保存，补充引用或确认保留创作说明后再确认计划。</p>}
      {plan.review_state === 'stale' && <p className="form-hint" data-testid="plan-stale">来源资料版本已变化，请按当前证据重新编辑并确认。</p>}
      {planNotice && <p role="status" data-testid="plan-notice">{planNotice}</p>}
      {plan.pages.map((page, index) => {
        const hash = planPageHash(index + 1)
        return <article key={page.page_id ?? `plan-${index}`} className="slide-plan-page" data-testid={`plan-page-${index + 1}`}>
          <h4>第 {index + 1} / {plan.pages.length} 页 · {page.title}</h4>
          <div className="slide-page-meta">
            <small>{planLayoutLabel[page.layout] ?? page.layout}</small>
            <small>边界：第 {index + 1} 页 / 共 {plan.pages.length} 页</small>
            {page.creative && <small>创作说明：无来源事实</small>}
            {page.placeholder && <small className="slide-review-flag">待补充模板</small>}
            {hash && <small data-testid={`plan-page-hash-${index + 1}`}>{planGeneratedCurrent ? `内容哈希 ${hash.slice(0, 12)}` : `上一生成版哈希 ${hash.slice(0, 12)}（当前修订未生成）`}</small>}
          </div>
          {page.bullets.length > 0 && <div className="slide-outline"><small>要点</small><ul>{page.bullets.map((bullet, bulletIndex) => <li key={bulletIndex}>{bullet}</li>)}</ul></div>}
          {page.facts.length > 0 && <div className="slide-outline"><small>事实证据</small><ul>{page.facts.map((fact, factIndex) => <li key={factIndex}>{fact.text} · 来源 {fact.source_id}{fact.page != null ? ` · 第 ${fact.page} 页` : ''}{fact.quote ? ` · 引句“${fact.quote}”` : ''}</li>)}</ul></div>}
          {page.numbers.length > 0 && <div className="slide-outline"><small>数值证据</small><ul>{page.numbers.map((number, numberIndex) => <li key={numberIndex}>{number.label ?? '数值'} {number.value}{number.unit ? ` ${number.unit}` : ''} · 单元格 {number.source_cell}{number.source_id ? ` · 来源 ${number.source_id}` : ''}</li>)}</ul></div>}
          <div className="slide-page-actions"><button className="button secondary" type="button" disabled={busy || plan.review_state === 'stale'} onClick={() => beginPlanEdit(index, page)}>编辑计划页</button></div>
          {planDraft?.index === index && <div className="slide-page-editor">
            <label>标题<input aria-label={`计划第 ${index + 1} 页标题`} maxLength={120} value={planDraft.title} onChange={event => setPlanDraft({ ...planDraft, title: event.target.value })} /></label>
            <label>要点（每行一条）<textarea aria-label={`计划第 ${index + 1} 页要点`} rows={3} value={planDraft.bullets} onChange={event => setPlanDraft({ ...planDraft, bullets: event.target.value })} /></label>
            <div className="artifact-actions">
              <button className="button primary" type="button" data-testid={`plan-save-${index + 1}`} disabled={busy} onClick={() => void savePlanPage()}>保存计划页</button>
              <button className="button secondary" type="button" disabled={busy} onClick={() => setPlanDraft(null)}>取消</button>
            </div>
          </div>}
        </article>
      })}
      {(deck?.outline?.deleted_pages ?? []).length > 0 && <div className="slide-outline" data-testid="plan-deleted-pages">
        <small>已删除的页面（生成时不会自动恢复）</small>
        <ul>{(deck?.outline?.deleted_pages ?? []).map(pageId => {
          const planned = plan.pages.find(page => page.page_id === pageId)
          if (!planned) return null
          return <li key={pageId}>第 {plan.pages.indexOf(planned) + 1} 页 · {planned.title}
            <button className="button secondary" type="button" disabled={busy} onClick={() => void restorePage(pageId)}>恢复这一页</button>
          </li>
        })}</ul>
      </div>}
    </section>}
    {bindings.map((binding, index) => {
      const { page } = binding
      const unit = page.objects.find(object => object.kind === 'unit')
      const unitText = unitDraft && unitDraft.id === unit?.id ? unitDraft.text : unit?.text ?? ''
      return <section key={page.id} data-page-id={page.id}>
        <h3>第 {page.position} 页</h3>
        <div className="slide-page-meta"><small>内容哈希 {(page.content_hash ?? '未记录').slice(0, 12)}</small>{page.review_state === 'needs_review' && <strong className="slide-review-flag">需重新核对</strong>}</div>
        {page.review && <div className="slide-review" role="status"><p>来源表已更新，这一页记录的数字与当前单元格不同：</p><ul>{page.review.differences.map((diff, index) => <li key={index}>{diff.field}：{String(diff.old ?? '无')} → {String(diff.new ?? '无')}</li>)}</ul><button className="button secondary" type="button" disabled={busy} onClick={() => void adoptValue(page)}>按最新数值重写这一页</button></div>}
        {page.outline && page.outline.bullets.length > 0 && <div className="slide-outline"><small>大纲要点</small><ul>{page.outline.bullets.map((bullet, index) => <li key={index}>{bullet}</li>)}</ul></div>}
        {page.objects.map(object => <p key={object.id}><small>{kindLabel[object.kind] ?? object.kind}</small> {object.id === unit?.id
          ? <><input aria-label="单位文字" value={unitText} disabled={busy} onChange={event => setUnitDraft({ id: object.id, text: event.target.value })} /><button className="button secondary" type="button" disabled={busy} onClick={() => void saveUnit(object.id, unitText)}>保存单位</button></>
          : <strong>{object.text}</strong>}{object.citation && object.kind !== 'citation' ? <small>引文 {object.citation}</small> : null}</p>)}
        <div className="slide-page-actions"><button className="icon-button small" type="button" aria-label={`上移第 ${page.position} 页`} disabled={busy || index === 0} onClick={() => void movePage(page, -1)}><ArrowUp size={15} /></button><button className="icon-button small" type="button" aria-label={`下移第 ${page.position} 页`} disabled={busy || index === bindings.length - 1} onClick={() => void movePage(page, 1)}><ArrowDown size={15} /></button><button className="button secondary" type="button" disabled={busy} onClick={() => beginEdit(page)}>编辑此页</button><button className="text-button danger" type="button" disabled={busy} onClick={() => void removePage(page)}>{confirmDelete === page.id ? '确认删除此页' : '删除此页'}</button></div>
        {draft?.id === page.id && <div className="slide-page-editor"><label>标题<input aria-label={`第 ${page.position} 页标题`} maxLength={120} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label><label>要点（每行一条）<textarea aria-label={`第 ${page.position} 页要点`} rows={3} value={draft.bullets} onChange={event => setDraft({ ...draft, bullets: event.target.value })} /></label><label>给这一页的指令（选填）<input aria-label={`第 ${page.position} 页指令`} maxLength={500} value={draft.instruction} onChange={event => setDraft({ ...draft, instruction: event.target.value })} /></label><div className="artifact-actions"><button className="button primary" type="button" disabled={busy} onClick={() => void savePage()}>保存这一页</button><button className="button secondary" type="button" disabled={busy} onClick={() => setDraft(null)}>取消</button></div></div>}
        <SceneNarration binding={binding} busy={busy}
          editingPage={draft?.id === page.id || page.objects.some(object => object.id === unitDraft?.id)}
          onReview={decision => void reviewScene(binding, decision)}
          onChange={line => editLine(page.id, line)} onUndo={() => editLine(page.id, null)}
          onRebuild={() => void rebuildScene(binding)} />
      </section>
    })}
    <SceneHistory history={history} />
    {video && <p>成片 {video.final_sha256.slice(0, 12)}</p>}
    {video && <p data-testid="video-duration-check">{durationLabel(video.duration_check)}</p>}
    {video?.encoder.playable && video.encoder.video_sha256 && <ExplainerMedia key={video.id} render={video} />}
    {video && !video.encoder.playable && <p className="form-hint">本机没有可播放的成片（{video.encoder.state ?? '未编码'}）；分镜时间线与字幕仍然可用。</p>}
  </div>
}

// G52: the explainer's finished film and its subtitle sidecar. The film is
// read through the same byte-verified path the short-video studio uses: the
// SHA-256 is checked before the player or a download is offered.
function ExplainerMedia({ render }: { render: NarratedVideo }) {
  const { player, verified, error, retry, download } = useVerifiedVideo(`/api/videos/${render.id}/media`, render.encoder.video_sha256 ?? '')
  const [subtitleError, setSubtitleError] = useState('')
  async function downloadSubtitles() {
    setSubtitleError('正在准备字幕…')
    try {
      const file = await request<{ filename: string; vtt: string }>('GET', `/api/videos/${render.id}/subtitles`)
      const url = URL.createObjectURL(new Blob([file.vtt], { type: 'text/vtt' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = file.filename.endsWith('.vtt') ? file.filename : `${file.filename}.vtt`
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setSubtitleError('')
    } catch (cause) { setSubtitleError(errorMessage(cause)) }
  }
  return <section className="explainer-video" aria-label="讲解视频成片">
    <h4>讲解视频成片</h4>
    {!verified && !error && <p role="status">正在读取并校验成片…</p>}
    <video controls playsInline preload="metadata" ref={player} aria-label="讲解视频预览" width={640} height={360}
      onError={event => { if (event.currentTarget.error && verified) setSubtitleError('当前播放器无法解码此成片。你可以下载已校验的 MP4。') }} />
    {error && <div><p role="alert">{error}</p><button type="button" className="text-button" onClick={retry}>重试读取成片</button></div>}
    <div className="artifact-actions">
      <button type="button" className="button secondary" disabled={!verified} onClick={download}><Download size={14} /> 下载 MP4</button>
      <button type="button" className="button secondary" onClick={() => void downloadSubtitles()}>下载字幕 VTT</button>
    </div>
    {subtitleError && subtitleError !== '正在准备字幕…' && <p role="alert">{subtitleError}</p>}
  </section>
}
