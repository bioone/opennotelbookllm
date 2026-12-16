import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Download, Printer, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from '../api'
import { chartGeometry, readSeriesV2 } from '../data-tables/series'
import { VersionPassage } from '../VersionPassage'
import { DepthSwitch, type ReaderDepthPlan } from './DepthSwitch'
import './reading.css'

// R4-T13 / R4-T16. The learning reader: one saved report revision projected by
// the core as ArticleSpec/v1 is rendered here with native components only.
// Claims, limits and evidence are identical at every depth; the depth selects
// which explanation/demonstration is shown. When the revision saved layered
// explanations (`sections[].layers`), each layer is shown in a stable block
// above the claims; old revisions say honestly that no layers were stored and
// never receive invented text. The component renders plain JSON — never model
// HTML or MDX, never a dynamic import, never IPC — and the only network calls
// are the local core API endpoints that served this page (no provider calls).

export type ReaderLevel = 'brief' | 'core' | 'deep'

type SpecEvidence = { id: string; sourceVersionId: string; locator: string; title: string }
type SpecClaim = {
  id: string; type: string; evidenceIds: string[]; statement: string; qualification: string
  verificationStatus?: 'supported' | 'needs_review'; verificationReason?: string | null
  verificationOriginal?: string[]
}
type SpecBlock = {
  id: string; sectionId: string; kind: 'prose' | 'foldDemo' | 'selfCheck' | string
  claimIds: string[]; levels: ReaderLevel[]; fallback: string; props: { body?: string }
}
type SpecComponent = {
  id: string; kind: string; sourceKind?: string; sectionId?: string | null
  claimIds: string[]; levels?: ReaderLevel[]; status?: string; render?: string
  reason?: string | null; fallback: string
  props?: { title?: string; table?: { columns: unknown[]; rows: unknown[][] }; provenance?: Record<string, unknown>; series?: unknown; body?: string; text?: string }
}
type SpecAnchor = {
  claimId: string; evidenceAlias: string; evidenceId: string; label?: number
  revisionNumber: number; sourceId?: string | null; chunkId?: string | null; href: string
}
type SpecLayerRow = { label: string; value: string; claimId?: string }
type SpecLayerBrief = { level: 'brief'; label: string; text?: string; condition?: string; provenance?: string }
type SpecLayerCore = { level: 'core'; label: string; text?: string; link?: string; rows?: SpecLayerRow[] }
type SpecLayerDeep = {
  level: 'deep'; label: string; text?: string; mechanism?: string; counterexample?: string
  changedAssumption?: string; prompt?: string
}
type SpecLayer = SpecLayerBrief | SpecLayerCore | SpecLayerDeep
type SpecLayers = { brief?: SpecLayerBrief; core?: SpecLayerCore; deep?: SpecLayerDeep }
type SpecSection = {
  id: string; heading: string; claimIds: string[]; blockIds: string[]
  layers?: SpecLayers | null; layersSource?: 'stored' | 'missing'; selectedLayer?: SpecLayer | null
}
export type ArticleView = {
  schemaVersion: string
  article: {
    schemaVersion: string; articleId: string; revision: { id: string; number: number }; title: string
    evidence: SpecEvidence[]; claims: SpecClaim[]; blocks: SpecBlock[]
  }
  validation: { ok: boolean; spec_digest: string; degradations: { kind?: string; reason?: string }[] }
  levels: Record<ReaderLevel, string[]>
  sections: SpecSection[]
  components: SpecComponent[]
  anchors: SpecAnchor[]
  layerProjection?: { storedSections: number; missingSections: number; selectedLevel?: ReaderLevel | null }
}
type Resolution = {
  status: string; reason?: string; content: string; open_version: boolean; open_current?: boolean
  source_id?: string; chunk_id?: string; source_title?: string; page?: number | null
}
// One resolved citation snapshot, keyed by revision + claim + evidence. The
// label and title are captured at click time so the open disclosure keeps
// naming the exact citation it was opened from.
type ResolvedCitation = { resolution: Resolution; label: number; title: string; revision: number }

const levelLabels: Record<ReaderLevel, string> = { brief: '速读', core: '精读', deep: '深读' }
const layerHeadings: Record<ReaderLevel, string> = {
  brief: '速读 · 先看结论与条件',
  core: '精读 · 对照条件与证据',
  deep: '深读 · 机制、反例与迁移',
}
const layerAdds: Record<ReaderLevel, string> = {
  brief: '本层增加：先给结论，并标明适用条件与出处。',
  core: '本层增加：测量条件、证据行与因果联系，每行可回到原句。',
  deep: '本层增加：机制、反例、改动一个假设与自解提示；演示可跳过。',
}
const typeLabels: Record<string, string> = {
  reported: '资料报告', author: '作者解释', inference: '综合推断', reader: '读者观点', demonstration: '教学构造',
}

function ChartFigure({ component, onBack }: { component: SpecComponent; onBack: string }) {
  const series = readSeriesV2(component.props?.series)
  const geometry = series ? chartGeometry(series) : null
  const columns = component.props?.table?.columns
  const rows = component.props?.table?.rows
  const provenance = component.props?.provenance ?? {}
  const digest = String(provenance.inputDigest ?? '')
  const degraded = component.status === 'degraded'
  return <figure className="reader-chart" data-component-kind="chart" data-component-id={component.id}
    data-component-status={component.status ?? 'rendered'}>
    <figcaption className="reader-chart-caption">
      图表 · <a href={onBack}>回到引用主张</a>
      <span className="reader-chart-provenance">出处：成果 {String(provenance.artifactId ?? '未记录')} · 分析 {String(provenance.analysisId ?? '未记录')} · 输入摘要 {digest.slice(0, 12)}…</span>
    </figcaption>
    {degraded && <p role="status">{component.reason ?? '图表不可用，已按保守策略降级为原始数据表。'}</p>}
    {geometry && !degraded && <svg role="img" aria-label="分组数值图" viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      width={geometry.width} height={geometry.height} className="reader-chart-svg">
      <line className="reader-chart-axis" x1={40} y1={geometry.zeroY} x2={geometry.width - 20} y2={geometry.zeroY} />
      {geometry.kind === 'line' && geometry.segments.map(segment => <line key={`${segment.from}-${segment.to}`}
        className="reader-chart-line" x1={segment.x1} y1={segment.y1} x2={segment.x2} y2={segment.y2} strokeWidth={2} />)}
      {geometry.kind === 'bar' && geometry.bars.map(bar => <rect key={bar.index} className="reader-chart-bar"
        x={bar.x} y={bar.y} width={bar.width} height={bar.height} />)}
      {geometry.points.map(point => <circle key={point.index} className={point.defined ? 'reader-chart-point' : 'reader-chart-point missing'}
        cx={point.x} cy={point.y} r={3} />)}
      {geometry.labels.map(label => <text key={label.index} className="reader-chart-label" x={label.x} y={geometry.height - 8}
        textAnchor="middle">{label.key}</text>)}
    </svg>}
    {Array.isArray(columns) && Array.isArray(rows) && <details className="reader-chart-table">
      <summary>原始数据表（与图同源）</summary>
      <div className="reader-table-scroll">
        <table>
          <thead><tr>{columns.map((column, index) => <th key={index} scope="col">{String(column ?? '')}</th>)}</tr></thead>
          <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{String(cell ?? '')}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </details>}
  </figure>
}

function LayerContent({ layer }: { layer: SpecLayer }) {
  if (layer.level === 'brief') {
    return <>
      {layer.text && <p className="reader-layer-text">{layer.text}</p>}
      {layer.condition && <p className="reader-layer-key"><strong>适用条件</strong><span>{layer.condition}</span></p>}
      {layer.provenance && <p className="reader-layer-key"><strong>出处</strong><span>{layer.provenance}</span></p>}
    </>
  }
  if (layer.level === 'core') {
    return <>
      {layer.text && <p className="reader-layer-text">{layer.text}</p>}
      {(layer.rows?.length ?? 0) > 0 && <ul className="reader-layer-rows">
        {layer.rows!.map((row, index) => <li key={index} data-layer-row={index + 1}>
          <strong>{row.label}</strong>
          <span className="reader-layer-value">{row.value}</span>
          {row.claimId
            ? <a className="reader-layer-back" href={`#claim-${row.claimId}`}>回到原句</a>
            : <span className="reader-layer-unlinked">未记录原句</span>}
        </li>)}
      </ul>}
      {layer.link && <p className="reader-layer-key"><strong>因果联系</strong><span>{layer.link}</span></p>}
    </>
  }
  const hasDemonstration = Boolean(layer.counterexample || layer.changedAssumption || layer.prompt)
  return <>
    {layer.text && <p className="reader-layer-text">{layer.text}</p>}
    {layer.mechanism && <p className="reader-layer-key"><strong>机制</strong><span>{layer.mechanism}</span></p>}
    {hasDemonstration && <details className="reader-layer-demo" data-demonstration="true">
      <summary>演示与迁移练习（可跳过）</summary>
      {layer.counterexample && <p className="reader-layer-key"><strong>反例</strong><span>{layer.counterexample}</span></p>}
      {layer.changedAssumption && <p className="reader-layer-key"><strong>改动一个假设</strong><span>{layer.changedAssumption}</span></p>}
      {layer.prompt && <p className="reader-layer-key"><strong>自己解释</strong><span>{layer.prompt}</span></p>}
    </details>}
  </>
}

function SectionLayer({ section, level, hasAnyStoredLayers }: {
  section: SpecSection
  level: ReaderLevel
  hasAnyStoredLayers: boolean
}) {
  const layer = section.layers?.[level]
  if (layer) {
    return <aside className="reader-layer" data-testid="section-layer" data-layer={level} data-layer-state="stored">
      <h5 className="reader-layer-heading">{layerHeadings[level]}</h5>
      <p className="reader-layer-adds">{layerAdds[level]}</p>
      <LayerContent layer={layer} />
    </aside>
  }
  if (!hasAnyStoredLayers) return null
  return <aside className="reader-layer reader-layer-missing" data-testid="section-layer" data-layer={level} data-layer-state="missing">
    <p className="reader-layer-empty">本小节没有保存{levelLabels[level]}层讲解，下面的事实、限定与证据保持原样。</p>
  </aside>
}

export function Reader({ artifactId, revisionId, onClose, autoFocusLevel = 'core' }: {
  artifactId: string
  revisionId: string
  onClose?: () => void
  autoFocusLevel?: ReaderLevel
}) {
  const [view, setView] = useState<ArticleView | null>(null)
  const [level, setLevel] = useState<ReaderLevel>(autoFocusLevel)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [resolutions, setResolutions] = useState<Record<string, ResolvedCitation>>({})
  const [resolving, setResolving] = useState<string | null>(null)
  const resolutionSequence = useRef('')
  const resolvingToken = useRef(0)
  const [notice, setNotice] = useState('')
  const [depthByConcept, setDepthByConcept] = useState<Record<string, ReaderLevel>>({})
  const rootRef = useRef<HTMLElement | null>(null)
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])

  // Entering the reader is an actual view change: the reading area takes the
  // focus and the first sentence is on screen without hunting for it. The
  // section only exists once the view loaded, so focus follows the data.
  useEffect(() => {
    if (view) rootRef.current?.focus()
  }, [view])

  useEffect(() => {
    let current = true
    setLoading(true); setError('')
    request<ArticleView>('GET', `/api/artifacts/${artifactId}/revisions/${revisionId}/article`)
      .then(value => {
        if (!current) return
        if (value.article.articleId !== artifactId || value.article.revision.id !== revisionId) {
          setError('收到的文章与所选修订不符，请重新打开。')
          return
        }
        setView(value)
      })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [artifactId, revisionId])

  const anchorByClaim = useMemo(() => {
    const map: Record<string, SpecAnchor[]> = {}
    for (const anchor of view?.anchors ?? []) (map[anchor.claimId] ??= []).push(anchor)
    return map
  }, [view])

  const evidenceByAlias = useMemo(() => {
    const map: Record<string, SpecEvidence> = {}
    for (const item of view?.article.evidence ?? []) map[item.id] = item
    return map
  }, [view])

  const aliasEvidence = useMemo(() => {
    const map: Record<string, string> = {}
    for (const anchor of view?.anchors ?? []) map[anchor.evidenceAlias] = anchor.evidenceId
    return map
  }, [view])

  const claimById = useMemo(() => new Map((view?.article.claims ?? []).map(claim => [claim.id, claim])), [view])

  if (loading) return <section aria-label="学习阅读器"><p role="status">正在生成分层阅读页…</p></section>
  if (!view) return <section aria-label="学习阅读器"><p className="error-box" role="alert">{error || '文章不可用。'}</p></section>

  const visible = new Set(view.levels[level] ?? [])
  const hasAnyStoredLayers = view.sections.some(section => Boolean(section.layers && Object.keys(section.layers).length > 0))
  // A per-concept direction from R4-T16 decides the layer for that concept's
  // items; concepts without one keep following the global level buttons. Prose
  // is folded (still on the page) at brief, components follow the spec levels.
  function conceptDepth(claimIds: string[] | undefined): ReaderLevel | undefined {
    for (const claimId of claimIds ?? []) {
      const chosen = depthByConcept[claimId]
      if (chosen) return chosen
    }
    return undefined
  }
  function sectionLevel(section: SpecSection): ReaderLevel {
    return conceptDepth(section.claimIds) ?? level
  }
  function itemShown(item: { id: string; kind?: string; claimIds?: string[]; levels?: ReaderLevel[] }): boolean {
    const chosen = conceptDepth(item.claimIds)
    if (!chosen) return visible.has(item.id)
    if ((item.kind ?? '') === 'prose') return chosen !== 'brief'
    return (item.levels ?? []).includes(chosen)
  }
  function itemFolded(item: { kind?: string; claimIds?: string[] }): boolean {
    return (item.kind ?? '') === 'prose' && conceptDepth(item.claimIds) === 'brief'
  }
  // A prose block that only repeats the sentences already shown as claims is
  // not rendered a second time. The comparison normalizes whitespace and the
  // citation labels, so "甲组…[1]" and the claim text over the same sentence
  // count as one; a block with genuinely new prose still renders.
  function blockAlreadyShown(block: SpecBlock): boolean {
    const body = block.props.body ?? block.fallback ?? ''
    const normalized = (text: string) => text.replace(/\[[0-9]+\]/g, '').replace(/\s+/g, '').trim()
    const seen = normalized(block.claimIds.map(id => claimById.get(id)?.statement ?? '').join(''))
    if (!seen) return false
    const own = normalized(body)
    return own.length > 0 && seen.includes(own)
  }
  const componentsBySection = new Map<string, SpecComponent[]>()
  const omittedBySection = new Map<string, SpecComponent[]>()
  for (const component of view.components) {
    const key = component.sectionId ?? ''
    if (itemShown(component)) {
      componentsBySection.set(key, [...(componentsBySection.get(key) ?? []), component])
    } else if (conceptDepth(component.claimIds)) {
      // Hidden only because of a per-concept brief: show what was omitted
      // instead of silently removing an explanation layer.
      omittedBySection.set(key, [...(omittedBySection.get(key) ?? []), component])
    }
  }

  function switchLevel(next: ReaderLevel) {
    setLevel(next)
  }

  // A citation is resolved by the exact combination of article revision, claim
  // and evidence the button names, never by the claim alone. The first [2] and
  // the first [1] of one sentence are different sources and must open
  // different snapshots.
  function resolutionKey(claimId: string, evidenceId: string): string {
    return `${revisionId}\u0000${claimId}\u0000${evidenceId}`
  }

  async function resolveClaim(claimId: string, evidenceId: string, title: string, label: number, revision: number): Promise<void> {
    setResolving(evidenceId); setError('')
    const token = ++resolvingToken.current
    try {
      const result = await request<Resolution>('GET',
        `/api/artifacts/${artifactId}/revisions/${revision}/evidence/${evidenceId}/resolve`)
      // A quick [2]→[1] switch must not let a late [2] response overwrite the
      // [1] snapshot the reader is looking at now.
      if (live.current && token === resolvingToken.current) {
        const key = resolutionKey(claimId, evidenceId)
        setResolutions(current => ({ ...current, [key]: { resolution: result, label, title, revision } }))
        resolutionSequence.current = `${claimId}\u0000${evidenceId}`
      }
    } catch (cause) {
      if (live.current && token === resolvingToken.current) setError(errorMessage(cause))
    } finally {
      if (live.current && token === resolvingToken.current) setResolving(null)
    }
  }

  async function exportHtml() {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      const file = await request<{ html: string; filename: string }>('GET',
        `/api/artifacts/${artifactId}/revisions/${revisionId}/article-export?level=${level}`)
      const url = URL.createObjectURL(new Blob([file.html], { type: 'text/html;charset=utf-8' }))
      const link = document.createElement('a')
      link.href = url; link.download = file.filename; link.click()
      URL.revokeObjectURL(url)
      setNotice(`已导出 ${file.filename}；离线页面不含脚本，也不发起网络请求。`)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  return <section aria-label="分层阅读" data-article-id={view.article.articleId} data-spec-digest={view.validation.spec_digest}
    ref={rootRef} tabIndex={-1} className="reader-view">
    <header className="reader-view-header">
      <div className="reader-view-title">
        <h3>{view.article.title}</h3>
        <small className="reader-claim-meta">第 {view.article.revision.number} 版 · 同一修订，事实、限定与证据不随深度改变</small>
      </div>
      <div role="group" aria-label="阅读深度" className="reader-view-actions">
        {(['brief', 'core', 'deep'] as ReaderLevel[]).map(item => <button key={item} type="button"
          aria-pressed={level === item} className="button secondary" disabled={busy}
          onClick={() => switchLevel(item)}>{levelLabels[item]}</button>)}
        <button type="button" className="button secondary" disabled={busy} onClick={() => void exportHtml()}><Download size={13} />导出离线 HTML</button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => window.print()}><Printer size={13} />打印</button>
        {onClose && <button type="button" className="text-button" onClick={onClose}><ArrowLeft size={13} />返回作品</button>}
      </div>
    </header>
    <DepthSwitch artifactId={artifactId} revisionId={revisionId} level={level}
      onPlan={(plan: ReaderDepthPlan) => setDepthByConcept(Object.fromEntries(
        plan.plan.stored
          .filter(item => plan.plan.memory.enabled || item.origin === 'user')
          .map(item => [item.conceptId, item.depth]),
      ))} />
    {!view.validation.ok && <p role="status" data-testid="article-degradations">
      有 {view.validation.degradations.length} 处按保守策略处理：{view.validation.degradations.map(item => item.reason).filter(Boolean).join('；')}
    </p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
    {!hasAnyStoredLayers && view.sections.length > 0 && <p role="status" data-testid="layer-empty" className="reader-layers-empty">
      本次修订保存时没有生成分层讲解；速读、精读、深读仍保留相同的事实、限定与证据。
    </p>}

    {view.sections.map(section => {
      const current = sectionLevel(section)
      return <section key={section.id} id={`section-${section.id}`} data-section-id={section.id} className="reader-section">
        <h4>{section.heading}</h4>
        <SectionLayer section={section} level={current} hasAnyStoredLayers={hasAnyStoredLayers} />
        {section.claimIds.map(claimId => {
          const claim = claimById.get(claimId)
          if (!claim) return null
          const anchors = anchorByClaim[claim.id] ?? []
          const [activeClaim, activeEvidence] = resolutionSequence.current.split('\u0000')
          const active = activeClaim === claim.id ? resolutions[resolutionKey(claim.id, activeEvidence)] : undefined
          return <article key={claim.id} id={`claim-${claim.id}`} data-claim-id={claim.id} data-claim-type={claim.type}
            data-verification={claim.verificationStatus ?? 'supported'} className="reader-claim">
            <p className="reader-claim-statement">{claim.statement}</p>
            <p className="reader-claim-limit"><strong>限定</strong> {claim.qualification}</p>
            {claim.verificationStatus === 'needs_review' && <p role="status" data-verification="needs_review"
              className="reader-claim-verification">
              <strong>待核实</strong> {claim.verificationReason ?? '该主张未通过核实，保持待核实状态'}
            </p>}
            {(claim.verificationOriginal ?? []).map((excerpt, index) => <p key={index} className="reader-claim-original"
              data-verification-original="true">
              <strong>原文</strong> {excerpt}
            </p>)}
            <p className="reader-claim-evidence">
              <span className="reader-claim-evidence-label">证据</span>
              {anchors.length === 0 ? '未标注引用' : anchors.map((anchor, index) => {
                const locator = evidenceByAlias[anchor.evidenceAlias]
                const title = locator?.title ?? '未命名资料'
                const label = `查看引用原文 ${anchor.label ?? index + 1}，${title}`
                return <button key={anchor.evidenceId} type="button" className="text-button small-text reader-citation-button"
                  aria-label={label} title={title}
                  onClick={() => void resolveClaim(claim.id, anchor.evidenceId,
                    title, index + 1, anchor.revisionNumber)}>
                  [{anchor.label ?? index + 1}]
                </button>
              })}
            </p>
            <details className="reader-claim-origin">
              <summary>归属与出处</summary>
              <p>归属：{typeLabels[claim.type] ?? claim.type}</p>
              {anchors.length > 0 && <ul>
                {anchors.map(anchor => {
                  const locator = evidenceByAlias[anchor.evidenceAlias]
                  return <li key={anchor.evidenceId}>{locator?.title ?? '未命名资料'}{locator?.locator ? ` · ${locator.locator}` : ''}</li>
                })}
              </ul>}
              {anchors.length > 0 && <p><a href={`#evidence-${anchors[0].evidenceId}`}>回到底部引用</a></p>}
            </details>
            {resolving && anchors.some(anchor => anchor.evidenceId === resolving) && <p role="status">正在读取保存的原文快照…</p>}
            {active && <VersionPassage label={`引用 [${active.label}] · ${active.title}`} passage={{
              content: active.resolution.content, source_title: active.resolution.source_title ?? active.title,
              page: active.resolution.page, status: active.resolution.status, reason: active.resolution.reason,
            }} />}
          </article>
        })}
        {view.article.blocks.filter(block => block.sectionId === section.id && itemShown(block)).map(block => {
          // The sentence already appeared above as a claim; repeating it here
          // adds no information and made the reader look duplicated.
          if (blockAlreadyShown(block)) return null
          return itemFolded(block)
            ? <details key={block.id} data-block-id={block.id} data-block-kind={block.kind} data-folded="true">
              <summary>此处按速读折叠了解释；主张与限定仍在上方，原文块保留。</summary>
              <p>{block.props.body ?? block.fallback}</p>
            </details>
            : <div key={block.id} className="reader-prose" data-block-id={block.id} data-block-kind={block.kind}>
              <p>{block.props.body ?? block.fallback}</p>
            </div>})}
        {(omittedBySection.get(section.id) ?? []).map(component => <VersionPassage key={component.id}
          label={`此处按速读省略了${component.kind}（原文保留）`}
          omission={{ kind: component.kind, fallback: component.props?.text ?? component.props?.body ?? component.fallback }} />)}
        {(componentsBySection.get(section.id) ?? []).map(component => {
          const back = `#claim-${component.claimIds[0] ?? ''}`
          if (component.kind === 'chart') return <ChartFigure key={component.id} component={component} onBack={back} />
          if (component.kind === 'term' || component.kind === 'derivation') return <details key={component.id} data-component-kind={component.kind}>
            <summary>{component.kind === 'term' ? '术语' : '推导'}：{component.props?.title ?? ''} · <a href={back}>回到引用主张</a></summary>
            <p>{component.props?.text ?? component.props?.body ?? component.fallback}</p>
          </details>
          return <div key={component.id} data-component-kind={component.kind} data-degraded={component.status === 'degraded' ? 'true' : undefined}>
            <p>{component.props?.body ?? component.fallback}</p>
          </div>
        })}
      </section>
    })}

    <section id="evidence" aria-label="引用来源" className="reader-evidence">
      <h4>引用来源</h4>
      <ul>
        {view.article.evidence.map(item => {
          const evidenceId = aliasEvidence[item.id] ?? item.id
          const claimId = view.anchors.find(anchor => anchor.evidenceAlias === item.id)?.claimId
          return <li key={item.id} id={`evidence-${evidenceId}`} data-evidence-id={evidenceId}>
            <strong>{item.title}</strong>
            <p className="reader-evidence-locator">{item.locator}</p>
            <details className="reader-evidence-meta">
              <summary>来源版本与返回</summary>
              <p>来源版本 {item.sourceVersionId}</p>
              {claimId && <p><a href={`#claim-${claimId}`}>回到引用主张</a></p>}
            </details>
          </li>
        })}
      </ul>
    </section>

    <details className="reader-tech-details" data-testid="reader-tech-details">
      <summary>技术信息（摘要与静态组件说明）</summary>
      <p>摘要 {view.validation.spec_digest}</p>
      <p><ShieldCheck size={13} aria-hidden="true" /> 纯静态组件：不执行模型生成的 HTML/MDX，不加载外部资源，不为渲染发起任何网络请求。</p>
    </details>
  </section>
}
