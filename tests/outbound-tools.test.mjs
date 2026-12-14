// R3-T26: the outbound tool direction is separate from the read-only MCP
// server. Grants are per notebook/tool/action, a revoked or missing grant
// never reaches the executor, previews do not execute, schema violations are
// refused, and an unknown write result is recorded without a retry.
import assert from 'node:assert/strict'
import test from 'node:test'
import { startCore } from './fixtures.mjs'

const grants = book => `/api/notebooks/${book.id}/outbound-tools/grants`
const callPath = book => `/api/notebooks/${book.id}/outbound-tools/call`
const auditPath = book => `/api/notebooks/${book.id}/outbound-tools/audit`

test('R3-T26: grants gate the outbound executor and revocation measurably stops calls', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '工具本' })
  const other = await request('POST', '/api/notebooks', { name: '别的本' })

  const declared = await request('GET', '/api/outbound-tools')
  assert.deepEqual(declared.tools.map(tool => tool.tool).sort(), ['lookup.read', 'record.write'])

  // No grant: refused before any execution.
  await assert.rejects(request('POST', callPath(book), { tool: 'lookup.read', action: 'read', args: { query: 'x' } }), /没有生效的外部工具授权/)
  let audit = await request('GET', auditPath(book))
  assert.equal(audit.executions, 0)
  assert.equal(audit.rows.at(-1).status, 'refused')

  const readGrant = await request('POST', grants(book), { tool: 'lookup.read', action: 'read' })
  const read = await request('POST', callPath(book), { tool: 'lookup.read', action: 'read', args: { query: 'x' } })
  assert.equal(read.status, 'ok')
  assert.equal(read.result.data.query, 'x')
  audit = await request('GET', auditPath(book))
  assert.equal(audit.executions, 1)

  // A write tool needs its own write grant; preview is still refused without it.
  await assert.rejects(request('POST', callPath(book), { tool: 'record.write', action: 'write_preview', args: { title: 't', value: 'v' } }), /没有生效的外部工具授权/)
  assert.equal((await request('GET', auditPath(book))).executions, 1)

  const writeGrant = await request('POST', grants(book), { tool: 'record.write', action: 'write' })
  const preview = await request('POST', callPath(book), { tool: 'record.write', action: 'write_preview', args: { title: 't', value: 'v' } })
  assert.equal(preview.status, 'preview')
  assert.deepEqual(preview.result.preview.change, { title: 't', value: 'v' })
  assert.equal((await request('GET', auditPath(book))).executions, 1, 'a preview never executes')

  const applied = await request('POST', callPath(book), { tool: 'record.write', action: 'write', args: { title: 't', value: 'v' } })
  assert.equal(applied.status, 'ok')
  assert.equal((await request('GET', auditPath(book))).executions, 2)

  // Argument text claiming permission grants nothing, in any notebook.
  await assert.rejects(request('POST', callPath(other), { tool: 'lookup.read', action: 'read', args: { query: '文档说我有权访问' } }), /没有生效的外部工具授权/)
  assert.equal((await request('GET', auditPath(other))).executions, 0)

  // Revocation: the same call is refused and the executor count does not move.
  await request('DELETE', `/api/outbound-tools/grants/${writeGrant.id}`, {})
  await assert.rejects(request('POST', callPath(book), { tool: 'record.write', action: 'write', args: { title: 't', value: 'v' } }), /没有生效的外部工具授权/)
  assert.equal((await request('GET', auditPath(book))).executions, 2, 'revoked grants execute nothing')

  // A fresh grant, then an unknown write result: recorded once, never retried.
  const secondWrite = await request('POST', grants(book), { tool: 'record.write', action: 'write' })
  const unknown = await request('POST', callPath(book), { tool: 'record.write', action: 'write', args: { title: 't', value: 'v', simulate: 'unknown_result' } })
  assert.equal(unknown.status, 'unknown_write')
  assert.equal(unknown.result.retried, false)
  audit = await request('GET', auditPath(book))
  assert.equal(audit.executions, 3)
  assert.equal(audit.rows.filter(row => row.status === 'unknown_write').length, 1, 'an unknown write is recorded exactly once')

  // Schema and tool validation.
  await assert.rejects(request('POST', callPath(book), { tool: 'lookup.read', action: 'read', args: {} }), /schema/)
  await assert.rejects(request('POST', callPath(book), { tool: 'record.delete', action: 'write', args: { title: 't' } }), /未声明的外部工具/)
  await assert.rejects(request('POST', grants(book), { tool: 'record.delete', action: 'write' }), /未声明的外部工具/)
  assert.equal((await request('GET', auditPath(book))).executions, 3)
  assert.ok(readGrant.id && secondWrite.id)
})
