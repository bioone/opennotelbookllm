import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'
import type { JobNotification, JobNotificationsResponse } from './types'

const empty: JobNotificationsResponse = { notifications: [], unread_count: 0 }

export function notificationArtifact(notification: JobNotification) {
  if (notification.status !== 'completed' || !notification.notebook_id
    || !notification.result?.artifact_id || !notification.result.revision_id) return null
  return {
    notebookId: notification.notebook_id,
    artifactId: notification.result.artifact_id,
    revisionId: notification.result.revision_id,
  }
}

export function useJobNotifications(enabled: boolean) {
  const [data, setData] = useState<JobNotificationsResponse>(empty)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const generation = useRef(0)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const reading = useRef<{ generation: number; work: Promise<void> } | null>(null)
  const writing = useRef(new Map<string, number>())

  // Serialize reads with write acknowledgments. A poll based on the old
  // server state must not undo an acknowledged read action.
  const enqueue = useCallback((action: () => Promise<void>) => {
    const work = queue.current.then(action)
    queue.current = work.catch(() => {})
    return work
  }, [])

  const refresh = useCallback((): Promise<void> => {
    if (!enabled) return Promise.resolve()
    const epoch = generation.current
    const existing = reading.current
    if (existing?.generation === epoch) return existing.work
    const work = enqueue(async () => {
      if (epoch !== generation.current) return
      try {
        const result = await request<JobNotificationsResponse>('GET', '/api/jobs/notifications')
        if (epoch !== generation.current) return
        setData(result)
        setLoaded(true)
        setError('')
      } catch (cause) {
        if (epoch === generation.current) setError(errorMessage(cause))
      }
    }).finally(() => {
      if (reading.current?.generation === epoch) reading.current = null
    })
    reading.current = { generation: epoch, work }
    return work
  }, [enabled, enqueue])

  useEffect(() => {
    generation.current++
    writing.current.clear()
    setPending(new Set())
    if (!enabled) {
      setData(empty); setLoaded(false); setError('')
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      await refresh()
      if (!stopped) timer = setTimeout(() => void poll(), 2500)
    }
    void poll()
    return () => {
      stopped = true
      generation.current++
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [enabled, refresh])

  const markRead = useCallback((jobId: string) => {
    if (!enabled || writing.current.has(jobId)) return
    const epoch = generation.current
    let acknowledged = false
    writing.current.set(jobId, epoch)
    setPending(current => new Set([...current, jobId]))
    void enqueue(async () => {
      if (epoch !== generation.current) return
      try {
        const reply = await request<{ ok: true }>('POST', `/api/jobs/${jobId}/notification/read`, {})
        if (!reply.ok) throw new Error('未能确认任务通知已读。')
        if (epoch !== generation.current) return
        acknowledged = true
        setData(current => {
          if (!current.notifications.some(item => item.job_id === jobId && item.read_at === null)) return current
          return {
            unread_count: Math.max(0, current.unread_count - 1),
            notifications: current.notifications.map(item =>
              item.job_id === jobId ? { ...item, read_at: new Date().toISOString() } : item),
          }
        })
        setError('')
      } catch (cause) {
        if (epoch === generation.current) setError(errorMessage(cause))
      }
    }).finally(() => {
      if (writing.current.get(jobId) === epoch) writing.current.delete(jobId)
      if (epoch !== generation.current) return
      setPending(current => new Set([...current].filter(id => id !== jobId)))
      if (acknowledged) void refresh()
    })
  }, [enabled, enqueue, refresh])

  return { data, loaded, error, pending, refresh, markRead }
}

export type JobNotificationFeed = ReturnType<typeof useJobNotifications>
