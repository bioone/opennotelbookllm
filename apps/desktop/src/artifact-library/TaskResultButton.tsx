import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../api'
import { jobName } from '../job-status'
import type { Job } from '../types'
import { studioResult } from './task-results'
import type { TaskLink } from './catalog'

export function TaskResultButton({ job, onOpen }: { job: Job; onOpen: (link: TaskLink) => void }) {
  const [checking, setChecking] = useState(false)
  const [changed, setChanged] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  async function open() {
    setChecking(true)
    setError('')
    try {
      const result = await studioResult(job)
      if (!alive.current) return
      if (result.changed && !changed) setChanged(true)
      else onOpen(result.link)
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause))
    } finally {
      if (alive.current) setChecking(false)
    }
  }
  return <div>
    {changed && <p role="status">成果已更新，当前版本与任务保存的版本不同。</p>}
    {error && <p role="alert" className="task-center-error">{error}</p>}
    <button type="button" className="button primary" disabled={checking} onClick={() => void open()}>
      {checking ? '正在核对版本…' : changed ? '打开当前版本' : `打开${jobName(job)}`}
    </button>
  </div>
}
