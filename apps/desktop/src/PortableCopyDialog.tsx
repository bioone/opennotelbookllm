import { useEffect, useState } from 'react'
import { errorMessage, request } from './api'

type PortableManifest = {
  counts: Record<string, number>
  items: { kind: string; id: string; title: string; sha256: string }[]
  omitted: { kind: string; reason: string }[]
  blobs_missing: { source_id: string; reason: string }[]
  bundle_version: number
  bundle_sha256: string
}

const itemLabels: Record<string, string> = {
  source: '资料', note: '笔记', message: '消息', artifact_revision: '作品修订',
}
const omittedLabels: Record<string, string> = {
  original_bytes: '原件字节', providers: '模型连接与密钥', settings: '本机设置',
  index: '向量索引', jobs: '任务历史', other_notebooks: '其他笔记本成员关系', receipts: '复制收据',
}

/**
 * G03: preview exactly what a copy carries and what it deliberately leaves
 * behind, then copy the notebook into this workspace as a new one. The
 * manifest is built from the package that is about to travel, and the import
 * checks its digest again — the preview cannot describe a different copy.
 */
export function PortableCopyDialog({ notebookId, onCopied }: {
  notebookId: string
  onCopied: (notebook: { id: string; name: string }) => void
}) {
  const [manifest, setManifest] = useState<PortableManifest | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  useEffect(() => {
    let live = true
    request<PortableManifest>('GET', `/api/notebooks/${notebookId}/portable-manifest`)
      .then(value => { if (live) setManifest(value) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [notebookId])

  async function copy() {
    if (busy || !manifest) return
    setBusy(true); setError('')
    try {
      const payload = await request<{ manifest: PortableManifest; bundle: unknown }>('POST', `/api/notebooks/${notebookId}/portable-copy`)
      const result = await request<{ notebook: { id: string; name: string } }>('POST', '/api/portable-copy/import', { manifest: payload.manifest, bundle: payload.bundle })
      setCopied(result.notebook.name)
      onCopied(result.notebook)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  return <section className="portable-copy" aria-label="可复制清单">
    <p className="form-hint">预览将随副本携带的每一项；复制出的是一本新笔记本，改动互不影响。导入时清单摘要会与包再核对一次。</p>
    {!manifest && !error && <p role="status">正在清点将携带的内容…</p>}
    {manifest && <>
      <p data-testid="portable-counts">资料 {manifest.counts.sources} · 笔记 {manifest.counts.notes} · 作品修订 {manifest.counts.artifact_revisions} · 证据 {manifest.counts.evidence} · 消息 {manifest.counts.messages}</p>
      <ul className="portable-items" aria-label="清单条目">
        {manifest.items.map(item => <li key={`${item.kind}:${item.id}`}>
          <strong>{itemLabels[item.kind] ?? item.kind}</strong> {item.title}
          <code title={item.sha256}>{item.sha256.slice(0, 12)}</code>
        </li>)}
      </ul>
      <details><summary>不会携带的内容</summary>
        <ul>{manifest.omitted.map(entry => <li key={entry.kind}><strong>{omittedLabels[entry.kind] ?? entry.kind}</strong>：{entry.reason}</li>)}</ul>
      </details>
      {manifest.blobs_missing.length > 0 && <div className="error-box"><p role="alert">有 {manifest.blobs_missing.length} 份受管原件已不在本工作区：{manifest.blobs_missing.map(item => item.source_id.slice(0, 8)).join('、')}。副本只能携带它们的文本快照。</p></div>}
    </>}
    <div className="artifact-actions">
      <button type="button" className="button primary" disabled={busy || !manifest} onClick={() => void copy()}>{busy ? '正在复制…' : '复制到本工作区'}</button>
    </div>
    {copied && <p role="status">已复制为「{copied}」。</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
  </section>
}
