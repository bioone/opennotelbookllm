// R4-T11 personalization inspector.
//
// The memory panel is the everyday surface; this inspector is the explainable
// one. It shows the scope and its epoch, the restore generation of the
// workspace, every item with its recorded basis, dependencies and state, and
// the minimal revocation ledger. Revocation is offered as a two-step action
// with an impact preview, and the restore seal is released only by an explicit
// acknowledgement against the epoch the user just saw.
//
// It talks to the core only through already-allowed routes:
// GET /api/notebooks/{id}/memory (the explainable view), PUT on the same path
// for pause/remote/restore acknowledgement, and
// DELETE /api/notebooks/{id}/memory/entries/{id} for the revocation itself.
// No new route or query string is introduced, so the desktop IPC allowlist
// stays untouched. Wire it wherever the personalization surface lives.
import { useEffect, useRef, useState } from 'react'
import { Check, RefreshCw, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react'
import { errorMessage, request } from '../api'

type Basis = { id: string; kind: string; actor: string; purpose: string; occurred_ms: number }
type Excluded = { id: string; reason: string }
type ProfileEntry = {
  id: string
  text: string
  kind: string
  provenance: string
  enabled: boolean
  stale: boolean
  stale_reason?: string | null
  state?: string
  state_reason?: string | null
  origin?: string
  approved_at?: number | null
  basis?: Basis[]
  depends_on?: string[]
}
type Profile = {
  notebook_id: string
  enabled: boolean
  scope: { epoch: number; read_ok: boolean; write_ok: boolean; remote_ok: boolean }
  restore?: { marker: string; at_ms: number; acknowledged_at?: string | null; sealed_entries: number } | null
  entries: ProfileEntry[]
  excluded: Excluded[]
  selected: string[]
  revoked: { object_uuid: string; at_ms: number; epoch: number; reason: string }[]
  deps: { object_id: string; parent_id: string }[]
  counts: { active: number; isolated: number; disputed: number; restored: number; revoked: number }
}
type ImpactEntry = { id: string; text: string }

const stateLabels: Record<string, string> = {  active: '生效中',
  isolated: '依据已撤销，暂不注入',
  restored: '从备份恢复，待确认',
  disputed: '同键冲突，暂不注入',
  superseded: '同键重复，未使用',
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

// The dependency closure the confirmation previews; the delete transaction
// computes the authoritative one server-side.
function closureImpact(entries: { id: string; text: string; depends_on?: string[] }[], rootId: string) {
  const children = new Map<string, ImpactEntry[]>()
  for (const entry of entries) {
    for (const parent of entry.depends_on ?? []) {
      const bucket = children.get(parent) ?? []
      bucket.push({ id: entry.id, text: entry.text })
      children.set(parent, bucket)
    }
  }
  const seen = new Set<string>([rootId])
  const queue = [rootId]
  const impact: ImpactEntry[] = []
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

export function PersonalizationInspector({ notebookId }: { notebookId: string }) {
  const url = `/api/notebooks/${notebookId}/memory`
  const entriesUrl = `/api/notebooks/${notebookId}/memory/entries`
  const alive = useRef(false)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [armed, setArmed] = useState<string | null>(null)
  const [impact, setImpact] = useState<ImpactEntry[] | null>(null)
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
      const loaded = await request<Profile>('GET', url)
      if (alive.current) setProfile(loaded)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function act(action: () => Promise<Profile>, message: string) {
    setBusy(true); setError(''); setNotice(''); setArmed(null); setImpact(null)
    try {
      const updated = await action()
      if (!alive.current) return
      setProfile(updated); setNotice(message)
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { if (alive.current) setBusy(false) }
  }

  async function arm(entry: ProfileEntry) {
    setArmed(entry.id)
    setNotice('再次点击“确认撤销”执行。撤销只停止自动使用，不会删除条目。')
    // The panel computes the same closure the delete transaction will apply,
    // from the dependency edges the profile already carries.
    setImpact(closureImpact(profile?.entries ?? [], entry.id))
  }

  if (!profile) {
    return <section aria-label="个性化检查器" className="modal-body personalization-inspector">
      {error ? <div role="alert" className="error-box">{error}</div> : <p role="status">正在读取个性化档案…</p>}
    </section>
  }

  const restoreSealed = Boolean(profile.restore && !profile.restore.acknowledged_at)
  const epoch = profile.scope.epoch

  return <section aria-label="个性化检查器" className="modal-body personalization-inspector" style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
    {error && <div role="alert" className="error-box">{error}</div>}
    {notice && <p role="status" className="form-hint" style={{ margin: 0 }}>{notice}</p>}

    <section aria-label="个性化作用域" data-scope-epoch={epoch}
      style={{ display: 'grid', gap: 4, border: '1px solid #e3eadd', borderRadius: 7, padding: '10px 12px' }}>
      <p style={{ margin: 0 }}>
        读取：{profile.scope.read_ok ? '允许' : '关闭（默认）'} · 写入：{profile.scope.write_ok ? '允许' : '暂停'}
        · 远端：{profile.scope.remote_ok ? '允许' : '仅本地'} · 代次 {epoch}
      </p>
      <p className="form-hint" style={{ margin: 0 }}>
        撤销依赖会先把受影响条目隔离，再分批清理；历史记录保留可查，之后的请求不再自动携带。
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void act(
          () => request<Profile>('PUT', url, { enabled: false, pause_all: true }),
          '已暂停全部个性化：不再读取也不再写入，已有条目保留。')}>暂停全部</button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void act(
          () => request<Profile>('PUT', url, { enabled: profile.enabled, remote_ok: !profile.scope.remote_ok }),
          profile.scope.remote_ok ? '已限制为仅本地使用。' : '已允许远端使用。')}>
          {profile.scope.remote_ok ? '限制为仅本地' : '允许远端'}
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void load()}>
          <RefreshCw size={14} />刷新
        </button>
      </div>
    </section>

    {restoreSealed && profile.restore && (
      <section aria-label="备份恢复确认" data-restore-sealed="true"
        style={{ display: 'grid', gap: 6, border: '1px solid #e6d2a8', borderRadius: 7, padding: '10px 12px' }}>
        <p role="status" style={{ margin: 0 }}>
          <ShieldAlert size={14} /> 工作区从 {new Date(profile.restore.at_ms).toLocaleString()} 的备份恢复。
          旧备份不携带此后的撤销账本，因此 {profile.restore.sealed_entries} 条历史个性化默认隔离；确认后才会重新使用。
        </p>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void act(
          () => request<Profile>('PUT', url, { enabled: profile.enabled, epoch, acknowledge_restore: true }),
          '已确认该恢复代次；被隔离的条目按当前选择恢复使用。')}>
          <ShieldCheck size={14} />确认此恢复代次
        </button>
      </section>
    )}

    <section aria-label="个性化条目" style={{ display: 'grid', gap: 6 }}>
      <h4 style={{ margin: 0 }}>条目（{profile.counts.active} 生效 / {profile.entries.length} 总计）</h4>
      <ul style={{ display: 'grid', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
        {profile.entries.map(entry => {
          const state = entry.state ?? 'active'
          const refused = profile.excluded.find(item => item.id === entry.id)
          return <li key={entry.id} data-entry-id={entry.id} data-state={state} data-state-reason={entry.state_reason ?? ''}
            style={{ display: 'grid', gap: 4, border: '1px solid #e3eadd', borderRadius: 7, padding: '9px 11px' }}>
            <strong style={{ overflowWrap: 'anywhere' }}>{entry.text}</strong>
            <small>
              {entry.kind} · {entry.provenance} · {stateLabels[state] ?? state}
              {refused && ` · ${refused.reason}`}
              {entry.origin === 'legacy' && ' · 旧版条目'}
            </small>
            <small style={{ overflowWrap: 'anywhere' }}>
              依据：{(entry.basis ?? []).length
                ? (entry.basis ?? []).map(item => `${basisLabels[item.kind] ?? item.kind}（${actorLabels[item.actor] ?? item.actor}）`).join('、')
                : '未记录'}
              {(entry.depends_on ?? []).length > 0 && ` · 依赖 ${(entry.depends_on ?? []).length} 条`}
            </small>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="text-button danger" disabled={busy}
                aria-label={armed === entry.id ? '确认撤销' : '撤销'}
                onClick={() => {
                  if (armed !== entry.id) { void arm(entry); return }
                  void act(() => request<Profile>('DELETE', `${entriesUrl}/${entry.id}`), '已撤销并隔离其依赖；历史仍可查看。')
                }}>
                <Trash2 size={13} />{armed === entry.id ? '确认撤销' : '撤销'}
              </button>
              {(state === 'isolated' || state === 'restored' || state === 'disputed' || state === 'superseded') && (
                <button type="button" className="text-button" disabled={busy} aria-label="明确确认此条"
                  onClick={() => void act(() => request<Profile>('PATCH', `${entriesUrl}/${entry.id}`, { confirmed: true }),
                    '已按当前依据重新确认此条。')}>
                  <Check size={13} />明确确认
                </button>
              )}
            </div>
            {armed === entry.id && impact && impact.length > 0 && (
              <small role="status">影响预览：另有 {impact.length} 条依赖此条的记忆会一并暂停自动使用（不会删除）：{impact.map(item => item.text).join('、')}</small>
            )}
          </li>
        })}
      </ul>
    </section>

    <section aria-label="撤销账本" style={{ display: 'grid', gap: 4 }}>
      <h4 style={{ margin: 0 }}>撤销账本（{profile.revoked.length}）</h4>
      <p className="form-hint" style={{ margin: 0 }}>
        账本只保存随机编号、时间、代次和原因，不含原文或可猜的槽位，避免摘要或旧备份把已撤销的内容带回来。
      </p>
      {profile.revoked.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {profile.revoked.slice(-5).map(item => (
            <li key={item.object_uuid}><small>{item.object_uuid.slice(0, 8)} · {item.reason} · 代次 {item.epoch}</small></li>
          ))}
        </ul>
      )}
    </section>
  </section>
}
