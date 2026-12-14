import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

export const elapsed = start => Number((performance.now() - start).toFixed(3))
const run = promisify(execFile)

export async function digest(file) {
  const hash = createHash('sha256')
  for await (const part of createReadStream(file)) hash.update(part)
  return hash.digest('hex')
}

export async function coreRss(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'win32') {
      const result = await run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`,
      ], { windowsHide: true, timeout: 5000 })
      return Number(result.stdout.trim()) || null
    }
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/status`, 'utf8')
      return Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]) * 1024 || null
    }
    return Number((await run('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 5000 })).stdout.trim()) * 1024 || null
  } catch { return null }
}

export function summary(rows) {
  const sorted = rows.map(row => row.http_ms).sort((a, b) => a - b)
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1]
  return { n: sorted.length, p50_ms: rank(0.50), p95_ms: rank(0.95), max_ms: sorted.at(-1) }
}

// Compare identical grouped pages including ties and score bits. The no-model
// hybrid path exhaustively ranks the same scope on the authoritative records.
export async function exhaustiveParity(core, body, indexed) {
  const started = performance.now()
  const exhaustive = await core.request('POST', '/api/search', { ...body, mode: 'hybrid' })
  const http_ms = elapsed(started)
  assert.equal(exhaustive.mode, 'text_fallback_no_embedding_model')
  for (const field of ['results', 'total_count', 'next_offset']) {
    assert.deepEqual(indexed[field], exhaustive[field], `postings / exhaustive mismatch: ${field}, ${body.query}`)
  }
  return { http_ms, rows_read: exhaustive.receipt.rows_read }
}

export function proposal(stats) {
  return {
    proposed_p95_ms: 250,
    observed_p95_ms: stats.p95_ms,
    samples: stats.n,
    exceeded: stats.p95_ms > 250,
    // Even a good single sample says nothing about the population tail.
    provisional: stats.n < 20,
  }
}
