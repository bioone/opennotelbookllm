import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import { errorMessage, request } from './api'
import { useVerifiedVideo } from './useVerifiedVideo'
import type { Source } from './types'

type SlideObject = { id: string; kind: string; text: string; value: string | null; citation: string | null }
type SlideNumber = { label: string; value: string; unit: string; source_cell: string }
type SlideEvidence = { source_cell: string; sheet?: string; coordinate?: string; raw?: string; unit?: string | null; missing?: boolean }
type SlideOutlinePage = { position: number; page_id: string | null; layout: string; title: string; bullets: string[]; instruction: string; numbers: SlideNumber[]; evidence: SlideEvidence[] }
type SlideReview = { reason: string; differences: { field: string; old: unknown; new: unknown }[] }
type SlidePage = { id: string; position: number; title?: string; content_hash?: string | null; review_state?: string; review?: SlideReview | null; outline?: SlideOutlinePage | null; objects: SlideObject[] }
type Deck = { id: string; source_id: string; title: string; outline?: { version: number; deck_title: string; pages: SlideOutlinePage[] }; pages: SlidePage[]; video_id?: string | null }
type PageDraft = { id: string; title: string; bullets: string; instruction: string }
type Line = { narration: string; subtitle: string }
type NarratedVideo = {
  id: string; final_sha256: string
  encoder: { playable: boolean; video_sha256?: string | null; state?: string }
  duration_check: { ok: boolean | null; planned_ms: number; decoded_ms?: number; tolerance_ms?: number; checked_by?: string; reason?: string } | null
  scenes: {
    position: number; narration: string; subtitle: string; segment_sha256: string; built_at: string; rebuilt: boolean
    page?: { id: string; content_hash: string | null; review_state: string }
    evidence?: { numbers: SlideNumber[]; evidence: SlideEvidence[] }
  }[]
}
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

export function SlideEditor({ sources, notebookId, onCreateShort, deckId, onChanged }: { sources: Source[]; notebookId: string; onCreateShort?: (deck: Deck) => void; deckId?: string; onChanged?: () => void }) {
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '')
  const [deck, setDeck] = useState<Deck | null>(null)
  const [unit, setUnit] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [video, setVideo] = useState<NarratedVideo | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // G57: the outline is reviewed here, and one page is edited without touching
  // the others. The backend keeps every page's own hash and review state.
  const [draft, setDraft] = useState<PageDraft | null>(null)
  const [confirmDelete, setConfirmDelete] = useState('')
  const [speak, setSpeak] = useState(true)
  const needsReview = deck?.pages.some(page => page.review_state === 'needs_review') ?? false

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
        setUnit(loaded.pages[0]?.objects.find(item => item.kind === 'unit')?.text ?? '')
        let current: NarratedVideo | null = null
        if (loaded.video_id) {
          current = await request<NarratedVideo>('GET', `/api/videos/${loaded.video_id}`)
          if (cancelled) return
          setVideo(current)
        } else {
          setVideo(null)
        }
        setLines(loaded.pages.map(page => {
          const scene = current?.scenes.find(item => item.position === page.position)
          return { narration: scene?.narration ?? '', subtitle: scene?.subtitle ?? '' }
        }))
      } catch (cause) {
        if (!cancelled) setError(errorMessage(cause))
      } finally {
        if (!cancelled) setBusy(false)
      }
    })()
    return () => { cancelled = true }
  }, [deckId])

  async function generate() {
    setBusy(true); setError('')
    try {
      const created = await request<Deck>('POST', `/api/notebooks/${notebookId}/slides`, { source_id: sourceId })
      setDeck(created)
      setUnit(created.pages[0]?.objects.find(item => item.kind === 'unit')?.text ?? '')
      setLines(created.pages.map(() => ({ narration: '', subtitle: '' })))
      setVideo(null)
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function saveUnit() {
    if (!deck) return
    const object = deck.pages[0]?.objects.find(item => item.kind === 'unit')
    if (!object) return
    setBusy(true); setError('')
    try {
      const updated = await request<Deck>('PATCH', `/api/slides/${deck.id}/objects/${object.id}`, { text: unit })
      setDeck(updated)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  /** Re-read the deck so a changed source table shows its review state. */
  async function reloadDeck() {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const current = await request<Deck>('GET', `/api/slides/${deck.id}`)
      setDeck(current)
      setUnit(current.pages[0]?.objects.find(item => item.kind === 'unit')?.text ?? '')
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

  async function adoptValue(page: SlidePage) {
    if (!deck) return
    setBusy(true); setError('')
    try { setDeck(await request<Deck>('PATCH', `/api/slides/${deck.id}/pages/${page.id}`, { adopt_source_value: true })) }
    catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function removePage(page: SlidePage) {
    if (!deck) return
    if (confirmDelete !== page.id) { setConfirmDelete(page.id); return }
    setBusy(true); setError('')
    try { setDeck(await request<Deck>('DELETE', `/api/slides/${deck.id}/pages/${page.id}`)); setConfirmDelete(''); setDraft(null) }
    catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  function editLine(index: number, field: keyof Line, value: string) {
    setLines(current => current.map((line, position) => position === index ? { ...line, [field]: value } : line))
  }

  async function renderVideo() {
    if (!deck) return
    setBusy(true); setError('')
    try { setVideo(await request<NarratedVideo>('POST', `/api/slides/${deck.id}/video`, { scenes: lines, speak })) }
    catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function rebuildScene(position: number) {
    if (!video) return
    setBusy(true); setError('')
    try { setVideo(await request<NarratedVideo>('PATCH', `/api/videos/${video.id}/scenes/${position}`, lines[position - 1])) }
    catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function download() {
    if (!deck) return
    setBusy(true); setError('')
    try {
      const file = await request<{ filename: string; base64: string }>('GET', `/api/slides/${deck.id}/pptx`)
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
    {!deckId && <label>来源表格<select aria-label="来源表格" value={sourceId} onChange={event => setSourceId(event.target.value)}>{sources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}</select></label>}
    <div className="artifact-actions">
      {!deckId && <button className="button primary" type="button" disabled={busy || !sourceId} onClick={() => void generate()}>生成幻灯片</button>}
      {deck && <button className="button secondary" type="button" disabled={busy} onClick={() => void download()}>导出 PPTX</button>}
      {deck && <button className="button secondary" type="button" disabled={busy} onClick={() => void reloadDeck()}>刷新核对</button>}
      {deck && <button className="button secondary" type="button" disabled={busy || needsReview} onClick={() => void renderVideo()}>生成叙述视频</button>}
      {deck && <label className="check-label"><input type="checkbox" aria-label="朗读旁白" checked={speak} disabled={busy} onChange={event => setSpeak(event.target.checked)} />朗读旁白（使用默认语音模型）</label>}
      {deck && onCreateShort && <button className="button secondary" type="button" disabled={busy} onClick={() => onCreateShort(deck)}>从幻灯片制作短视频</button>}
    </div>
    {deck && needsReview && <p className="form-hint" data-testid="video-needs-review">有页面需要先核对最新数值，才能生成或重建讲解视频。</p>}
    {error && <p className="task-center-error" role="alert">{error}</p>}
    {deck && deck.pages.map(page => <section key={page.id}>
      <h3>第 {page.position} 页</h3>
      <div className="slide-page-meta"><small>内容哈希 {(page.content_hash ?? '未记录').slice(0, 12)}</small>{page.review_state === 'needs_review' && <strong className="slide-review-flag">需重新核对</strong>}</div>
      {page.review && <div className="slide-review" role="status"><p>来源表已更新，这一页记录的数字与当前单元格不同：</p><ul>{page.review.differences.map((diff, index) => <li key={index}>{diff.field}：{String(diff.old ?? '无')} → {String(diff.new ?? '无')}</li>)}</ul><button className="button secondary" type="button" disabled={busy} onClick={() => void adoptValue(page)}>按最新数值重写这一页</button></div>}
      {page.outline && page.outline.bullets.length > 0 && <div className="slide-outline"><small>大纲要点</small><ul>{page.outline.bullets.map((bullet, index) => <li key={index}>{bullet}</li>)}</ul></div>}
      {page.objects.map(object => <p key={object.id}><small>{kindLabel[object.kind] ?? object.kind}</small> {object.kind === 'unit' && page.position === 1
        ? <><input aria-label="单位文字" value={unit} onChange={event => setUnit(event.target.value)} /><button className="button secondary" type="button" disabled={busy} onClick={() => void saveUnit()}>保存单位</button></>
        : <strong>{object.text}</strong>}{object.citation && object.kind !== 'citation' ? <small>引文 {object.citation}</small> : null}</p>)}
      <div className="slide-page-actions"><button className="button secondary" type="button" disabled={busy} onClick={() => beginEdit(page)}>编辑此页</button><button className="text-button danger" type="button" disabled={busy} onClick={() => void removePage(page)}>{confirmDelete === page.id ? '确认删除此页' : '删除此页'}</button></div>
      {draft?.id === page.id && <div className="slide-page-editor"><label>标题<input aria-label={`第 ${page.position} 页标题`} maxLength={120} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label><label>要点（每行一条）<textarea aria-label={`第 ${page.position} 页要点`} rows={3} value={draft.bullets} onChange={event => setDraft({ ...draft, bullets: event.target.value })} /></label><label>给这一页的指令（选填）<input aria-label={`第 ${page.position} 页指令`} maxLength={500} value={draft.instruction} onChange={event => setDraft({ ...draft, instruction: event.target.value })} /></label><div className="artifact-actions"><button className="button primary" type="button" disabled={busy} onClick={() => void savePage()}>保存这一页</button><button className="button secondary" type="button" disabled={busy} onClick={() => setDraft(null)}>取消</button></div></div>}
      {lines[page.position - 1] && <>
        <label>第 {page.position} 场旁白<input aria-label={`第 ${page.position} 场旁白`} value={lines[page.position - 1].narration} onChange={event => editLine(page.position - 1, 'narration', event.target.value)} /></label>
        <label>第 {page.position} 场字幕<input aria-label={`第 ${page.position} 场字幕`} value={lines[page.position - 1].subtitle} onChange={event => editLine(page.position - 1, 'subtitle', event.target.value)} /></label>
        {video && <p>片段 {(video.scenes.find(scene => scene.position === page.position)?.segment_sha256 ?? '').slice(0, 12)} {video.scenes.find(scene => scene.position === page.position)?.rebuilt ? '已重建' : '未改动'} <button className="button secondary" type="button" disabled={busy} onClick={() => void rebuildScene(page.position)}>只重建这一场</button></p>}
      </>}
      {video && (() => {
        const scene = video.scenes.find(item => item.position === page.position)
        if (!scene?.evidence || (!scene.evidence.numbers.length && !scene.evidence.evidence.length)) return null
        return <details className="explainer-evidence" data-testid={`scene-evidence-${page.position}`}><summary>这一场的依据</summary>
          {scene.page && <p className="form-hint">依据页 {scene.page.review_state === 'ready' ? '已核对' : scene.page.review_state}{scene.page.content_hash ? ` · 页哈希 ${scene.page.content_hash.slice(0, 12)}` : ''}</p>}
          {scene.evidence.numbers.length > 0 && <ul>{scene.evidence.numbers.map((number, index) => <li key={index}>{number.value} {number.unit}（{number.source_cell}）</li>)}</ul>}
          {scene.evidence.evidence.map((item, index) => <p key={index}><small>{item.source_cell}</small> {item.raw ?? '（空单元格）'}{item.missing ? '（缺失）' : ''}</p>)}
        </details>
      })()}
    </section>)}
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
