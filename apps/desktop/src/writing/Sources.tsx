// R4-T17 writing sources page.
//
// This is the "sources" surface of the authorship workstream: it shows the
// trusted samples the user has confirmed, the counterexamples the gate refused
// (pasted model text, quotations, held-out families), the work families and
// their 14/3/3-style split, and the candidate rules that have enough
// independent support to ask for confirmation.
//
// The corpus is pointer-only: the page renders statistics and pointers, never
// sample text. Revocation is a two-step local action and leaves only a random
// tombstone, so a restored backup cannot bring the sample back.
//
// Routes used (the desktop IPC allowlist must allow them before this page is
// mounted): GET /api/notebooks/{id}/writing-samples and
// DELETE /api/notebooks/{id}/writing-samples/{sample_id}.
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react'
import { errorMessage, request } from '../api'

type Sample = {
  id: string
  work_id: string
  family: string
  split: string
  revision_id: string
  block_id: string
  span: { start: number; end: number }
  origin: string
  content_hash: string
  stats: { chars: number; words: number; sentences: number }
  admitted_ms: number
  state: string
}
type Counterexample = {
  id: string
  work_id: string
  revision_id?: string | null
  block_id?: string | null
  reason: string
  content_hash: string
  at_ms: number
}
type Candidate = {
  slot: string
  state: string
  support_works: number
  support_families: string[]
  counterexample_works: number
  counterexample_families: string[]
}
type Family = { id: string; split: string; works: string[]; samples: number }
type Corpus = {
  notebook_id: string
  scope: { epoch: number; write_ok: boolean; remote_ok: boolean }
  restore?: { marker: string; at_ms: number; acknowledged_at?: string | null } | null
  families: Family[]
  samples: Sample[]
  counterexamples: Counterexample[]
  candidates: Candidate[]
  revoked: number
  counts: { samples: number; trusted: number; counterexamples: number; candidates: number; signals: number }
  policy: { sample_origins: string[]; overlap_window_chars: number; min_support_works: number; sample_policy: string }
  provenance: { text_stored: boolean; prompt_stored: boolean; remote: boolean }
}

const originLabels: Record<string, string> = {
  user_original: '本人原文',
  ai_draft: '模型原稿',
  user_edit: '人工修改',
  fact_correction: '事实更正',
  temporary: '一次性要求',
  unknown: '来源不明',
}
const reasonLabels: Record<string, string> = {
  not_declared: '未明确声明为本人所写',
  not_user_original: '该段不是本人原文',
  quoted_or_template: '引用或模板段落',
  ai_overlap: '与模型文本重合，已阻止',
  test_family: '属于留出作品族，不参与学习',
}
const splitLabels: Record<string, string> = {
  model: '建模',
  calibration: '校准',
  held_out: '留出（仅评价）',
}
const candidateLabels: Record<string, string> = {
  needs_confirmation: '待你确认',
  blocked: '有反例，已阻止',
  collecting: '证据收集中',
}

export function WritingSources({ notebookId }: { notebookId: string }) {
  const url = `/api/notebooks/${notebookId}/writing-samples`
  const alive = useRef(false)
  const [corpus, setCorpus] = useState<Corpus | null>(null)
  const [armed, setArmed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  async function load() {
    setBusy(true); setError('')
    try {
      const loaded = await request<Corpus>('GET', url)
      if (alive.current) setCorpus(loaded)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function revoke(sample: Sample) {
    if (armed !== sample.id) {
      setArmed(sample.id)
      setNotice('再次点击“确认撤回”执行。撤回只移出样本，不删除原文；账本只留随机编号。')
      return
    }
    setBusy(true); setError(''); setNotice(''); setArmed(null)
    try {
      await request<{ ok: boolean }>('DELETE', `${url}/${sample.id}`)
      await load()
      if (alive.current) setNotice('已撤回该样本；原文仍在作品里，之后的规则不会再用它。')
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  if (!corpus) {
    return <section aria-label="写作来源" className="modal-body">
      {error ? <div role="alert" className="error-box">{error}</div> : <p role="status">正在读取作者样本…</p>}
    </section>
  }

  const restoreSealed = Boolean(corpus.restore && !corpus.restore.acknowledged_at)

  return <section aria-label="写作来源" className="modal-body writing-sources" style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}

    <section aria-label="样本作用域" data-scope-epoch={corpus.scope.epoch}
      style={{ display: 'grid', gap: 4, border: '1px solid #e3eadd', borderRadius: 7, padding: '10px 12px' }}>
      <p style={{ margin: 0 }}>
        可信样本 {corpus.counts.trusted} / {corpus.counts.samples} · 反例 {corpus.counts.counterexamples}
        · 候选 {corpus.counts.candidates} · 撤销记录 {corpus.revoked}
      </p>
      <p className="form-hint" style={{ margin: 0 }}>
        样本只保存作品、版本、段落指针、内容摘要和统计（本次 {corpus.samples.reduce((sum, sample) => sum + sample.stats.chars, 0)} 字）；
        不保存原文、不保存提示词、不发送到远端（策略 {corpus.policy.sample_policy}）。
        只有经过核对的「本人原文」才会进入语料，至少 {corpus.policy.min_support_works} 篇独立作品才提出待确认规则。
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void load()}>
          <RefreshCw size={14} />刷新
        </button>
      </div>
      {!corpus.scope.write_ok && <p role="status" style={{ margin: 0 }}><ShieldAlert size={14} />个性化写入已暂停；已有样本保留，但不会再记录新的编辑信号。</p>}
    </section>

    {restoreSealed && corpus.restore && (
      <section aria-label="恢复封存提示" data-restore-sealed="true"
        style={{ display: 'grid', gap: 6, border: '1px solid #e6d2a8', borderRadius: 7, padding: '10px 12px' }}>
        <p role="status" style={{ margin: 0 }}>
          <ShieldAlert size={14} /> 工作区从 {new Date(corpus.restore.at_ms).toLocaleString()} 的备份恢复；
          此前的样本在确认恢复代次前保持封存，不会用于规则。
        </p>
      </section>
    )}

    <section aria-label="作品族" style={{ display: 'grid', gap: 4 }}>
      <h4 style={{ margin: 0 }}>作品族（建模 / 校准 / 留出）</h4>
      <p className="form-hint" style={{ margin: 0 }}>留出族只用于最后的评价：既不进语料，也不作为规则的支持证据。</p>
      {corpus.families.length > 0 && <ul style={{ margin: 0, paddingLeft: 18 }}>
        {corpus.families.map(family => <li key={family.id}>
          <small>{family.id} · {splitLabels[family.split] ?? family.split} · 样本 {family.samples} · 作品 {family.works.length}</small>
        </li>)}
      </ul>}
    </section>

    <section aria-label="可信样本" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>已确认样本（{corpus.samples.length}）</h4>
      <ul style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
        {corpus.samples.map(sample => <li key={sample.id} data-sample-id={sample.id} data-state={sample.state}
          style={{ display: 'grid', gap: 4, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
          <strong>{originLabels[sample.origin] ?? sample.origin} · {sample.stats.chars} 字</strong>
          <small style={{ overflowWrap: 'anywhere' }}>
            作品 {sample.work_id.slice(0, 8)} · 版本 {sample.revision_id.slice(0, 8)} · 段落 {sample.block_id} ·
            范围 {sample.span.start}–{sample.span.end} · 摘要 {sample.content_hash.slice(0, 12)} ·
            {splitLabels[sample.split] ?? sample.split}
            {sample.state !== 'trusted' && ' · 待确认恢复代次'}
          </small>
          <div>
            <button type="button" className="text-button danger" disabled={busy}
              aria-label={armed === sample.id ? '确认撤回样本' : '撤回样本'}
              onClick={() => void revoke(sample)}>
              <Trash2 size={13} />{armed === sample.id ? '确认撤回' : '撤回'}
            </button>
          </div>
        </li>)}
      </ul>
      {corpus.samples.length === 0 && <p className="form-hint" style={{ margin: 0 }}>还没有可信样本。在作品里圈出自己写的段落并声明为本人原文后，才会出现在这里。</p>}
    </section>

    <section aria-label="反例" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>被阻止的反例（{corpus.counterexamples.length}）</h4>
      <p className="form-hint" style={{ margin: 0 }}>模型原样或改一字的文本、引用和留出族都会在这里留下记录，不会进入语料。</p>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        {corpus.counterexamples.slice(-8).map(item => <li key={item.id}>
          <small>{reasonLabels[item.reason] ?? item.reason} · 作品 {item.work_id.slice(0, 8)} · 摘要 {item.content_hash.slice(0, 12)}</small>
        </li>)}
      </ul>
    </section>

    <section aria-label="候选规则" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>待确认规则（{corpus.candidates.length}）</h4>
      <p className="form-hint" style={{ margin: 0 }}>同一篇作品只算一票；一次事实更正或一次临时要求不能变成写作风格。</p>
      {corpus.candidates.length > 0 && <ul style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
        {corpus.candidates.map(candidate => <li key={candidate.slot} data-candidate-slot={candidate.slot} data-state={candidate.state}
          style={{ display: 'grid', gap: 3, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
          <strong>{candidate.slot} · {candidateLabels[candidate.state] ?? candidate.state}</strong>
          <small>
            支持 {candidate.support_works} 篇独立作品 · 反例 {candidate.counterexample_works} 篇
            {candidate.state === 'needs_confirmation' && ' · 已可确认（R4-T18 使用）'}
          </small>
          {candidate.state === 'blocked' && <small role="status"><AlertTriangle size={12} /> 存在反例或事实更正，规则不会自动启用。</small>}
          {candidate.state === 'needs_confirmation' && <small><ShieldCheck size={12} /> 至少三篇独立作品支持且无未决冲突。</small>}
        </li>)}
      </ul>}
      {corpus.candidates.length === 0 && <p className="form-hint" style={{ margin: 0 }}>还没有候选规则；先积累带来源的编辑对照。</p>}
    </section>
  </section>
}
