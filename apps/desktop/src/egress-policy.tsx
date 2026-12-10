// The egress policy decides whether anything may leave this machine. The core
// enforces it on the chat, embedding, speech-synthesis, transcription, search,
// visual-question, video-prompt and source-classification channels before a
// request is built, but a setting a user cannot see is not a choice: this module
// is the control, and the way back to it from a refusal.
import { useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, ShieldCheck } from 'lucide-react'
import { errorMessage, request } from './api'
import './egress-policy.css'

type EgressPolicy = 'local_only' | 'allow_remote'
type PolicyResponse = { audio_egress_policy: string }

// The settings dialog lives in the application shell, so a refusal deep inside
// a conversation or a reader reaches it through one window event instead of a
// callback threaded through every component in between.
const OPEN_SETTINGS = 'notebook:open-egress-settings'
export function openEgressSettings() { window.dispatchEvent(new CustomEvent(OPEN_SETTINGS)) }
export function onOpenEgressSettings(handler: () => void) {
  window.addEventListener(OPEN_SETTINGS, handler)
  return () => window.removeEventListener(OPEN_SETTINGS, handler)
}

/**
 * Reads the stored value the way the core reads it: only the exact allow value
 * is remote, and anything else is local-only. A renderer that showed an
 * unexpected value as "allowed" would be claiming a permission nobody granted.
 */
const storedPolicy = (value: string): EgressPolicy => value === 'allow_remote' ? 'allow_remote' : 'local_only'

/**
 * Whether an error is the core refusing to send something.
 *
 * The typed `code` is preferred: it is the core's own statement of why it
 * refused, and it now survives the round trip because the bridge carries it.
 * The wording check stays as a fallback for a bridge that predates that, and
 * matches the two facts a refusal always states. Both must be present there,
 * because the policy's own validation error ("外发策略只接受…") mentions much
 * less and must not be dressed up as a refusal.
 */
export function isEgressRefusal(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'egress_blocked') return true
  const message = typeof error === 'string' ? error : errorMessage(error)
  return message.includes('egress_blocked') || (message.includes('外发策略') && message.includes('仅本机'))
}

/**
 * T22-A. What a refused request shows instead of a dead end: the policy that
 * stopped it, what that policy means, and a control that opens it.
 */
export function EgressBlockedNotice({ error }: { error: unknown }) {
  if (!isEgressRefusal(error)) return null
  const detail = typeof error === 'string' ? error : errorMessage(error)
  return <div className="egress-blocked" role="alert">
    <AlertCircle size={16} />
    <div>
      <strong>这次请求被外发策略拦下了，没有发出任何内容。</strong>
      <p>当前策略是「仅本机」：资料内容（对话、资料正文、台词、录音、检索关键词、自动标签判定的标题与正文开头）只发往回环地址（localhost、127.0.0.1 这类）。局域网地址也算远程，会被一起拦下。</p>
      <p className="egress-blocked-detail">{detail}</p>
      <button type="button" className="button secondary" onClick={openEgressSettings}>去设置外发策略</button>
    </div>
  </div>
}

/**
 * T22-A. The switch itself. It ships in the model settings next to the
 * connection it constrains, because that connection is the remote destination
 * the policy talks about.
 */
export function EgressPolicyPanel() {
  const [stored, setStored] = useState<EgressPolicy | null>(null)
  const [choice, setChoice] = useState<EgressPolicy>('local_only')
  const [readError, setReadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [saved, setSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let live = true
    setReadError('')
    request<PolicyResponse>('GET', '/api/egress-policy').then(data => {
      if (!live) return
      const value = storedPolicy(data.audio_egress_policy)
      setStored(value)
      setChoice(value)
    }).catch(cause => {
      if (!live) return
      // Never fall back to a default here: an unread policy is unknown, and
      // showing "仅本机" would be a guess about what is in force.
      setStored(null)
      setReadError(errorMessage(cause))
    })
    return () => { live = false }
  }, [revision])

  async function save() {
    setBusy(true); setSaveError(''); setSaved('')
    try {
      const data = await request<PolicyResponse>('PATCH', '/api/egress-policy', { audio_egress_policy: choice })
      const value = storedPolicy(data.audio_egress_policy)
      setStored(value)
      setChoice(value)
      setSaved('外发策略已保存。')
    } catch (cause) { setSaveError(`未能保存外发策略：${errorMessage(cause)}`) }
    finally { setBusy(false) }
  }

  return <section className="egress-policy" aria-label="数据外发策略">
    <div className="egress-policy-heading">
      <ShieldCheck size={15} />
      <div>
        <strong>数据外发策略</strong>
        {stored !== null && <p className="egress-policy-status" role="status">
          当前生效：{stored === 'local_only' ? '仅本机（资料内容只发往回环地址）' : '允许外发到所选连接'}
        </p>}
      </div>
    </div>
    <p className="form-hint">此设置控制对话、向量、语音合成、转写、检索关键词、电影式视频的提示词和参考图、看图问答所选图片或页面快照，以及自动标签判定所读的资料标题与正文开头可发送到哪里。连接测试、模型发现和直接访问指定网页使用地址类请求。</p>
    {readError
      ? <div className="error-box" role="alert"><AlertCircle size={16} /><span>无法读取当前外发策略：{readError}</span>
        <button type="button" className="text-button" disabled={busy} onClick={() => setRevision(value => value + 1)}>重新读取</button></div>
      : stored === null
        ? <p className="form-hint" role="status">正在读取当前外发策略…</p>
        : <div role="radiogroup" aria-label="数据外发策略" className="egress-policy-options">
          <label className="egress-policy-option">
            <input type="radio" name="egress-policy" value="local_only" checked={choice === 'local_only'} disabled={busy}
              onChange={() => { setChoice('local_only'); setSaved(''); setSaveError('') }} />
            <span><strong>仅本机（默认）</strong><em>只把资料内容发往回环地址：localhost、127.0.0.1、::1。局域网地址（例如 192.168.1.20）也会离开这台设备，因此同样算远程，会被拦下。连接测试、模型发现与你点名的网页地址只带地址本身，不在此列；连接测试还会带上你在本页粘贴的凭据。</em></span>
          </label>
          <label className="egress-policy-option">
            <input type="radio" name="egress-policy" value="allow_remote" checked={choice === 'allow_remote'} disabled={busy}
              onChange={() => { setChoice('allow_remote'); setSaved(''); setSaveError('') }} />
            <span><strong>允许外发到所选连接</strong><em>允许把对话内容、资料正文、播客台词、录音和检索关键词发送给本页配置的模型服务；远程服务因此可用。</em></span>
          </label>
        </div>}
    <div className="egress-policy-actions">
      <button type="button" className="button secondary" disabled={busy || stored === null || choice === stored} onClick={() => void save()}>保存外发策略</button>
      {busy && <span className="form-hint" role="status">正在保存…</span>}
      {saved && !busy && <span className="success-message"><CheckCircle2 size={15} />{saved}</span>}
      {saveError && !busy && <span className="egress-policy-error" role="alert">{saveError}</span>}
    </div>
  </section>
}
