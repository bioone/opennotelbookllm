import { useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'
import { isPendingJob } from './job-status'
import type { Job } from './types'
import './task-usage.css'

type Dispatch = {
  step_key: string; capability: 'chat' | 'search' | 'vision' | 'image' | 'video' | 'speech'; model: string | null
  input_characters: number | null
  status: 'pending' | 'completed' | 'failed' | 'unknown_remote'
  usage_source: 'provider' | 'estimated' | 'mixed' | 'unknown' | 'not_applicable'
  input_tokens: number | null; output_tokens: number | null
  window_tokens: number | null; window_source: 'configured' | 'default' | null
  output_limit: number | null
}
type Summary = {
  request_count: number; request_limit: number | null; unknown_requests: number
  reserved_requests?: number
  chat_requests: number; search_requests: number; estimated: boolean
  vision_requests: number; image_requests: number; video_requests: number; speech_requests: number
  input_characters: number | null
  input_tokens: number | null; output_tokens: number | null; requests: Dispatch[]
}

const states = { pending: '等待响应', completed: '已响应', failed: '请求失败', unknown_remote: '远端状态未知' }
const sources = { provider: '服务返回', estimated: '按字节估算', mixed: '含估算', unknown: '用量未知', not_applicable: '不适用' }
const capabilities = {
  chat: '模型', search: '联网搜索', vision: '视觉识别', image: '图片生成', video: '视频生成', speech: '语音合成',
}

function breakdown(usage: Summary) {
  return (Object.keys(capabilities) as Dispatch['capability'][])
    .filter(key => usage[`${key}_requests`] > 0)
    .map(key => `${capabilities[key]} ${usage[`${key}_requests`]}`).join(' · ')
}

function Tokens({ usage }: { usage: Summary }) {
  const tokens = usage.chat_requests + usage.vision_requests + usage.image_requests + usage.video_requests
  return <>
    {!!usage.reserved_requests && <span className="task-usage-note">另有 {usage.reserved_requests} 次语音请求已预留，尚未发出。</span>}
    {tokens > 0 && <span className="task-usage-note">
      输入 {usage.input_tokens ?? '未知'} · 输出 {usage.output_tokens ?? '未知'} token
      {usage.estimated && '（含 UTF-8 字节估算）'}
    </span>}
    {usage.speech_requests > 0 && <span className="task-usage-note">语音输入 {usage.input_characters ?? '未知'} 字符</span>}
    {usage.unknown_requests > 0 && <span className="task-usage-note">{usage.unknown_requests} 次请求的用量未确认，仅列已知部分。</span>}
  </>
}

// The library and an open task can show the same notebook limit. Publish a
// successful save to both, invalidating any read taken before the write.
const changes = new Set<(path: string, summary: Summary) => void>()
function useUsage(path: string, revision: string | Job) {
  const [usage, setUsage] = useState<Summary>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const epoch = useRef(0)
  useEffect(() => {
    const apply = (key: string, summary: Summary) => {
      if (key === path) { epoch.current++; setUsage(summary); setError('') }
    }
    changes.add(apply)
    return () => { changes.delete(apply) }
  }, [path])
  useEffect(() => {
    const current = ++epoch.current
    void request<Summary>('GET', path).then(result => {
      if (current !== epoch.current) return
      setUsage(result)
      setError('')
    }).catch(cause => {
      if (current === epoch.current) setError(errorMessage(cause))
    })
    return () => { epoch.current++ }
  }, [path, revision, retry])
  return {
    usage, error, reload: () => setRetry(count => count + 1),
    publish: (next: Summary) => { for (const apply of changes) apply(path, next) },
  }
}

function LimitEditor({ notebookId, revision = '' }: { notebookId: string; revision?: string | Job }) {
  const path = `/api/notebooks/${notebookId}/usage`
  const { usage, error, reload, publish } = useUsage(path, revision)
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  const field = draft ?? String(usage?.request_limit ?? '')
  async function save() {
    if (field && (!/^\d+$/.test(field) || Number(field) > 1000000)) {
      setFailure('请输入 0 到 1000000 的整数，或清空上限。')
      return
    }
    setSaving(true)
    setNotice('')
    setFailure('')
    try {
      const updated = await request<Summary>('PATCH', path, { request_limit: field === '' ? null : Number(field) })
      publish(updated)
      setDraft(null)
      setNotice(updated.request_limit === null ? '已解除请求上限' : '已保存请求上限')
    } catch (cause) {
      setFailure(errorMessage(cause))
    } finally { setSaving(false) }
  }
  return <details className="task-usage-limit" onToggle={event => { if (event.currentTarget.open) reload() }}>
    <summary>本笔记本累计请求 {usage ? `${usage.request_count} / ${usage.request_limit ?? '不限'}` : error ? '· 读取失败' : '· 读取中'}
      {usage && usage.request_limit !== null && usage.request_count >= usage.request_limit && ' · 已达上限'}
      {usage && usage.request_limit !== null && usage.request_count < usage.request_limit &&
        usage.request_count + (usage.reserved_requests ?? 0) >= usage.request_limit && ' · 剩余额度已预留'}
    </summary>
    {error && <div role="alert">{error} <button type="button" onClick={reload} className="text-button">重新读取</button></div>}
    {usage && <>
      {usage.request_count > 0 && <span className="task-usage-note">{breakdown(usage)}</span>}
      <Tokens usage={usage} />
      <div className="task-usage-controls">
        <label>累计请求上限
          <input type="text" inputMode="numeric" value={field} disabled={saving} placeholder="不限"
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void save() } }}
            onChange={event => { setDraft(event.target.value); setNotice(''); setFailure('') }} />
        </label>
        <button className="button secondary" type="button" disabled={saving || draft === null}
          onClick={() => void save()}>{saving ? '保存中' : '保存上限'}</button>
      </div>
      <span className="task-usage-note">深研和工作室任务共用额度。每次外部请求计一次，失败或取消前已发出的请求也计入。填 0 暂停新请求，留空解除限制。</span>
      {notice && <span role="status">{notice}</span>}
      {failure && <span role="alert">{failure}</span>}
    </>}
  </details>
}

export function NotebookUsageLimit({ notebookId, revision }: { notebookId: string; revision?: string }) {
  return <LimitEditor key={notebookId} notebookId={notebookId} revision={revision} />
}
export const NotebookResearchLimit = NotebookUsageLimit

export function TaskUsage({ job }: { job: Job }) {
  // A dispatch can finish before its enclosing step changes phase. Follow the
  // task center's polling cadence while live, then keep the terminal snapshot.
  const revision = isPendingJob(job) ? job : `${job.updated_at}:${job.status}:${job.last_event_id}`
  const { usage, error, reload } = useUsage(`/api/jobs/${job.id}/usage`, revision)
  if (!job.notebook_id) return null
  return <section className="task-usage" aria-label="任务用量">
    {error && <div role="alert">{error} <button type="button" onClick={reload} className="text-button">重新读取</button></div>}
    {usage && <>
      <strong>本次请求 {usage.request_count}{usage.request_limit != null && ` / ${usage.request_limit}`}
        {usage.request_count > 0 && ` · ${breakdown(usage)}`}</strong>
      <Tokens usage={usage} />
      <span className="task-usage-note">费用未知，请以服务商账单为准。</span>
      {usage.requests.length > 0 && <details>
        <summary>请求明细</summary>
        {usage.requests.map(row => <div className="task-usage-entry" key={row.step_key}>
          {capabilities[row.capability]}{row.model && ` · ${row.model}`} · {states[row.status]}
          {row.capability === 'speech' && <span className="task-usage-note">语音输入 {row.input_characters ?? '未知'} 字符</span>}
          {row.capability !== 'search' && row.capability !== 'speech' && <span className="task-usage-note">
            输入 {row.input_tokens ?? '未知'} · 输出 {row.output_tokens ?? '未知'} token · {sources[row.usage_source]}
            {row.window_tokens != null && ` · ${row.window_source === 'configured' ? '配置' : '默认'}窗口 ${row.window_tokens}`}
            {row.output_limit != null && ` · 输出上限 ${row.output_limit}`}
          </span>}
        </div>)}
      </details>}
    </>}
    <LimitEditor notebookId={job.notebook_id} revision={revision} />
  </section>
}
