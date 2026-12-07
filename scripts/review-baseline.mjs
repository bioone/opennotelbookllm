import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const target = process.argv[2] === '--out' && process.argv.length === 4 ? process.argv[3] : ''
if (!target) throw new Error('Usage: node scripts/review-baseline.mjs --out <new-directory>')
const out = path.resolve(target)
await mkdir(path.dirname(out), { recursive: true })
await mkdir(out) // existing receipt directories are never overwritten
const digest = data => createHash('sha256').update(data).digest('hex')
const inputs = [
  'Cargo.lock', 'package-lock.json', 'apps/desktop/electron/core-process.cjs',
  'tests/core-process.test.mjs', 'scripts/review-baseline.mjs',
].sort()
const files = []
const blocked = []
for (const filename of inputs) {
  try { files.push({ path: filename, sha256: digest(await readFile(path.join(root, filename))) }) }
  catch (err) { files.push({ path: filename, sha256: null }); blocked.push(filename + ': ' + err.code) }
}
const probe = spawnSync(process.execPath, ['-e', "require('node:sqlite').DatabaseSync"], { encoding: 'utf8' })
if (probe.status !== 0) blocked.push('node:sqlite unavailable')
const command = ['--test', '--test-reporter=tap', 'tests/core-process.test.mjs']
const result = blocked.length ? null : spawnSync(process.execPath, command, {
  cwd: root, encoding: 'utf8', timeout: 25_000, windowsHide: true,
})
const log = (result?.stdout || '') + (result?.stderr || '') + (result?.error?.message || '')
const expected = /^ok 1 - forced core shutdown waits for exit before the SQLite workspace can be removed\s*$/m
const ranOne = /^# tests 1\s*$/m.test(log) && /^# pass 1\s*$/m.test(log)
const status = blocked.length ? 'not_run' : result.status === 0 && expected.test(log) && ranOne ? 'passed' : 'failed'
await writeFile(path.join(out, 'core-process.tap'), log)
const receipt = { schema: 1, task: 'T01-A', evaluation: 'E01', platform: process.platform,
  arch: process.arch, node: process.version, recorded_at: new Date().toISOString(),
  inputs: files, input_fingerprint: blocked.length ? null : digest(JSON.stringify(files)),
  command: ['node', ...command], status, blocked, exit_code: result?.status ?? null,
  signal: result?.signal ?? null, log_sha256: digest(log), model_calls: 0,
  scope: 'core-process component, Node SQLite fixture',
}
await writeFile(path.join(out, 'receipt.tmp'), JSON.stringify(receipt, null, 2) + '\n')
await rename(path.join(out, 'receipt.tmp'), path.join(out, 'receipt.json'))
console.log(status, out)
process.exitCode = status === 'passed' ? 0 : status === 'not_run' ? 2 : 1
