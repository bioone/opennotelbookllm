import type { HistoricalScene, Line, PageBinding, Scene, SceneDecision } from './sceneBindings'

function SceneEvidence({ scene }: { scene: Scene }) {
  const { evidence, page } = scene
  const numbers = evidence?.numbers ?? []
  const entries = evidence?.evidence ?? []
  if (!numbers.length && !entries.length) return null
  return <details className="explainer-evidence" data-testid={`scene-evidence-${scene.position}`}>
    <summary>这一场的依据</summary>
    {page && <p className="form-hint">
      生成时的依据页 {page.review_state === 'ready' ? '已核对' : '需核对'}
      {page.content_hash && ` · 页哈希 ${page.content_hash.slice(0, 12)}`}
    </p>}
    {numbers.length > 0 && <ul>{numbers.map((number, index) =>
      <li key={index}>{number.value} {number.unit}（{number.source_cell}）</li>)}</ul>}
    {entries.map((item, index) =>
      <p key={index}><small>{item.source_cell}</small> {item.raw ?? '（空单元格）'}{item.missing ? '（缺失）' : ''}</p>)}
  </details>
}

function reviewHint({ page, scene, dirty }: PageBinding, editingPage: boolean) {
  if (!scene) return null
  if (editingPage) return '正在编辑本页，请先保存或取消页面修改。'
  if (dirty) return '旁白或字幕尚未保存，请重建这一场后再审核。'
  if (scene.source_state === 'changed' || scene.source_state === 'missing' ||
      page.review_state === 'needs_review' || (scene.page?.content_hash && scene.page.content_hash !== page.content_hash)) {
    return '当前页面或来源与成片依据不同，请重新核对旁白和字幕。'
  }
  if (scene.source_state === 'legacy_unknown' || scene.content_review === 'legacy_review_required') {
    return '旧场景缺少完整的核对记录，请重新核对旁白和字幕。'
  }
  if (scene.content_review === 'approved') return '本版旁白和字幕已人工审核。'
  if (scene.content_review === 'rejected') return '本版旁白和字幕需修改。'
  return scene.content_review === 'needs_review' ? '旁白和字幕需要重新核对。' : '旁白和字幕尚未审核。'
}

export function SceneNarration({ binding, busy, editingPage, onChange, onUndo, onRebuild, onReview }: {
  binding: PageBinding
  busy: boolean
  editingPage: boolean
  onReview: (decision: SceneDecision) => void
  onChange: (line: Line) => void
  onUndo: () => void
  onRebuild: () => void
}) {
  const { page, scene, line, dirty } = binding
  const label = `第 ${page.position} 场`
  const canReview = !dirty && !editingPage && scene?.revision_id && scene.source_state === 'current' &&
    scene.page?.content_hash === page.content_hash && page.review_state === 'ready' &&
    (scene.audio_state === 'valid' || scene.audio_state === 'absent') &&
    (scene.content_review === 'unreviewed' || scene.content_review === 'approved' || scene.content_review === 'rejected')
  return <>
    <label>{label}旁白<input aria-label={`${label}旁白`} value={line.narration} disabled={busy}
      onChange={event => onChange({ ...line, narration: event.target.value })} /></label>
    <label>{label}字幕<input aria-label={`${label}字幕`} value={line.subtitle} disabled={busy}
      onChange={event => onChange({ ...line, subtitle: event.target.value })} /></label>
    {dirty && <button className="text-button" type="button" disabled={busy} onClick={onUndo}>撤销旁白和字幕修改</button>}
    {scene && <>
      <p>成片第 {scene.position} 场 · 片段 {scene.segment_sha256.slice(0, 12)} {scene.rebuilt ? '已重建' : '未改动'}{' '}
        <button className="button secondary" type="button" disabled={busy || page.review_state === 'needs_review'}
          onClick={onRebuild}>只重建这一场</button>
      </p>
      <p className="form-hint" role="status" data-testid={`scene-review-${scene.position}`}>{reviewHint(binding, editingPage)}
        {scene.audio_state === 'stale' && '原音频已过期。'}
        {scene.audio_state === 'absent' && '尚无旁白音频。'}
        {scene.audio_state === 'invalid' && '旁白音频无法校验。'}
      </p>
      <SceneEvidence scene={scene} />
      {canReview && <div className="artifact-actions">
        <button type="button" className="button secondary" disabled={busy || scene.content_review === 'approved'}
          aria-label={`${label}审核通过`} onClick={() => onReview('approved')}>审核通过</button>
        <button type="button" className="text-button" disabled={busy || scene.content_review === 'rejected'}
          aria-label={`${label}标记需修改`} onClick={() => onReview('rejected')}>标记需修改</button>
      </div>}
    </>}
  </>
}

const historyLabel = {
  deleted: '原页面已删除',
  unknown: '旧场景缺少页面标识',
  ambiguous: '同一页对应多个场景，无法确认绑定',
}

/** Keep old footage inspectable even when its page has disappeared. */
export function SceneHistory({ history }: { history: HistoricalScene[] }) {
  if (!history.length) return null
  return <aside aria-label="历史场景" data-testid="scene-history">
    <h3>历史场景</h3>
    <p className="form-hint">这些场景仍保留在原视频中，仅供查看。</p>
    {history.map(({ scene, reason }) => <div key={scene.position}>
      <h4>成片第 {scene.position} 场 · {historyLabel[reason]}</h4>
      <p><small>旁白</small> {scene.narration}</p>
      <p><small>字幕</small> {scene.subtitle}</p>
      <SceneEvidence scene={scene} />
    </div>)}
  </aside>
}
