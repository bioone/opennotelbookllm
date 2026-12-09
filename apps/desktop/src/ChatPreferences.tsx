import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ChevronDown, SlidersHorizontal } from 'lucide-react'
import { errorMessage } from './api'
import type { ChatSettings, Notebook } from './types'
import './chat-preferences.css'

const defaults: ChatSettings = { style: 'default', length: 'default' }
const styleNames: Record<ChatSettings['style'], string> = { default: '研究', study: '学习', custom: '自定义' }
const lengthNames: Record<ChatSettings['length'], string> = { short: '简短', default: '标准', long: '详细' }
const roleLimit = 1200
const encoder = new TextEncoder()

export function sameChatSettings(left: ChatSettings | null | undefined, right: ChatSettings | null | undefined) {
  const a = left ?? defaults, b = right ?? defaults
  return a.style === b.style && a.length === b.length && (a.style !== 'custom' || a.custom_role === b.custom_role)
}

export function ChatPreferences({ notebook, disabled, saving, onSave }: {
  notebook: Notebook; disabled: boolean; saving: boolean; onSave: (settings: ChatSettings | null) => Promise<void>
}) {
  const saved = notebook.chat_settings ?? defaults
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<ChatSettings | null>(null)
  const [error, setError] = useState(''), [notice, setNotice] = useState('')
  const panelId = useId(), roleHelp = useId()
  const alive = useRef(false), pending = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const form = draft ?? saved
  const role = form.custom_role?.trim() ?? ''
  const bytes = encoder.encode(role).length
  const invalid = form.style === 'custom' && (!role || bytes > roleLimit || role.includes('\0'))
  const payload: ChatSettings = { style: form.style, length: form.length, ...(form.style === 'custom' && { custom_role: role }) }
  const changed = !sameChatSettings(saved, payload), locked = saving || disabled
  function edit(change: Partial<ChatSettings>) {
    setDraft(previous => ({ ...(previous ?? saved), ...change })); setNotice(''); setError('')
  }
  async function save(settings: ChatSettings | null) {
    if (locked || pending.current) return
    pending.current = true; setError(''); setNotice('')
    try {
      await onSave(settings)
      if (alive.current) { setDraft(null); setNotice(settings ? '回答偏好已保存。' : '回答偏好已恢复默认。') }
    } catch (cause) { if (alive.current) setError(errorMessage(cause)) }
    finally { pending.current = false }
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (changed && !invalid) void save(payload)
  }
  return <div className="chat-preferences">
    <button type="button" className="pref-toggle" aria-label="回答偏好" aria-expanded={open} aria-controls={panelId}
      onClick={() => setOpen(previous => !previous)}><SlidersHorizontal size={13} /><span>回答偏好</span>
      <small>{styleNames[saved.style]} · {lengthNames[saved.length]}</small><ChevronDown size={12} /></button>
    {open && <form id={panelId} className="pref-panel" role="group" aria-label="回答偏好设置" onSubmit={submit}>
      <div className="pref-fields"><label>回答风格<select value={form.style} disabled={locked}
        onChange={e => edit({ style: e.target.value as ChatSettings['style'] })}>
        {Object.entries(styleNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <label>回答长度<select value={form.length} disabled={locked} onChange={e => edit({ length: e.target.value as ChatSettings['length'] })}>
        {Object.entries(lengthNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label></div>
      {form.style === 'custom' && <label>自定义角色说明<textarea aria-label="自定义角色说明" rows={2} value={form.custom_role ?? ''} disabled={locked}
        aria-describedby={roleHelp} aria-invalid={invalid} placeholder="例如：以导师的口吻，先提问，再解释实验结论。" onChange={e => edit({ custom_role: e.target.value })} />
        <small id={roleHelp}>{bytes} / {roleLimit} UTF-8 字节{invalid && (role.includes('\0') ? ' · 不能包含空字符' : bytes > roleLimit ? ' · 请缩短角色说明' : ' · 请输入角色说明')}</small></label>}
      <div className="pref-actions"><button type="submit" className="button primary" disabled={locked || !changed || invalid}>保存回答偏好</button>
        {draft && <button type="button" className="text-button" disabled={saving} onClick={() => { setDraft(null); setError(''); setNotice('') }}>取消修改</button>}
        <button type="button" className="text-button" disabled={locked || (!notebook.chat_settings && !draft)} onClick={() => void save(null)}>恢复默认设置</button></div>
      {error ? <p role="alert" className="pref-error">{error}</p> : <p role="status">{saving ? '正在保存…' : notice || '保存后用于当前笔记本的新回答。'}</p>}
    </form>}
  </div>
}

export function TurnChatSettings({ settings }: { settings?: ChatSettings | null }) {
  if (!settings) return null
  return <details className="turn-chat-settings"><summary>本轮回答设置</summary>
    <dl><dt>回答风格</dt><dd>{styleNames[settings.style]}</dd><dt>回答长度</dt><dd>{lengthNames[settings.length]}</dd>
      {settings.style === 'custom' && settings.custom_role && <><dt>角色说明</dt><dd>{settings.custom_role}</dd></>}</dl>
  </details>
}
