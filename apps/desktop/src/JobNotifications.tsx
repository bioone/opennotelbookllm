import { useEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, CircleX } from 'lucide-react'
import { errorMessage, request } from './api'
import { jobName } from './job-status'
import { notificationArtifact, type JobNotificationFeed } from './useJobNotifications'
import type { JobNotification, Notebook } from './types'
import './job-notifications.css'

const statusNames = { completed: '已完成', failed: '失败', cancelled: '已取消' } as const

function DesktopNotificationPreference() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const writing = useRef(false)
  const bridge = window.notebook
  const available = Boolean(bridge?.getDesktopNotificationPreference && bridge?.setDesktopNotificationPreference)

  useEffect(() => {
    mounted.current = true
    void bridge?.getDesktopNotificationPreference?.().then(value => {
      if (mounted.current) setEnabled(value)
    }).catch(cause => {
      if (mounted.current) setError(errorMessage(cause))
    })
    return () => { mounted.current = false }
  }, [bridge])

  async function change(value: boolean) {
    if (!bridge?.setDesktopNotificationPreference || writing.current) return
    writing.current = true
    setSaving(true); setError('')
    try {
      const confirmed = await bridge.setDesktopNotificationPreference(value)
      if (mounted.current) setEnabled(confirmed)
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause))
    } finally {
      writing.current = false
      if (mounted.current) setSaving(false)
    }
  }

  return <div className="notification-preference">
    <label className="check-label">
      <input type="checkbox" checked={enabled === true} disabled={!available || enabled === null || saving}
        onChange={event => void change(event.target.checked)} />桌面通知
    </label>
    <small className="muted">{!available ? '仅在桌面应用中可用。' : saving ? '正在保存偏好…' : '开启后，任务结束时可收到系统提示。'}</small>
    {error && <small role="alert" className="notification-error">{error}</small>}
  </div>
}

function SuggestionInterruptionCounters({ notebookId }: { notebookId?: string }) {
  const [state, setState] = useState<{ enabled: boolean; counters: { totals: { dismissed: number; snoozed: number; interruptions: number }; week: { interruptions: number } } } | null>(null)
  useEffect(() => {
    if (!notebookId) { setState(null); return }
    const now = Date.now()
    const offset = -new Date().getTimezoneOffset()
    const day = new Date(now + offset * 60_000).toISOString().slice(0, 10)
    let alive = true
    // A read-only view: no session id, so observing the counter never claims a
    // suggestion and never counts as an interruption itself.
    void request<{ enabled: boolean; counters: { totals: { dismissed: number; snoozed: number; interruptions: number }; week: { interruptions: number } } }>(
      'GET', `/api/notebooks/${notebookId}/suggestions?day=${day}&tz_offset_minutes=${offset}`)
      .then(value => { if (alive) setState(value) })
      .catch(() => { if (alive) setState(null) })
    return () => { alive = false }
  }, [notebookId])
  if (!state) return null
  return <p className="notification-meta" data-suggestion-interruptions={state.counters.week.interruptions}>
    学习建议{state.enabled ? '已开启' : '默认关闭'} · 本周打扰 {state.counters.week.interruptions} 次 · 累计忽略 {state.counters.totals.dismissed} 条
  </p>
}

export function JobNotifications({ feed, notebooks, onOpen }: {
  feed: JobNotificationFeed
  notebooks: Notebook[]
  onOpen: (notification: JobNotification) => void
}) {
  const { data, loaded, error, pending, refresh, markRead } = feed
  useEffect(() => { void refresh() }, [refresh])
  const notebookNames = new Map(notebooks.map(item => [item.id, item.name]))
  const counterNotebook = data.notifications.find(item => item.notebook_id)?.notebook_id ?? notebooks[0]?.id
  return <section className="notification-inbox" aria-label="任务通知列表">
    <DesktopNotificationPreference />
    <SuggestionInterruptionCounters notebookId={counterNotebook} />
    {error && <p role="alert" className="notification-error">{error} <button type="button" className="text-button" onClick={() => void refresh()}>重新读取</button></p>}
    {!loaded && !error && <p role="status">正在读取任务通知…</p>}
    {loaded && !data.notifications.length && <p className="muted">暂无通知。任务结束后会在这里留下记录。</p>}
    <ul className="notification-list">
      {data.notifications.map(notification => {
        const unread = notification.read_at === null
        const artifact = notificationArtifact(notification)
        const Icon = notification.status === 'completed' ? CheckCircle2 : notification.status === 'failed' ? AlertCircle : CircleX
        const notebook = notification.notebook_id ? notebookNames.get(notification.notebook_id) : undefined
        const time = new Date(notification.updated_at)
        return <li key={notification.job_id} className="notification-row" data-job-id={notification.job_id} data-unread={unread}>
          <div className="notification-row-header">
            <Icon className={`notification-icon ${notification.status}`} size={17} aria-hidden="true" />
            <strong>{jobName(notification)}</strong>
            <span className="notification-status">{statusNames[notification.status]}</span>
            {unread && <span className="notification-unread">未读</span>}
          </div>
          <p className="notification-meta">{notebook && <span>{notebook}</span>}
            {!Number.isNaN(time.valueOf()) && <time dateTime={notification.updated_at}>{time.toLocaleString('zh-CN')}</time>}
          </p>
          {notification.error && <p className="notification-reason">{notification.error}</p>}
          <div className="notification-actions">
            <button type="button" className="button secondary" onClick={() => onOpen(notification)}>{artifact ? '查看作品' : '查看任务'}</button>
            {unread && <button type="button" className="text-button" disabled={pending.has(notification.job_id)}
              onClick={() => markRead(notification.job_id)}>{pending.has(notification.job_id) ? '正在标记…' : '标为已读'}</button>}
          </div>
        </li>
      })}
    </ul>
  </section>
}
