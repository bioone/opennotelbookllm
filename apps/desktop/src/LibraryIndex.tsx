import { useEffect, useState } from 'react'
import { errorMessage, request } from './api'
import { EgressBlockedNotice } from './egress-policy'
import type { IndexPanel, IndexRebuildJob, LexicalIndexStatus, Provider } from './types'

type IndexJob = IndexRebuildJob
const indexPath = '/api/search/index'
const active = (job?: IndexJob | null) => job?.status === 'queued' || job?.status === 'running'
const phase = (value?: boolean) => value === undefined ? '读取中' : value ? '是' : '否'
const searchable = (lexical?: LexicalIndexStatus) => !lexical ? '读取中'
  : !lexical.lexical_searchable ? '否' : lexical.index_ready ? '是' : '是（回退原文扫描）'

export function LibraryIndex({ provider }: { provider?: Provider }) {
  const [job, setJob] = useState<IndexJob | null>()
  const [lexical, setLexical] = useState<LexicalIndexStatus>()
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const loading = job === undefined
  const pendingId = active(job) ? job?.id : undefined
  const canStart = !!provider?.embedding_model.trim() && provider.kind !== 'anthropic'
  const selected = provider && JSON.stringify([provider.id, provider.kind, provider.base_url, provider.embedding_model])
  const confirming = canStart && !!selected && selected === confirmation && !pendingId

  // The panel route carries both halves: the newest vector rebuild job and the
  // durable lexical maintenance state. Lexical work can run without a job, so
  // this poll is independent of the rebuild button.
  useEffect(() => {
    if (busy) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      try {
        const panel = await request<IndexPanel>('GET', indexPath)
        if (!live) return
        setJob(panel.job)
        setLexical(panel.lexical)
        setError('')
        timer = setTimeout(read, active(panel.job) || panel.lexical.maintenance ? 500 : 2000)
      } catch (err) {
        if (!live) return
        setError(errorMessage(err))
        timer = setTimeout(read, 1200)
      }
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [busy])

  async function act(path: string) {
    setBusy(true)
    setConfirmation('')
    setError('')
    try { setJob(await request<IndexJob>('POST', path, {})) }
    catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function cancelLexical() {
    setBusy(true)
    setError('')
    try {
      const cancelled = await request<{ cancelled: boolean; lexical: LexicalIndexStatus }>('POST', indexPath, { lexical: 'cancel' })
      setLexical(cancelled.lexical)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  return <section className="library-index" aria-label="向量索引管理">
    <div className="library-index-actions">
      <strong>向量索引</strong>
      {!confirming && !pendingId && <button type="button" className="button secondary" disabled={!canStart || busy || loading}
        onClick={() => setConfirmation(selected ?? '')}>重建向量索引</button>}
      {pendingId && <button type="button" className="text-button" disabled={busy}
        onClick={() => void act(`/api/jobs/${pendingId}/cancel`)}>取消重建</button>}
      {job?.retryable && !confirming && <button type="button" className="text-button" disabled={busy}
        onClick={() => void act(`/api/jobs/${job.id}/retry`)}>重试未完成项</button>}
    </div>
    <div className="library-index-phases" role="group" aria-label="词法索引状态">
      <strong>词法索引</strong>
      <dl>
        <div><dt>原文可读</dt><dd>{phase(lexical?.readable)}</dd></div>
        <div><dt>可检索（词法）</dt><dd>{searchable(lexical)}</dd></div>
        <div><dt>索引就绪</dt><dd>{phase(lexical?.index_ready)}</dd></div>
        <div><dt>失败原因</dt><dd>{lexical === undefined ? '读取中' : lexical.reason ?? '无'}</dd></div>
        <div><dt>是否在维护</dt><dd>{phase(lexical?.maintenance)}</dd></div>
      </dl>
      {lexical && lexical.pending > 0 && <p className="form-hint">
        待处理 {lexical.pending} 条；{lexical.building ? '正在后台更新词法索引' : '下次检索将继续更新'}。
        {lexical.index_ready ? '后台批次可断点续建。' : '就绪前检索使用原文扫描，结果仍为完整范围。'}
      </p>}
      {lexical?.maintenance && <button type="button" className="text-button" disabled={busy}
        onClick={() => void cancelLexical()}>取消词法索引维护</button>}
    </div>
    {!canStart && <p className="form-hint">请先在模型与设置中为默认连接配置向量模型。</p>}
    {confirming && <div>
      <p>将向默认向量模型发送全库资料、洞见和笔记的正文（包括未关联资料），不受下方搜索筛选限制。此操作可能产生费用。</p>
      <p className="form-hint">{provider?.name} · {provider?.embedding_model}</p>
      <div className="library-index-actions">
        <button type="button" className="button primary" disabled={busy} onClick={() => void act(indexPath)}>确认全量重建</button>
        <button type="button" className="text-button" onClick={() => setConfirmation('')}>返回</button>
      </div>
    </div>}
    {error && <p className="error-box" role="alert">{error}</p>}
    <EgressBlockedNotice error={error} />
    {job && <div>
      {pendingId && <>
        <p role="status">{job.status === 'queued' ? '索引重建排队中' : '正在重建向量索引'} · 已处理 {job.progress.done} / {job.progress.total}</p>
        <progress aria-label="向量索引重建进度" value={job.progress.done} max={Math.max(1, job.progress.total)} />
      </>}
      {job.status === 'completed' && <p role="status">向量索引重建完成。</p>}
      {job.status === 'cancelled' && <p role="status">重建已取消；已完成的记录仍可检索。</p>}
      {job.status === 'failed' && <p className="error-box" role="status">重建未完成：{job.error}。重试仅处理未完成项，可能再次调用模型。</p>}
      {job.status === 'failed' && <EgressBlockedNotice error={job.error} />}
      {job.result && !pendingId && <p className="form-hint">已索引：资料 {job.result.sources} · 洞见 {job.result.insights} · 笔记 {job.result.notes}；跳过 {job.result.skipped} · 失败 {job.result.failed}。</p>}
    </div>}
  </section>
}
