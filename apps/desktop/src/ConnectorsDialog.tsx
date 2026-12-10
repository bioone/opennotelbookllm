import { useEffect, useState } from 'react'
import { errorMessage, request } from './api'
import type { Notebook } from './types'

type Connector = {
  id: string; name: string; notebook_ids: string[]; created_at: string
  last_used_at: string | null; revoked_at: string | null; audit_count: number
}
type AuditEntry = {
  id: string; tool: string; arguments_digest: string
  summary: { notebook_id?: string; source_id?: string; query?: string }
  outcome: string; reason: string | null; result_bytes: number; created_at: string
}
const outcomeLabel: Record<string, string> = { ok: '已放行', refused: '已拒绝', error: '读取出错' }

/**
 * G39: register an external read-only client with a minimal notebook scope.
 * The secret is shown once, the audit shows what each call did without copying
 * the content it read, and 撤销 takes effect on the next call.
 */
export function ConnectorsDialog({ notebooks }: { notebooks: Notebook[] }) {
  const [connectors, setConnectors] = useState<Connector[] | null>(null)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<string[]>([])
  const [created, setCreated] = useState<{ connector: Connector; token: string } | null>(null)
  const [selected, setSelected] = useState('')
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function load() {
    try { setConnectors(await request<Connector[]>('GET', '/api/connectors')) }
    catch (cause) { setError(errorMessage(cause)) }
  }
  useEffect(() => { void load() }, [])

  async function create() {
    if (busy || !name.trim() || scope.length === 0) return
    setBusy(true); setError('')
    try {
      const result = await request<{ connector: Connector; token: string }>('POST', '/api/connectors', { name: name.trim(), notebook_ids: scope })
      setCreated({ connector: result.connector, token: result.token })
      setSelected(result.connector.id)
      setName(''); setScope([])
      await load()
      await showAudit(result.connector.id)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  async function showAudit(id: string) {
    setSelected(id); setError('')
    try {
      const detail = await request<{ connector: Connector; audit: AuditEntry[] }>('GET', `/api/connectors/${id}`)
      setAudit(detail.audit)
    } catch (cause) { setError(errorMessage(cause)) }
  }
  async function revoke(id: string) {
    if (busy) return
    setBusy(true); setError('')
    try {
      await request('DELETE', `/api/connectors/${id}`)
      await load()
      if (selected === id) await showAudit(id)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  return <section className="connectors" aria-label="连接应用与权限">
    <p className="form-hint">外部只读工具通过 MCP 连接；每个连接只被授权读取选定的笔记本，撤销后下一次调用就会被拒绝。令牌只在创建时显示一次。</p>
    <fieldset className="library-search-scope" disabled={busy}>
      <legend>登记新连接</legend>
      <label>连接名称<input aria-label="连接名称" maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
      <div className="library-notebook-choices">{notebooks.map(book => <label className="check-label" key={book.id}>
        <input type="checkbox" checked={scope.includes(book.id)} onChange={event => setScope(event.target.checked ? [...scope, book.id] : scope.filter(id => id !== book.id))} />{book.name}
      </label>)}</div>
      <button type="button" className="button primary" disabled={busy || !name.trim() || scope.length === 0} onClick={() => void create()}>创建连接</button>
    </fieldset>
    {created && <div className="connector-token" data-testid="connector-created" data-connector-id={created.connector.id}>
      <p><strong>令牌（只显示这一次）</strong></p>
      <code data-testid="connector-token">{created.token}</code>
      <p className="form-hint">客户端配置：命令 <code>open-notebook-core --mcp --data-dir &lt;工作区目录&gt; --connector {created.connector.id}</code>，环境变量 <code>ON_CONNECTOR_TOKEN</code> 填这个令牌。</p>
      <button type="button" className="button secondary" onClick={() => setCreated(null)}>我已保存令牌</button>
    </div>}
    {error && <p className="error-box" role="alert">{error}</p>}
    {connectors === null && <p role="status">正在读取连接…</p>}
    {connectors?.length === 0 && <p className="muted small-text">还没有连接应用。</p>}
    {!!connectors?.length && <ul className="connector-list" aria-label="连接列表">
      {connectors.map(connector => <li key={connector.id} className={connector.revoked_at ? 'revoked' : ''}>
        <div>
          <strong>{connector.name}</strong>
          {connector.revoked_at ? <span className="connector-badge" data-testid="connector-revoked">已撤销</span> : <span className="connector-badge ok">有效</span>}
          <small>{connector.notebook_ids.map(id => notebooks.find(book => book.id === id)?.name ?? id).join('、')} · 审计 {connector.audit_count} 次{connector.last_used_at ? ` · 最近调用 ${connector.last_used_at}` : ''}</small>
        </div>
        <div className="artifact-actions">
          <button type="button" className="text-button" disabled={busy} onClick={() => void showAudit(connector.id)}>查看审计</button>
          {!connector.revoked_at && <button type="button" className="text-button danger" disabled={busy} onClick={() => void revoke(connector.id)}>撤销连接</button>}
        </div>
        {selected === connector.id && <div className="connector-audit" aria-label={`${connector.name} 的审计`}>
          <div className="artifact-actions"><button type="button" className="text-button" disabled={busy} onClick={() => void showAudit(connector.id)}>刷新审计</button></div>
          {audit.length === 0 && <p className="muted small-text">这个连接还没有调用记录。</p>}
          {!!audit.length && <ul>{audit.map(entry => <li key={entry.id}>
            <strong>{entry.tool}</strong> <span data-outcome={entry.outcome}>{outcomeLabel[entry.outcome] ?? entry.outcome}</span>
            <small>{entry.created_at}{entry.summary.notebook_id ? ` · 笔记本 ${notebooks.find(book => book.id === entry.summary.notebook_id)?.name ?? entry.summary.notebook_id}` : ''}{entry.summary.query ? ` · 查询「${entry.summary.query}」` : ''}{entry.summary.source_id ? ` · 资料 ${entry.summary.source_id.slice(0, 8)}` : ''} · 返回 ${entry.result_bytes} 字节</small>
            {entry.reason && <small className="connector-reason">{entry.reason}</small>}
          </li>)}</ul>}
        </div>}
      </li>)}
    </ul>}
  </section>
}
