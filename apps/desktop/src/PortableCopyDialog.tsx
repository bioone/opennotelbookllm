import { useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'

type PortableMode = 'share' | 'migration'

type ManifestItem = { kind: string; id: string; title: string; sha256: string }
type PortableManifest = {
  mode: PortableMode
  counts: Record<string, number>
  items: ManifestItem[]
  personal: {
    included: boolean
    counts: Record<string, number>
    withheld_counts: Record<string, number>
    withheld_kinds: string[]
    items: ManifestItem[]
  }
  omitted: { kind: string; reason: string; counts?: Record<string, number> }[]
  blobs_missing: { source_id: string; reason: string }[]
  bundle_version: number
  bundle_sha256: string
}

const itemLabels: Record<string, string> = {
  source: '资料', note: '笔记', message: '消息', artifact_revision: '作品修订',
  report: '研究报告', report_candidate: '研究候选',
}
const personalLabels: Record<string, string> = {
  quiz_attempt: '测验作答', wrong_answer_note: '错因笔记', quiz_help: '提示记录',
  card_rating: '卡片自评', learning_record: '学习记录', practice_scope: '再练一次范围',
}
const personalCountLabels: Record<string, string> = {
  quiz_attempts: '作答', wrong_notes: '错因笔记', quiz_help: '提示',
  practice_scopes: '再练范围', card_ratings: '卡片自评', learning_records: '学习记录',
}
const omittedLabels: Record<string, string> = {
  original_bytes: '原件字节', providers: '模型连接与密钥', settings: '本机设置',
  index: '向量索引', jobs: '任务历史', other_notebooks: '其他笔记本成员关系', receipts: '复制收据',
  learning_progress: '学习目标与复习记录', personal_progress: '个人作答与学习进度',
}
const omittedCountLabels: Record<string, string> = {
  objectives: '目标', objective_revisions: '目标修订', evidence: '证据',
  review_decisions: '复习决策', review_actions: '复习操作',
  quiz_attempts: '作答', wrong_notes: '错因笔记', quiz_help: '提示',
  practice_scopes: '再练范围', card_ratings: '卡片自评', learning_records: '学习记录',
}

const personalKinds = new Set(Object.keys(personalLabels))

function countLine(counts: Record<string, number> | undefined, labels: Record<string, string>) {
  return Object.entries(counts ?? {})
    .filter(([, value]) => value > 0)
    .map(([kind, value]) => `${labels[kind] ?? kind} ${value}`)
    .join(' · ')
}

/**
 * G03/T23: preview exactly what a copy carries, item by item and split into
 * authored content, personal progress and explicit omissions. A share copy
 * (the default) withholds personal study state; a migration copy carries it
 * only when the user chooses so. The manifest shown here is built from the
 * bundle that would travel, and before importing we build it again: if the
 * notebook changed after the preview (an edited 错因 note, say) the dialog
 * shows the updated manifest and asks for a second confirmation instead of
 * importing a silently stale copy.
 */
export function PortableCopyDialog({ notebookId, onCopied }: {
  notebookId: string
  onCopied: (notebook: { id: string; name: string }) => void
}) {
  const [mode, setMode] = useState<PortableMode>('share')
  const [manifest, setManifest] = useState<PortableManifest | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const [stale, setStale] = useState(false)
  const previewedSha = useRef('')

  useEffect(() => {
    let live = true
    setManifest(null); setError(''); setStale(false)
    request<{ manifest: PortableManifest }>('POST', `/api/notebooks/${notebookId}/portable-copy`, { mode, preview: true })
      .then(value => {
        if (!live) return
        setManifest(value.manifest)
        previewedSha.current = value.manifest.bundle_sha256
      })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [notebookId, mode])

  async function copy() {
    if (busy || !manifest) return
    setBusy(true); setError(''); setCopied('')
    try {
      // The preview may be older than the notebook (a note edited in another
      // window). Rebuild the copy now; when its digest moved, show the fresh
      // manifest and require one more confirmation.
      const payload = await request<{ manifest: PortableManifest; bundle: unknown }>('POST', `/api/notebooks/${notebookId}/portable-copy`, { mode })
      if (payload.manifest.bundle_sha256 !== previewedSha.current) {
        setManifest(payload.manifest)
        previewedSha.current = payload.manifest.bundle_sha256
        setStale(true)
        return
      }
      const result = await request<{ notebook: { id: string; name: string } }>('POST', '/api/portable-copy/import', { manifest: payload.manifest, bundle: payload.bundle })
      setCopied(result.notebook.name)
      onCopied(result.notebook)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  const contentItems = (manifest?.items ?? []).filter(item => !personalKinds.has(item.kind))
  return <section className="portable-copy" aria-label="可复制清单">
    <p className="form-hint">预览将随副本携带的每一项；复制出的是一本新笔记本，改动互不影响。导入时清单摘要会与包再核对一次。</p>
    <fieldset className="portable-mode" data-testid="portable-mode">
      <legend>复制模式</legend>
      <label>
        <input type="radio" name="portable-mode" value="share" data-testid="mode-share"
          checked={mode === 'share'} onChange={() => setMode('share')} />
        分享（默认）：不携带个人作答与学习进度
      </label>
      <label>
        <input type="radio" name="portable-mode" value="migration" data-testid="mode-migration"
          checked={mode === 'migration'} onChange={() => setMode('migration')} />
        迁移：连同个人作答、错因、帮助与自评一起携带
      </label>
    </fieldset>
    {stale && <div className="error-box" data-testid="portable-stale" role="alert">
      <p>预览之后内容有更新。下面是刚生成的清单，请再次点击“复制到本工作区”确认。</p>
    </div>}
    {!manifest && !error && <p role="status">正在清点将携带的内容…</p>}
    {manifest && <div data-testid="portable-categories">
      <section aria-label="携带的内容">
        <h4>携带的内容</h4>
        <p data-testid="portable-counts">资料 {manifest.counts.sources} · 笔记 {manifest.counts.notes} · 作品修订 {manifest.counts.artifact_revisions} · 证据 {manifest.counts.evidence} · 消息 {manifest.counts.messages}</p>
        <ul className="portable-items" aria-label="清单条目">
          {contentItems.map(item => <li key={`${item.kind}:${item.id}`}>
            <strong>{itemLabels[item.kind] ?? item.kind}</strong> {item.title}
            <code title={item.sha256}>{item.sha256.slice(0, 12)}</code>
          </li>)}
        </ul>
      </section>
      <section aria-label="个人进度" data-testid="portable-personal">
        <h4>个人进度</h4>
        {manifest.personal.included
          ? <>
            <p data-testid="portable-personal-counts">将携带：{countLine(manifest.personal.counts, personalCountLabels) || '没有检测到个人进度'}</p>
            <ul className="portable-items" aria-label="个人进度条目">
              {manifest.personal.items.map(item => <li key={`personal:${item.kind}:${item.id}`} data-testid={`personal-item-${item.kind}`}>
                <strong>{personalLabels[item.kind] ?? item.kind}</strong> {item.title}
                <code title={item.sha256}>{item.sha256.slice(0, 12)}</code>
              </li>)}
            </ul>
          </>
          : <p data-testid="portable-personal-withheld">
            分享模式不携带：{countLine(manifest.personal.withheld_counts, personalCountLabels) || '没有检测到个人进度'}。切换到迁移模式可连同这些内容一起迁移。
          </p>}
      </section>
      <section aria-label="明确省略">
        <details><summary>不会携带的内容</summary>
          <ul>{manifest.omitted.map(entry => {
            const counts = Object.entries(entry.counts ?? {}).filter(([, value]) => value > 0)
            return <li key={entry.kind}>
              <strong>{omittedLabels[entry.kind] ?? entry.kind}</strong>：{entry.reason}
              {counts.length > 0 && <span data-testid="omitted-counts">（{counts.map(([kind, value]) => `${omittedCountLabels[kind] ?? kind} ${value}`).join(' · ')}）</span>}
            </li>
          })}</ul>
        </details>
      </section>
    </div>}
    {manifest && manifest.blobs_missing.length > 0 && <div className="error-box"><p role="alert">有 {manifest.blobs_missing.length} 份受管原件已不在本工作区：{manifest.blobs_missing.map(item => item.source_id.slice(0, 8)).join('、')}。副本只能携带它们的文本快照。</p></div>}
    <div className="artifact-actions">
      <button type="button" className="button primary" disabled={busy || !manifest} onClick={() => void copy()}>{busy ? '正在复制…' : '复制到本工作区'}</button>
    </div>
    {copied && <p role="status">已复制为「{copied}」。</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
  </section>
}
