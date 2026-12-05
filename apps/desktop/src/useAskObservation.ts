import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { errorMessage } from './api'
import { liveEvents } from './live-events'

type Receipt = { id: string; status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed' }
type Update<T> =
  | { type: 'status' | 'complete' | 'cancelled' | 'failed'; receipt: T }
  | { type: 'error'; message: string }
export const askPending = (value: Receipt | null) => value?.status === 'queued' || value?.status === 'running'

export function useAskObservation<T extends Receipt>(id: string | undefined, update: Dispatch<SetStateAction<T | null>>) {
  const [warning, setWarning] = useState('')
  useEffect(() => {
    setWarning('')
    if (!id) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const connect = async () => {
      try {
        for await (const event of liveEvents<Update<T>>('GET', `/api/search/ask/${id}/events`, undefined, controller.signal)) {
          if (event.type === 'error') throw new Error(event.message)
          const next = event.receipt
          if (next.id !== id) throw new Error('研究收据不匹配。')
          update(current => current?.id === id && askPending(current) ? next : current)
          setWarning('')
          if (!askPending(next)) return
        }
        throw new Error('尚未收到最终状态。')
      } catch (error) {
        if (controller.signal.aborted) return
        setWarning(`研究状态连接已断开，正在重新读取同一研究：${errorMessage(error)}`)
        timer = setTimeout(connect, 800)
      }
    }
    void connect()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, update])
  return warning
}
