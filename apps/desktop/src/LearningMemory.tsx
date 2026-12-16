// phase-3 task-memory: the inspectable, editable learning memory panel.
//
// Memory is off by default. This panel is the only place a user opts in; while
// it is off the form is disabled and the panel says so. Enabling is an explicit
// action per notebook. Every entry shows its provenance (manual, or the note or
// objective it is derived from), its state and its recorded basis; a derived
// entry whose source was deleted is marked "来源已删除" and is not sent to the
// model until the source exists again. R4-T11 adds the basis line, the
// dependency note, the explicit "restore from a backup" acknowledgement and the
// delete-impact preview, so revoking one item lets the user see what else it
// pauses before the revocation runs. Edits, toggles and deletes take effect on
// the next request.
import { useEffect, useRef, useState } from 'react'
import { Check, PauseCircle, Pencil, Plus, ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react'
import { errorMessage, request } from './api'
import type { LearningMemory, LearningMemoryEntry } from './types'

// The core reports the exact selection used for the next request; the shared
// type only declares the older fields, so the additions are described here.
type MemoryExclusion = { id: string; reason: string }
type MemoryBasis = { id: string; kind: string; actor: string; purpose: string; occurred_ms: number }
type MemoryKey = { facet: string; slot: string; audience: string; genre: string; language: string }
type MemoryView = LearningMemory & {
  eligible?: string[]
  selected?: string[]
  excluded?: MemoryExclusion[]
  used_bytes?: number
  lease?: { epoch: number; history_floor: number; updated_at: string }
  scope?: { epoch: number; read_ok: boolean; write_ok: boolean; remote_ok: boolean }
  restore?: { marker: string; at_ms: number; acknowledged_at?: string | null; sealed_entries: number } | null
  counts?: { active: number; isolated: number; disputed: number; restored: number; revoked: number }
  isolated?: string[]
  revoked?: boolean
  duplicate?: boolean
}
type MemoryEntryView = LearningMemoryEntry & {
  stale_reason?: string | null
  state?: string
  state_reason?: string | null
  origin?: string
  approved_at?: number | null
  key?: MemoryKey
  basis?: MemoryBasis[]
  depends_on?: string[]
}

const kindLabels: Record<string, string> = { preference: '偏好', goal: '目标', fact: '事实' }
const provenanceLabels: Record<string, string> = {
  user_entered: '手动输入',
  from_note: '来自笔记',
  from_objective: '来自学习目标',
}
const staleLabels: Record<string, string> = {
  source_missing: '来源已删除，暂不注入',
  source_changed: '来源已更新，待重新确认',
  source_unconfirmed: '来源版本未确认，暂不注入',
}
const stateLabels: Record<string, string> = {
  basis_revoked: '依据已撤销，暂不注入',
  restore_unverified: '从备份恢复，待重新确认',
  conflict: '同键冲突，暂不注入',
  duplicate: '同键重复，未注入',
}
const reasonLabels: Record<string, string> = {
  memory_disabled: '记忆已关闭',
  entry_disabled: '已停用',
  source_missing: '来源已删除',
  source_changed: '来源已更新待确认',
  source_unconfirmed: '来源版本未确认',
  basis_revoked: '依据已撤销',
  restore_unverified: '备份恢复待确认',
  conflict: '同键冲突',
  duplicate: '同键重复',
  over_budget: '超出字节预算',
  entry_limit: '超出条数上限',
}
const basisLabels: Record<string, string> = {
  declare: '明确声明',
  correct: '更正',
  confirm: '确认',
  choose: '启用决定',
  reject: '拒绝或撤销',
  checkpoint: '检查点',
  sample: '来源采样',
  edit: '编辑',
}
const actorLabels: Record<string, string> = { self: '本人', mixed: '来源与本人', unknown: '未知' }

function basisLine(entry: MemoryEntryView): string {
  const basis = entry.basis ?? []
  if (!basis.length) {
    return entry.origin === 'legacy' ? '依据：旧版工作区条目（未记录确认时刻）' : '依据：未记录'
  }
  const latest = basis[basis.length - 1]
  const parts = [`${basisLabels[latest.kind] ?? latest.kind} · ${actorLabels[latest.actor] ?? latest.actor}`]
  if (entry.origin === 'derived' && entry.source_ref) parts.push(`来源 ${entry.source_ref.slice(0, 8)}`)
  if ((entry.depends_on ?? []).length) parts.push(`依赖 ${(entry.depends_on ?? []).length} 条记忆`)
  if (basis.length > 1) parts.push(`共 ${basis.length} 次记录`)
  return `依据：${parts.join(' · ')}`
}

// The dependency closure the delete confirmation previews. The server still
// computes the authoritative closure inside the delete transaction; this only
// shows the user what that transaction is about to isolate.
function closureImpact(entries: MemoryEntryView[], rootId: string): MemoryEntryView[] {
  const children = new Map<string, MemoryEntryView[]>()
  for (const entry of entries) {
    for (const parent of entry.depends_on ?? []) {
      const bucket = children.get(parent) ?? []
      bucket.push(entry)
      children.set(parent, bucket)
    }
  }
  const seen = new Set<string>([rootId])
  const queue = [rootId]
  const impact: MemoryEntryView[] = []
  while (queue.length) {
    const current = queue.shift() as string
    for (const child of children.get(current) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      impact.push(child)
      queue.push(child.id)
    }
  }
  return impact
}

// R4-T16: the reversible per-concept reading depth. The panel lists what is
// stored, where it came from, and offers one undo that clears every direction
// without touching the article's facts. A derived direction follows the memory
// switch; an explicit choice stays until the reader removes it.
type ReadingDepthPlan = {
  plan: {
    stored: { conceptId: string; depth: string; origin: string; updatedMs?: number }[]
    events: { at_ms?: number; conceptId: string; from: string; to: string; action: string }[]
    memory: { enabled: boolean }
  }
}

const depthLabels: Record<string, string> = { brief: '速读', core: '精读', deep: '深读' }
const depthOriginLabels: Record<string, string> = { user: '你的选择', derived: '学习证据建议' }

function ReadingDepthSection({ notebookId, disabled }: { notebookId: string; disabled: boolean }) {
  const base = `/api/notebooks/${notebookId}/reading-depth`
  const [plan, setPlan] = useState<ReadingDepthPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [armed, setArmed] = useState(false)

  async function load() {
    setBusy(true); setError('')
    try { setPlan(await request<ReadingDepthPlan>('GET', base)) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  useEffect(() => { void load() }, [base])

  const stored = plan?.plan.stored ?? []
  const lastReset = plan?.plan.events.find(event => event.action === 'reset')
  const blocked = disabled || busy

  return <section aria-label="阅读深度" data-testid="reading-depth-memory"
    style={{ display: 'grid', gap: 6, border: '1px solid #e3eadd', borderRadius: 7, padding: '10px 12px' }}>
    <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <h4 style={{ margin: 0 }}>阅读深度（{stored.length}）</h4>
      <button type="button" className="text-button" disabled={blocked || !stored.length} onClick={() => {
        if (!armed) { setArmed(true); setNotice('再次点击确认撤销全部按概念的阅读深度。'); return }
        setArmed(false)
        void (async () => {
          setBusy(true); setError(''); setNotice('')
          try {
            const cleared = await request<ReadingDepthPlan>('DELETE', base)
            setPlan(cleared); setNotice('已撤销全部阅读深度；下一篇文章不再带任何个性化。')
          } catch (cause) { setError(errorMessage(cause)) }
          finally { setBusy(false) }
        })()
      }}>{armed ? '确认撤销全部' : '撤销全部'}</button>
    </header>
    {error && <p className="error-box" role="alert" style={{ margin: 0 }}>{error}</p>}
    {notice && <p className="form-hint" role="status" style={{ margin: 0 }}>{notice}</p>}
    <p className="form-hint" style={{ margin: 0 }}>
      每篇文章的每个概念都有自己的深度；速读只折叠解释并标注省略了什么，主张和限定不随深度改变。关闭学习记忆会停掉基于学习证据的建议，明确的手动选择仍保留，直到你撤销。
    </p>
    {!plan
      ? <p role="status" style={{ margin: 0 }}>正在读取阅读深度…</p>
      : stored.length === 0
        ? <p className="form-hint" style={{ margin: 0 }}>没有按概念的阅读深度。{lastReset ? `上次撤销：${new Date(lastReset.at_ms ?? 0).toLocaleString()}` : ''}</p>
        : <ul aria-label="阅读深度选择" style={{ display: 'grid', gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
          {stored.map(item => <li key={item.conceptId} data-depth-concept={item.conceptId} data-depth={item.depth}
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <strong>{depthLabels[item.depth] ?? item.depth}</strong>
            <span className="form-hint">概念 {item.conceptId.slice(0, 16)}{item.conceptId.length > 16 ? '…' : ''} · {depthOriginLabels[item.origin] ?? item.origin}</span>
          </li>)}
        </ul>}
  </section>
}

export function LearningMemory({ notebookId, locked = false }: { notebookId: string; locked?: boolean }) {
  const base = `/api/notebooks/${notebookId}/memory`
  const alive = useRef(false)
  const [document, setDocument] = useState<MemoryView | null>(null)
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState('preference')
  const [editing, setEditing] = useState<{ id: string; text: string; kind: string } | null>(null)
  const [clearArmed, setClearArmed] = useState(false)
  const [deleteArmed, setDeleteArmed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function run(action: () => Promise<MemoryView>, message: string | ((updated: MemoryView) => string)) {
    setBusy(true); setError(''); setNotice('')
    try {
      const updated = await action()
      if (!alive.current) return
      setDocument(updated); setNotice(typeof message === 'function' ? message(updated) : message)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function reload() {
    setBusy(true); setError('')
    try {
      const loaded = await request<MemoryView>('GET', base)
      if (!alive.current) return
      setDocument(loaded)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  useEffect(() => {
    alive.current = true
    void reload()
    return () => { alive.current = false }
    // The panel is scoped to one notebook for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base])

  const disabled = locked || busy
  const enabled = document?.enabled ?? false
  const entries = document?.entries ?? []
  const excluded = document?.excluded ?? []
  const selected = document?.selected ?? []
  const exclusionSummary = excluded.length
    ? excluded.map(item => `${reasonLabels[item.reason] ?? item.reason}（${entries.find(entry => entry.id === item.id)?.text ?? item.id}）`).join('、')
    : '没有暂不使用的条目'
  const historyFloor = document?.lease?.history_floor ?? 0
  const restoreSealed = Boolean(document?.restore && !document.restore.acknowledged_at)

  return <section className="modal-body learning-memory" aria-label="学习记忆" style={{ display: 'grid', gap: 14, alignContent: 'start' }}>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}

    {restoreSealed && document?.restore && (
      <section aria-label="备份恢复确认" data-restore-sealed="true"
        style={{ display: 'grid', gap: 6, border: '1px solid #e6d2a8', borderRadius: 7, padding: '10px 12px' }}>
        <p role="status" style={{ margin: 0 }}>
          <ShieldAlert size={14} /> 这个工作区是从备份恢复的（{new Date(document.restore.at_ms).toLocaleString()}）。
          恢复时会撤销旧备份无法证明的自动使用，因此已有条目仍可查看，但在确认前不会发送给模型。
        </p>
        <button type="button" className="button secondary" disabled={disabled} onClick={() => void run(
          () => request<MemoryView>('PUT', base, { enabled: document.enabled, epoch: document.scope?.epoch ?? 0, acknowledge_restore: true }),
          '已确认从备份恢复的记忆；下一次提问会按当前选择使用。')}>
          <ShieldCheck size={14} />确认从备份恢复的记忆
        </button>
      </section>
    )}

    <section aria-label="学习记忆开关" data-memory-enabled={enabled ? 'true' : 'false'}
      style={{ display: 'grid', gap: 6, border: '1px solid #e3eadd', borderRadius: 7, padding: '10px 12px' }}>
      <p role="status" aria-label="学习记忆状态" style={{ margin: 0 }}>
        {!document
          ? '正在读取学习记忆…'
          : enabled
            ? '学习记忆已启用。启用的条目会随本笔记本的提问一起发送给模型；Ask 只在使用本笔记本单独提问时使用。'
            : '学习记忆已关闭。关闭时不会记录任何内容，也不会把学习记忆发送给模型。'}
      </p>
      {document && (
        <p className="form-hint" style={{ margin: 0 }} role="status" aria-label="学习记忆使用范围">
          {enabled
            ? `本次会发送 ${selected.length} 条（${document.used_bytes ?? 0}/${document.injection.max_bytes} 字节）；${exclusionSummary}。`
            : '记忆关闭：所有条目暂不发送。'}
          {historyFloor > 0 && ` 已记录的撤销边界：第 ${historyFloor} 条消息之前的对话不再重放（记录仍然可见）。`}
        </p>
      )}
      <p className="form-hint" style={{ margin: 0 }}>
        学习记忆只属于本笔记本。它作为独立的参考块发送，不是资料证据，也不能替代引用。每条记忆保留可解释的依据；撤销依据会暂停依赖它的条目，但不会删除条目本身。
      </p>
      {document && (enabled
        ? <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="button secondary" disabled={disabled} onClick={() => void run(
            () => request<MemoryView>('PUT', base, { enabled: false }), '学习记忆已关闭。之后的请求不再包含记忆。')}>
            停用学习记忆
          </button>
          <button type="button" className="button secondary" disabled={disabled} onClick={() => void run(
            () => request<MemoryView>('PUT', base, { enabled: false, pause_all: true }),
            '已暂停全部个性化：不再读取也不再写入，已有条目仍保留。')}>
            <PauseCircle size={14} />暂停全部个性化
          </button>
        </div>
        : <button type="button" className="button primary" disabled={disabled} onClick={() => void run(
          () => request<MemoryView>('PUT', base, { enabled: true }), '学习记忆已启用。添加条目后，下一次提问就会使用。')}>
          <ShieldCheck size={14} />启用学习记忆
        </button>)}
    </section>

    <ReadingDepthSection notebookId={notebookId} disabled={disabled} />

    <section aria-label="添加学习记忆" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>添加条目</h4>
      <p className="form-hint" style={{ margin: 0 }}>
        {enabled
          ? `内容最多 ${document?.limits.max_text_chars ?? 500} 字；发送时只包含条目文字和类型。`
          : '先启用学习记忆，才能添加条目。'}
      </p>
      <form aria-label="添加学习记忆条目" onSubmit={event => {
        event.preventDefault()
        const text = draft.trim()
        if (!text) return
        void run(async () => {
          const updated = await request<MemoryView>('POST', `${base}/entries`, { text, kind: draftKind, provenance: 'user_entered' })
          setDraft('')
          return updated
        }, updated => updated.duplicate
          ? '这条内容已经存在；本次操作记录为一次独立确认，没有新增副本。'
          : '已添加一条学习记忆；下一次提问会包含它。')
      }} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ flex: '1 1 220px' }}>内容
          <input aria-label="记忆内容" maxLength={document?.limits.max_text_chars ?? 500} value={draft}
            disabled={disabled || !enabled} placeholder="例如：比较实验时先统一单位" onChange={event => setDraft(event.target.value)} />
        </label>
        <label>类型
          <select aria-label="记忆类型" value={draftKind} disabled={disabled || !enabled} onChange={event => setDraftKind(event.target.value)}>
            <option value="preference">偏好</option>
            <option value="goal">目标</option>
            <option value="fact">事实</option>
          </select>
        </label>
        <button type="submit" className="button primary" disabled={disabled || !enabled || !draft.trim()}>
          <Plus size={14} />添加记忆
        </button>
      </form>
    </section>

    <section aria-label="学习记忆列表" style={{ display: 'grid', gap: 6 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <h4 style={{ margin: 0 }}>条目（{entries.length}）</h4>
        <button type="button" className="text-button" disabled={disabled || !entries.length} onClick={() => {
          if (!clearArmed) { setClearArmed(true); setNotice('再次点击确认清空全部条目。'); return }
          setClearArmed(false)
          void run(() => request<MemoryView>('DELETE', `${base}/entries`), updated => {
            const floor = updated.lease?.history_floor ?? 0
            return floor > 0 ? `已清空全部学习记忆条目；第 ${floor} 条消息之前的回放已截断。` : '已清空全部学习记忆条目。'
          })
        }}>{clearArmed ? '确认清空全部' : '清空全部'}</button>
      </header>
      <p className="form-hint" style={{ margin: 0 }}>
        规则：绑定笔记或学习目标的条目会跟随来源；来源更新或删除后会标记为待确认，不再发送给模型，确认来源当前版本后才会恢复；撤销一条依据会暂停依赖它的条目，但不会删除；记忆也不会被静默清除。
      </p>
      {!document
        ? <p role="status" style={{ margin: 0 }}>正在读取条目…</p>
        : entries.length === 0
          ? <p className="form-hint" style={{ margin: 0 }}>还没有学习记忆条目。</p>
          : <ul aria-label="学习记忆条目" style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
            {entries.map(entry => editing?.id === entry.id
              ? <li key={entry.id} data-entry-id={entry.id}>
                <form aria-label="编辑学习记忆条目" onSubmit={event => {
                  event.preventDefault()
                  if (!editing.text.trim()) return
                  void run(async () => {
                    const updated = await request<MemoryView>('PATCH', `${base}/entries/${entry.id}`, { text: editing.text, kind: editing.kind })
                    setEditing(null)
                    return updated
                  }, '条目已更新；下一次提问会使用新内容。')
                }} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  <label style={{ flex: '1 1 220px' }}>内容
                    <input aria-label="编辑记忆内容" maxLength={document.limits.max_text_chars} value={editing.text}
                      disabled={disabled} onChange={event => setEditing({ ...editing, text: event.target.value })} />
                  </label>
                  <label>类型
                    <select aria-label="编辑记忆类型" value={editing.kind} disabled={disabled}
                      onChange={event => setEditing({ ...editing, kind: event.target.value })}>
                      <option value="preference">偏好</option>
                      <option value="goal">目标</option>
                      <option value="fact">事实</option>
                    </select>
                  </label>
                  <button type="submit" className="button primary" disabled={disabled || !editing.text.trim()}><Check size={14} />保存修改</button>
                  <button type="button" className="button secondary" disabled={disabled} onClick={() => setEditing(null)}><X size={14} />取消编辑</button>
                </form>
              </li>
              : <li key={entry.id} data-entry-id={entry.id} data-kind={entry.kind} data-provenance={entry.provenance}
                data-enabled={entry.enabled ? 'true' : 'false'} data-stale={entry.stale ? 'true' : 'false'}
                data-stale-reason={(entry as MemoryEntryView).stale_reason ?? ''}
                data-state={(entry as MemoryEntryView).state ?? 'active'}
                data-state-reason={(entry as MemoryEntryView).state_reason ?? ''}
                style={{ display: 'grid', gap: 4, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px', opacity: entry.enabled ? 1 : 0.65 }}>
                <strong style={{ overflowWrap: 'anywhere' }}>{entry.text}</strong>
                <small>
                  {kindLabels[entry.kind] ?? entry.kind} · {provenanceLabels[entry.provenance] ?? entry.provenance}
                  {entry.source_ref && ` · 来源 ${entry.source_ref.slice(0, 8)}`}
                  {entry.stale && ` · ${staleLabels[(entry as MemoryEntryView).stale_reason ?? 'source_missing'] ?? '待确认'}`}
                  {!entry.stale && (entry as MemoryEntryView).state_reason && ` · ${stateLabels[(entry as MemoryEntryView).state_reason ?? ''] ?? '暂不注入'}`}
                  {!entry.enabled && ' · 已停用'}
                </small>
                <small style={{ overflowWrap: 'anywhere' }}>{basisLine(entry as MemoryEntryView)}</small>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {entry.stale && (entry as MemoryEntryView).stale_reason !== 'source_missing' && (
                    <button type="button" className="text-button" disabled={disabled} aria-label="重新确认来源版本"
                      onClick={() => void run(() => request<MemoryView>('PATCH', `${base}/entries/${entry.id}`, { confirmed: true }),
                        '已确认使用来源当前版本；下一次提问会恢复使用。')}>
                      <Check size={13} />重新确认
                    </button>
                  )}
                  {!entry.stale && Boolean((entry as MemoryEntryView).state_reason) && (
                    <button type="button" className="text-button" disabled={disabled} aria-label="重新确认此条依据"
                      onClick={() => void run(() => request<MemoryView>('PATCH', `${base}/entries/${entry.id}`, { confirmed: true }),
                        '已按你的明确确认恢复此条；下一次提问会使用它。')}>
                      <Check size={13} />确认此条依据
                    </button>
                  )}
                  <button type="button" className="text-button" disabled={disabled} aria-label={entry.enabled ? '停用此条' : '启用此条'}
                    onClick={() => void run(() => request<MemoryView>('PATCH', `${base}/entries/${entry.id}`, { enabled: !entry.enabled }),
                      entry.enabled ? '条目已停用；下一次提问不再包含它。' : '条目已启用；下一次提问会包含它。')}>
                    {entry.enabled ? '停用' : '启用'}
                  </button>
                  <button type="button" className="text-button" disabled={disabled} aria-label={entry.id === editing?.id ? '正在编辑' : '编辑'}
                    onClick={() => { setEditing({ id: entry.id, text: entry.text, kind: entry.kind }); setNotice('') }}>
                    <Pencil size={13} />编辑
                  </button>
                  <button type="button" className="text-button danger" disabled={disabled} aria-label={deleteArmed === entry.id ? '确认删除' : '删除'}
                    onClick={() => {
                      if (deleteArmed !== entry.id) {
                        setDeleteArmed(entry.id)
                        // R4-T11: show the dependency impact before the user confirms.
                        const impact = closureImpact(entries as MemoryEntryView[], entry.id)
                        const names = impact.map(item => item.text)
                        setNotice(names.length
                          ? `删除后，此前的历史回放会立即从此处截断；历史记录仍可在对话里查看。另有 ${names.length} 条依赖此条的记忆会一并暂停自动使用（不会删除）：${names.join('、')}。再次点击“确认删除”执行。`
                          : '删除后，此前的历史回放会立即从此处截断；历史记录仍可在对话里查看。再次点击“确认删除”执行。')
                        return
                      }
                      setDeleteArmed(null)
                      void run(() => request<MemoryView>('DELETE', `${base}/entries/${entry.id}`), updated => {
                        const floor = updated.lease?.history_floor ?? 0
                        const isolated = updated.isolated?.length ?? 0
                        return [
                          floor > 0
                            ? `条目已删除；第 ${floor} 条消息之前的回放已截断，历史仍可在对话中查看。`
                            : '条目已删除；下一次提问不再包含它。',
                          isolated > 0 ? `同时暂停了 ${isolated} 条依赖此条的记忆（未删除，可在列表中确认）。` : '',
                        ].filter(Boolean).join('')
                      })
                    }}>
                    <Trash2 size={13} />{deleteArmed === entry.id ? '确认删除' : '删除'}
                  </button>
                </div>
              </li>)}
          </ul>}
      {document?.counts && entries.length > 0 && (
        <p className="form-hint" style={{ margin: 0 }} role="status" aria-label="学习记忆状态统计">
          生效 {document.counts.active} · 依据已撤销 {document.counts.isolated} · 同键冲突 {document.counts.disputed} · 备份恢复待确认 {document.counts.restored} · 已撤销记录 {document.counts.revoked}
        </p>
      )}
    </section>
  </section>
}
