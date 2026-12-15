// phase-3 task-memory: the inspectable, editable learning memory panel.
//
// Memory is off by default. This panel is the only place a user opts in; while
// it is off the form is disabled and the panel says so. Enabling is an explicit
// action per notebook. Every entry shows its provenance (manual, or the note or
// objective it is derived from) and its state; a derived entry whose source was
// deleted is marked "来源已删除" and is not sent to the model until the source
// exists again. Edits, toggles and deletes take effect on the next request.
import { useEffect, useRef, useState } from 'react'
import { Check, Pencil, Plus, ShieldCheck, Trash2, X } from 'lucide-react'
import { errorMessage, request } from './api'
import type { LearningMemory, LearningMemoryEntry } from './types'

const kindLabels: Record<string, string> = { preference: '偏好', goal: '目标', fact: '事实' }
const provenanceLabels: Record<string, string> = {
  user_entered: '手动输入',
  from_note: '来自笔记',
  from_objective: '来自学习目标',
}

export function LearningMemory({ notebookId, locked = false }: { notebookId: string; locked?: boolean }) {
  const base = `/api/notebooks/${notebookId}/memory`
  const alive = useRef(false)
  const [document, setDocument] = useState<LearningMemory | null>(null)
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState('preference')
  const [editing, setEditing] = useState<{ id: string; text: string; kind: string } | null>(null)
  const [clearArmed, setClearArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function run(action: () => Promise<LearningMemory>, message: string) {
    setBusy(true); setError(''); setNotice('')
    try {
      const updated = await action()
      if (!alive.current) return
      setDocument(updated); setNotice(message)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function reload() {
    setBusy(true); setError('')
    try {
      const loaded = await request<LearningMemory>('GET', base)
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

  return <section className="modal-body learning-memory" aria-label="学习记忆" style={{ display: 'grid', gap: 14, alignContent: 'start' }}>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}

    <section aria-label="学习记忆开关" data-memory-enabled={enabled ? 'true' : 'false'}
      style={{ display: 'grid', gap: 6, border: '1px solid #e3eadd', borderRadius: 7, padding: '10px 12px' }}>
      <p role="status" aria-label="学习记忆状态" style={{ margin: 0 }}>
        {!document
          ? '正在读取学习记忆…'
          : enabled
            ? '学习记忆已启用。启用的条目会随本笔记本的提问一起发送给模型；Ask 只在使用本笔记本单独提问时使用。'
            : '学习记忆已关闭。关闭时不会记录任何内容，也不会把学习记忆发送给模型。'}
      </p>
      <p className="form-hint" style={{ margin: 0 }}>
        学习记忆只属于本笔记本。它作为独立的参考块发送，不是资料证据，也不能替代引用。
      </p>
      {document && (enabled
        ? <button type="button" className="button secondary" disabled={disabled} onClick={() => void run(
          () => request<LearningMemory>('PUT', base, { enabled: false }), '学习记忆已关闭。之后的请求不再包含记忆。')}>
          停用学习记忆
        </button>
        : <button type="button" className="button primary" disabled={disabled} onClick={() => void run(
          () => request<LearningMemory>('PUT', base, { enabled: true }), '学习记忆已启用。添加条目后，下一次提问就会使用。')}>
          <ShieldCheck size={14} />启用学习记忆
        </button>)}
    </section>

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
          const updated = await request<LearningMemory>('POST', `${base}/entries`, { text, kind: draftKind, provenance: 'user_entered' })
          setDraft('')
          return updated
        }, '已添加一条学习记忆；下一次提问会包含它。')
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
          void run(() => request<LearningMemory>('DELETE', `${base}/entries`), '已清空全部学习记忆条目。')
        }}>{clearArmed ? '确认清空全部' : '清空全部'}</button>
      </header>
      <p className="form-hint" style={{ margin: 0 }}>
        规则：绑定笔记或学习目标的条目会跟随来源；来源删除后会标记“来源已删除”，不再发送给模型，也不会被静默清除。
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
                    const updated = await request<LearningMemory>('PATCH', `${base}/entries/${entry.id}`, { text: editing.text, kind: editing.kind })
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
                style={{ display: 'grid', gap: 4, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px', opacity: entry.enabled ? 1 : 0.65 }}>
                <strong style={{ overflowWrap: 'anywhere' }}>{entry.text}</strong>
                <small>
                  {kindLabels[entry.kind] ?? entry.kind} · {provenanceLabels[entry.provenance] ?? entry.provenance}
                  {entry.source_ref && ` · 来源 ${entry.source_ref.slice(0, 8)}`}
                  {entry.stale && ' · 来源已删除，暂不注入'}
                  {!entry.enabled && ' · 已停用'}
                </small>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="text-button" disabled={disabled} aria-label={entry.enabled ? '停用此条' : '启用此条'}
                    onClick={() => void run(() => request<LearningMemory>('PATCH', `${base}/entries/${entry.id}`, { enabled: !entry.enabled }),
                      entry.enabled ? '条目已停用；下一次提问不再包含它。' : '条目已启用；下一次提问会包含它。')}>
                    {entry.enabled ? '停用' : '启用'}
                  </button>
                  <button type="button" className="text-button" disabled={disabled} aria-label={entry.id === editing?.id ? '正在编辑' : '编辑'}
                    onClick={() => { setEditing({ id: entry.id, text: entry.text, kind: entry.kind }); setNotice('') }}>
                    <Pencil size={13} />编辑
                  </button>
                  <button type="button" className="text-button danger" disabled={disabled} aria-label="删除"
                    onClick={() => void run(() => request<LearningMemory>('DELETE', `${base}/entries/${entry.id}`),
                      '条目已删除；下一次提问不再包含它。')}>
                    <Trash2 size={13} />删除
                  </button>
                </div>
              </li>)}
          </ul>}
    </section>
  </section>
}
