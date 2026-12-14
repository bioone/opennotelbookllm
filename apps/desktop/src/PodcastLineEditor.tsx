import { useState } from 'react'
import { errorMessage } from './api'

/// The reviewed script shape the podcast detail and list routes return. Every
/// line keeps the excerpt and chunk marker it was grounded in.
export type ScriptLine = {
  position: number
  speaker_id: string
  text: string
  evidence_id: string
  evidence: string
}

/// One line at a time: a reviewer reads the frozen scope evidence, changes a
/// line and saves it through the PATCH route. Unchanged lines are not touched,
/// so their cached clips stay reusable at the next synthesis.
export function PodcastLineEditor({ lines, speakers, disabled, onSave }: {
  lines: ScriptLine[]
  speakers: { id: string; name: string }[]
  disabled: boolean
  onSave: (position: number, text: string) => Promise<void>
}) {
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<number | null>(null)
  const [error, setError] = useState('')

  const speakerName = (id: string) => speakers.find(speaker => speaker.id === id)?.name ?? id

  async function save(line: ScriptLine) {
    const text = draft.trim()
    if (!text || saving) return
    setSaving(true); setError('')
    try {
      await onSave(line.position, text)
      setEditing(null); setDraft(''); setSaved(line.position)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setSaving(false) }
  }

  return <div className="podcast-lines" data-line-count={lines.length}>
    <p className="form-hint">请逐句核对。保存只修改这一句；未改动的句子在重新合成时复用已有缓存片段。</p>
    <ul className="podcast-line-list">
      {lines.map(line => <li key={line.position} data-line-position={line.position} data-speaker-id={line.speaker_id}>
        <div><strong>{speakerName(line.speaker_id)}</strong> <small>第 {line.position + 1} 句</small></div>
        {editing === line.position
          ? <label><span>台词内容</span>
            <textarea aria-label={`第 ${line.position + 1} 句台词`} rows={2} maxLength={180} value={draft}
              disabled={saving} onChange={event => setDraft(event.target.value)} />
            <span className="modal-actions">
              <button type="button" className="button primary" disabled={saving || !draft.trim()} onClick={() => void save(line)}>
                {saving ? '正在保存…' : '保存'}
              </button>
              <button type="button" className="button secondary" disabled={saving}
                onClick={() => { setEditing(null); setDraft(''); setError('') }}>取消</button>
            </span>
          </label>
          : <p><span data-line-text>{line.text}</span>
            <button type="button" className="button secondary" disabled={disabled}
              onClick={() => { setEditing(line.position); setDraft(line.text); setSaved(null); setError('') }}>编辑</button>
            {saved === line.position && <small role="status">已保存，需重新合成。</small>}
          </p>}
        <small data-evidence-id={line.evidence_id}>证据：{line.evidence}</small>
        {error && editing === line.position && <div className="error-box" role="alert">{error}</div>}
      </li>)}
    </ul>
  </div>
}
