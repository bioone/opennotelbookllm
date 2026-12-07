import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
const root = process.cwd()
const dir = await mkdtemp(path.join(tmpdir(), 'on-baseline-probe-'))
const driver = 'scripts/review-baseline.mjs'
const fixture = 'tests/core-process.test.mjs'
const files = [driver, fixture, 'Cargo.lock', 'package-lock.json', 'apps/desktop/electron/core-process.cjs']
try {
  for (const file of files) {
    const target = path.join(dir, file)
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(path.join(root, file), target)
  }
  async function run(name, code, status) {
    const result = spawnSync(process.execPath, [driver, '--out', name], { cwd: dir, encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, code, result.stdout + result.stderr)
    const receipt = JSON.parse(await readFile(path.join(dir, name, 'receipt.json')))
    const tap = await readFile(path.join(dir, name, 'core-process.tap'))
    assert.equal(receipt.status, status)
    assert.equal(receipt.log_sha256, createHash('sha256').update(tap).digest('hex'))
    return receipt
  }
  const pass = await run('valid', 0, 'passed')
  const source = await readFile(path.join(dir, fixture), 'utf8')
  const broken = source.replace('assert.equal(exited, true,', 'assert.equal(exited, false,')
  assert.notEqual(broken, source)
  await writeFile(path.join(dir, fixture), broken)
  const fail = await run('changed', 1, 'failed')
  assert.notEqual(pass.input_fingerprint, fail.input_fingerprint)
  await rm(path.join(dir, fixture))
  const skip = await run('missing', 2, 'not_run')
  assert.equal(skip.input_fingerprint, null)
  console.log('PASS: real assertion, failing assertion, missing prerequisite, input digest, log digest')
} finally { await rm(dir, { recursive: true, force: true }) }
