import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { errorMessage, request } from './api'
import type { DigestRecord, Job, OutboundAudit, OutboundCallOutcome, OutboundGrant, OutboundTool } from './types'

// phase-3 task-r3-ext. Two extension surfaces the audit left backend-only:
// G39/T26 outbound tools (grant / preview / execute / audit / revoke against
// the core's in-process mock executor) and G40/P1 #5 digest (start the local
// notebook digest and read the stored publication back). Both entries are
// wired from App.tsx; the server stays the authority on declarations, grants
// and schema.
const toolSchemas: Record<string, { action: 'read' | 'write'; fields: { name: string; label: string }[] }> = {
  'lookup.read': { action: 'read', fields: [{ name: 'query', label: '查询词' }] },
  'record.write': { action: 'write', fields: [{ name: 'title', label: '标题' }, { name: 'value', label: '内容' }] },
}

const actionLabel: Record<string, string> = { read: '读取', write: '写入', write_preview: '写入预览' }
const auditStatusLabel: Record<string, string> = {
  ok: '已执行', preview: '仅预览', refused: '已拒绝', invalid: '参数被拒', unknown_write: '结果未知（未自动重试）',
}

function capabilityLabel(kind: string): string {
  return kind === 'write' ? '写入' : '读取'
}

function outcomeLabel(outcome: OutboundCallOutcome): string {
  if (outcome.action === 'write_preview' || outcome.status === 'preview') return '仅生成修改预览，未执行'
  if (outcome.status === 'ok' && outcome.action === 'write') return '写入完成'
  if (outcome.status === 'ok') return '读取完成'
  if (outcome.status === 'unknown_write') return '远端结果未知，未自动重试'
  return outcome.status
}

export function OutboundTools({ notebookId, onChanged }: { notebookId: string; onChanged?: () => void }) {
  const [tools, setTools] = useState<OutboundTool[] | null>(null)
  const [grants, setGrants] = useState<OutboundGrant[]>([])
  const [audit, setAudit] = useState<OutboundAudit>({ executions: 0, rows: [] })
  const [args, setArgs] = useState<Record<string, Record<string, string>>>({})
  const [outcomes, setOutcomes] = useState<Record<string, OutboundCallOutcome>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    const [declared, grantList, calls] = await Promise.all([
      request<{ tools: OutboundTool[] }>('GET', '/api/outbound-tools'),
      request<OutboundGrant[]>('GET', `/api/notebooks/${notebookId}/outbound-tools/grants`),
      request<OutboundAudit>('GET', `/api/notebooks/${notebookId}/outbound-tools/audit`),
    ])
    setTools(declared.tools)
    setGrants(grantList)
    setAudit(calls)
  }, [notebookId])

  useEffect(() => {
    refresh().catch(cause => setError(errorMessage(cause)))
  }, [refresh])

  function fieldValue(tool: string, field: string): string {
    return args[tool]?.[field] ?? ''
  }

  function setField(tool: string, field: string, value: string) {
    setArgs(current => ({ ...current, [tool]: { ...current[tool], [field]: value } }))
  }

  async function grant(tool: OutboundTool) {
    if (busy) return
    setBusy(true); setError('')
    try {
      await request('POST', `/api/notebooks/${notebookId}/outbound-tools/grants`, { tool: tool.tool, action: tool.kind === 'write' ? 'write' : 'read' })
      await refresh()
      onChanged?.()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function revoke(grantId: string) {
    if (busy) return
    setBusy(true); setError('')
    try {
      await request('DELETE', `/api/outbound-tools/grants/${grantId}`, {})
      await refresh()
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy(false) }
  }

  async function call(tool: OutboundTool, action: 'read' | 'write_preview' | 'write') {
    if (busy) return
    setBusy(true); setError('')
    try {
      const payload: Record<string, string> = {}
      for (const field of toolSchemas[tool.tool]?.fields ?? []) payload[field.name] = fieldValue(tool.tool, field.name).trim()
      const outcome = await request<OutboundCallOutcome>('POST', `/api/notebooks/${notebookId}/outbound-tools/call`, {
        tool: tool.tool, action, args: payload,
      })
      setOutcomes(current => ({ ...current, [tool.tool]: outcome }))
    } catch (cause) { setError(errorMessage(cause)) } finally {
      // A refused or invalid call is audited on the server too; the list has to
      // reload even when the request itself rejected.
      await refresh().catch(() => {})
      setBusy(false)
    }
  }

  return <div className="outbound-tools">
    {error && <p className="task-center-error" role="alert" data-testid="outbound-error">{error}</p>}
    {tools === null ? <p role="status">正在读取声明的外部工具…</p> : <section aria-label="声明的外部工具" className="outbound-tool-list">
      {tools.map(tool => {
        const schema = toolSchemas[tool.tool]
        return <article key={tool.tool} data-tool={tool.tool} className="outbound-tool">
          <h4>{tool.tool}</h4>
          <p className="form-hint">能力：{capabilityLabel(tool.kind)} · 参数：{schema ? schema.fields.map(field => field.label).join('、') : '未在此面板声明'}</p>
          <div className="artifact-actions">
            <button type="button" className="button secondary" disabled={busy} onClick={() => void grant(tool)} aria-label={`授权 ${tool.tool}`}>授权</button>
          </div>
          {schema ? <>
            {schema.fields.map(field => <label key={field.name}>{field.label}
              <input aria-label={`${tool.tool} 参数 ${field.label}`} value={fieldValue(tool.tool, field.name)} disabled={busy}
                onChange={event => setField(tool.tool, field.name, event.target.value)} />
            </label>)}
            <div className="artifact-actions">
              {schema.action === 'read'
                ? <button type="button" className="button primary" disabled={busy} onClick={() => void call(tool, 'read')} aria-label={`调用 ${tool.tool}`}>调用</button>
                : <>
                  <button type="button" className="button secondary" disabled={busy} onClick={() => void call(tool, 'write_preview')} aria-label={`预览 ${tool.tool}`}>预览写入</button>
                  <button type="button" className="button primary" disabled={busy} onClick={() => void call(tool, 'write')} aria-label={`执行 ${tool.tool}`}>执行写入</button>
                </>}
            </div>
            {outcomes[tool.tool] && <p role="status" data-testid={`outbound-outcome-${tool.tool}`} className="outbound-outcome">
              {outcomeLabel(outcomes[tool.tool])}：{JSON.stringify(outcomes[tool.tool].result)}
            </p>}
          </> : <p className="form-hint">此面板没有该工具的调用表单；授权仍会经过核心校验。</p>}
        </article>
      })}
    </section>}
    <section aria-label="已授权工具" className="outbound-grants">
      <h4>已授权工具</h4>
      {!grants.length ? <p className="form-hint">还没有授权。没有授权时调用会被拒绝，且不会执行。</p>
        : <ul>{grants.map(grantItem => <li key={grantItem.id} data-grant-id={grantItem.id} data-revoked={grantItem.revoked_at ? 'true' : 'false'}>
          <span>{grantItem.tool} · {actionLabel[grantItem.action] ?? grantItem.action}{grantItem.revoked_at ? ' · 已撤销' : ''}</span>
          {!grantItem.revoked_at && <button type="button" className="text-button small-text" disabled={busy}
            onClick={() => void revoke(grantItem.id)} aria-label="撤销">撤销</button>}
        </li>)}</ul>}
    </section>
    <section aria-label="调用审计" className="outbound-audit">
      <h4>调用审计</h4>
      <p data-testid="outbound-executions" data-executions={audit.executions}>已实际执行 {audit.executions} 次（预览与被拒绝不计入）</p>
      {!audit.rows.length ? <p className="form-hint">还没有调用记录。</p>
        : <ul>{audit.rows.map(row => <li key={row.id} data-status={row.status}>
          {row.tool} · {actionLabel[row.action] ?? row.action} · {auditStatusLabel[row.status] ?? row.status} · {row.detail}
        </li>)}</ul>}
    </section>
  </div>
}

export function DigestPanel({ notebookId }: { notebookId: string }) {
  const [latest, setLatest] = useState<DigestRecord | null | undefined>(undefined)
  const [job, setJob] = useState<Job | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const load = useCallback(async () => {
    try {
      const data = await request<{ digest: DigestRecord | null }>('GET', `/api/notebooks/${notebookId}/digest`)
      if (mounted.current) setLatest(data.digest)
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause))
    }
  }, [notebookId])

  useEffect(() => { void load() }, [load])

  async function generate() {
    setBusy(true); setError('')
    try {
      const receipt = await request<Job>('POST', `/api/notebooks/${notebookId}/digest-job`, {})
      if (mounted.current) setJob(receipt)
      let current = receipt
      for (let attempt = 0; attempt < 240 && ['queued', 'running', 'scheduled'].includes(current.status); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 250))
        if (!mounted.current) return
        current = await request<Job>('GET', `/api/jobs/${receipt.id}`)
        if (mounted.current) setJob(current)
      }
      if (current.status === 'completed') await load()
      else if (mounted.current) setError(current.error || `资料清单任务未完成（${current.status}）。`)
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return <div className="digest-panel">
    <div className="artifact-actions">
      <button type="button" className="button primary" disabled={busy} onClick={() => void generate()} aria-label="生成资料清单">
        {busy ? <Loader2 size={14} className="spin" /> : null}生成资料清单
      </button>
      <button type="button" className="button secondary" disabled={busy} onClick={() => void load()} aria-label="刷新最新结果">刷新最新结果</button>
    </div>
    <p className="form-hint">清单在本机从已解析的片段统计；生成不会发送资料。</p>
    {job && <p role="status" data-testid="digest-job-status">任务 {job.id} · {job.status}{job.error ? ` · ${job.error}` : ''}</p>}
    {error && <p className="task-center-error" role="alert" data-testid="digest-error">{error}</p>}
    {latest === undefined ? <p role="status">正在读取最新资料清单…</p>
      : latest === null ? <p data-testid="digest-empty">尚未生成资料清单。生成一次后，这里会保留最新发布的来源与规模。</p>
        : <article data-testid="digest-latest" className="digest-latest">
          <p>发布于 {latest.published_at}</p>
          <p>清单摘要 <code>{latest.digest_hash}</code></p>
          <p>记录 <code>{latest.id}</code> · 任务 <code>{latest.job_id}</code></p>
          <p>来源 {latest.summary.source_count} 份 · 片段 {latest.summary.chunk_count} 段 · 共 {latest.summary.total_chars} 字符</p>
          <ul data-testid="digest-sources">{latest.summary.sources.map(source => <li key={source.source_id}>
            {source.title}：{source.chunk_count} 段 · {source.char_count} 字符{source.max_page ? ` · 到第 ${source.max_page} 页` : ''}
          </li>)}</ul>
        </article>}
  </div>
}
