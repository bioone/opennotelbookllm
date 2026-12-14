// R3-T10. A local fixture proves the evaluator, never real model quality.
// See compare-products.md for authorization, receipt versions and exit codes.
import { mkdir, open } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { summarize } from './baseline/grade.mjs'
import { binaryDigest, makeReceipt, providerConfig } from './baseline/receipt.mjs'

const { values } = parseArgs({ options: {
  fixture: { type: 'boolean' }, out: { type: 'string' }, limit: { type: 'string' },
} })
const limit = values.limit === undefined ? undefined : Number(values.limit)
if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error('--limit must be a positive integer')

const config = providerConfig(process.env, values.fixture)
const { receipt, cases, planned } = await makeReceipt(config, limit)
const root = fileURLToPath(new URL('../../', import.meta.url))
const out = path.resolve(values.out || path.join(root, 'test-output', `r3-model-baseline-${Date.now()}.json`))
await mkdir(path.dirname(out), { recursive: true })
// Never replace historical receipts. Fail before making calls if the path is taken.
const output = await open(out, 'wx')

async function run() {
  if (config.blocked) return
  const { startCore, binary } = await import('../fixtures.mjs')
  const { evaluateCase } = await import('./baseline/scenario.mjs')
  receipt.core_sha256 = await binaryDigest(binary)
  for (let index = 0; index < planned; index++) {
    const entry = receipt.cases[index]
    try {
      await evaluateCase(startCore, config, cases[index], cases, entry)
    } catch (error) {
      entry.status = 'failed'
      entry.checks.failure = config.key ? error.message.replaceAll(config.key, '[redacted]') : error.message
    }
  }
  receipt.status = receipt.cases.some(row => row.status === 'failed') ? 'failed'
    : planned < cases.length ? 'partial' : 'passed'
}

try {
  await run()
} catch (error) {
  receipt.status = 'failed'
  receipt.not_run.push('Evaluation setup failed: ' + error.message)
} finally {
  receipt.summary = summarize(receipt.cases)
  try { await output.writeFile(JSON.stringify(receipt, null, 2) + '\n') } finally { await output.close() }
}
const status = receipt.status === 'not_run' ? 'NOT RUN real-model baseline' : `${receipt.mode} baseline: ${receipt.status}`
console.log(`${status}, ${receipt.summary.scored} scored. Receipt: ${path.relative(root, out)}`)
process.exitCode = { passed: 0, failed: 1, not_run: 2, partial: 3 }[receipt.status]
