// T23-A slice: the release-acceptance harness must refuse to pass on anything that
// is not an identified candidate, and the evidence it records must come from the bytes
// it was handed. These tests drive scripts/verify-windows-install.mjs as a child
// process, exactly like tests/bundle-licenses.test.mjs drives the notice checker.
//
// The full install/import/restart/uninstall run is a manual gate (it changes machine
// state and takes minutes); the cheap phases and the failure paths are pinned here.
//
//   ON_INSTALLER         the identified candidate to inspect (required for the
//                        "candidate" tests; they skip when it is absent)
//   ON_INSTALLER_SHA256  the digest that candidate is expected to have

import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { binary, root, startCore } from './fixtures.mjs'

const exec = promisify(execFile)
const harness = path.join(root, 'scripts', 'verify-windows-install.mjs')
const installer = process.env.ON_INSTALLER ? path.resolve(process.env.ON_INSTALLER) : ''

async function exists(filename) { try { await stat(filename); return true } catch { return false } }

async function sha256File(filename) {
  return createHash('sha256').update(await readFile(filename)).digest('hex')
}

async function runHarness(args, { timeout = 300_000 } = {}) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [harness, ...args], { cwd: root, windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : -1, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') }
  }
}

function checkOf(stdout) {
  return name => stdout.split(/\r?\n/).find(line => new RegExp(`^(?:PASS|FAIL|NOTE|BLOCKED) ${name}:`).test(line)) || ''
}

test('T23-A harness refuses a file that is not an NSIS package', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-junk-'))
  try {
    const junk = path.join(area, 'Open Notebook Rust Setup 0.1.0-0000000.exe')
    await writeFile(junk, 'not an installer\n')
    const result = await runHarness(['--installer', junk, '--phases', 'identity', '--work-dir', path.join(area, 'work')])
    assert.equal(result.code, 1, `a junk file must fail, not pass: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /^FAIL installer-is-nsis:/m)
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

test('T23-A harness reports not_run, never a pass, when the candidate is missing', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-missing-'))
  try {
    const missing = path.join(area, 'Open Notebook Rust Setup 0.1.0-0000000.exe')
    const result = await runHarness(['--installer', missing, '--phases', 'identity', '--work-dir', path.join(area, 'work')])
    assert.equal(result.code, 2, `a missing installer is not_run: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /^BLOCKED no installer at/m)
    assert.match(result.stdout, /^result: not_run$/m)
    assert.doesNotMatch(result.stdout, /^result: passed$/m)
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

test('T23-A harness rejects an unknown phase instead of silently skipping it', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-phase-'))
  try {
    const result = await runHarness(['--installer', path.join(area, 'x.exe'), '--phases', 'identity,instal', '--work-dir', path.join(area, 'work')])
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /Unknown phase "instal"/)
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

// Regression: a run that passed the checks it managed to do but never reached a
// later requested phase used to finish with "result: passed" and exit code 0.
test('T23-A a requested phase that never ran cannot make the run pass', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-blocked-'))
  try {
    const fake = path.join(area, 'Open Notebook Rust Setup 0.1.0-0000000.exe')
    // Enough to satisfy the identity checks (PE header plus the NSIS banner), so the
    // run has passing checks, and then the import phase has nothing to import.
    await writeFile(fake, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from('Nullsoft Install System')]))
    const result = await runHarness(['--installer', fake, '--phases', 'identity,import', '--work-dir', path.join(area, 'work'), '--out', path.join(area, 'receipt')])
    assert.equal(result.code, 2, `a blocked phase is not_run: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /^PASS installer-is-nsis:/m)
    assert.match(result.stdout, /^BLOCKED import: nothing is installed$/m)
    assert.match(result.stdout, /^result: not_run$/m)
    assert.doesNotMatch(result.stdout, /^result: passed$/m)
    const receipt = JSON.parse(await readFile(path.join(area, 'receipt', 'receipt.json'), 'utf8'))
    assert.equal(receipt.status, 'not_run')
    assert.deepEqual(receipt.phases_ran, ['identity'])
    assert.deepEqual(receipt.phases_not_run, ['import'])
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

// Regression: the install phase used to record "this harness installed something"
// only after every payload check had passed, so a failure in one of those checks left
// the machine installed (files, HKCU record, shortcuts) and the uninstall phase
// reported "records no install made by this harness".
test('T23-A the harness arms cleanup as soon as the installer has run', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-arm-'))
  try {
    const fake = path.join(area, 'Open Notebook Rust Setup 0.1.0-0000000.exe')
    await writeFile(fake, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from('Nullsoft Install System')]))
    const result = await runHarness(['--installer', fake, '--phases', 'identity,install,uninstall', '--work-dir', path.join(area, 'work'), '--out', path.join(area, 'receipt')])
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /^FAIL installer-exit:/m)
    assert.doesNotMatch(result.stdout, /records no install made by this harness/)
    // The installer never produced anything, so the harness must fail the uninstall
    // phase rather than claim a cleanup it did not do.
    assert.match(result.stdout, /^FAIL uninstaller-present:/m)
    const receipt = JSON.parse(await readFile(path.join(area, 'receipt', 'receipt.json'), 'utf8'))
    assert.deepEqual(receipt.phases_ran, ['identity'])
    assert.equal(receipt.status, 'failed')
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})


test('T23-A the identity phase persists the installer it inspected for later phases', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-state-'))
  try {
    const fake = path.join(area, 'Open Notebook Rust Setup 0.1.0-0000000.exe')
    await writeFile(fake, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from('Nullsoft Install System')]))
    const work = path.join(area, 'work')
    const result = await runHarness(['--installer', fake, '--core', fake, '--phases', 'identity', '--work-dir', work, '--keep'])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    const saved = JSON.parse(await readFile(path.join(work, 'state.json'), 'utf8'))
    assert.equal(path.resolve(saved.installerPath), path.resolve(fake))
    assert.equal(saved.installerSha256, await sha256File(fake))
    assert.equal(saved.kernel.sha256, await sha256File(fake))
    // And the recorded digest must be the file's own digest.
    assert.match(result.stdout, new RegExp(await sha256File(fake)))
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

test('T23-A identity phase hashes the bytes it was given, and a pinned digest is compared', { skip: installer && await exists(installer) ? false : 'set ON_INSTALLER to a built candidate' }, async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-identity-'))
  try {
    const measured = await sha256File(installer)
    const size = (await stat(installer)).size
    const good = await runHarness(['--installer', installer, '--phases', 'identity', '--expect-installer-sha256', measured, '--work-dir', path.join(area, 'work'), '--out', path.join(area, 'receipt')])
    assert.equal(good.code, 0, `the real candidate must pass the identity phase: ${good.stdout}${good.stderr}`)
    const receipt = JSON.parse(await readFile(path.join(area, 'receipt', 'receipt.json'), 'utf8'))
    assert.equal(receipt.installer.sha256, measured)
    assert.equal(receipt.installer.size, size)
    assert.equal(receipt.status, 'passed')
    assert(receipt.not_covered.length >= 5)
    assert.equal(receipt.model_calls, 0)

    // Mutation: pin a digest the artifact does not have. The recorded measurement
    // must stay the real one, and the comparison must go red.
    const wrong = measured.replace(/^../, measured.startsWith('00') ? '11' : '00')
    const mutated = await runHarness(['--installer', installer, '--phases', 'identity', '--expect-installer-sha256', wrong, '--work-dir', path.join(area, 'work2'), '--out', path.join(area, 'receipt2')])
    assert.equal(mutated.code, 1, `a wrong pinned digest must fail: ${mutated.stdout}${mutated.stderr}`)
    assert.match(mutated.stdout, /^FAIL installer-sha256-pinned:/m)
    assert.match(mutated.stdout, new RegExp(measured), 'the failure must report the measured digest, not the pinned one')
    const mutatedReceipt = JSON.parse(await readFile(path.join(area, 'receipt2', 'receipt.json'), 'utf8'))
    assert.equal(mutatedReceipt.installer.sha256, measured)
    assert.equal(mutatedReceipt.status, 'failed')
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

test('T23-A an unidentified or unexpected candidate cannot pass the identity phase', { skip: installer && await exists(installer) ? false : 'set ON_INSTALLER to a built candidate' }, async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t23a-commit-'))
  try {
    const head = (await exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, windowsHide: true })).stdout.trim()
    const named = await runHarness(['--installer', installer, '--phases', 'identity', '--commit', path.basename(installer).includes(head) ? head : '0000000', '--work-dir', path.join(area, 'work')])
    const identified = path.basename(installer).includes(head)
    assert.equal(named.code, identified ? 0 : 1, named.stdout + named.stderr)
    assert.match(named.stdout, new RegExp(`^${identified ? 'PASS' : 'FAIL'} installer-names-commit:`, 'm'))
    if (process.env.ON_INSTALLER_SHA256) {
      assert.match(named.stdout, new RegExp(process.env.ON_INSTALLER_SHA256, 'i'))
    }
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

// R4-T22: the restore drill is the release proof for the user's data, and a
// proof that cannot name the bytes it inspected and the platform that produced
// it cannot stand in for an install/upgrade sign-off. Linux fixtures on Windows
// (or the reverse) are the counterexample this pins: the platform label is not
// decoration.
test('R4-T22 the restore drill binds its release proof to the artifact bytes and the running platform', { timeout: 120_000 }, async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-t22-proof-'))
  try {
    const workspace = path.join(area, 'workspace')
    await mkdir(workspace, { recursive: true })
    const app = await startCore(workspace)
    let book
    try {
      book = await app.core.request('POST', '/api/notebooks', { name: '发布演练' })
      await app.core.request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '潮位计', content: '潮位计在正午记录读数。' })
    } finally { await app.cleanup() }

    const archive = path.join(area, 'release.onworkspace')
    const exported = spawnSync(binary, ['--workspace-backup', workspace, archive], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    assert.equal(exported.status, 0, exported.stderr)
    const staging = path.join(area, 'restored')
    await mkdir(staging, { recursive: true })
    const drill = spawnSync(binary, ['--workspace-unpack', archive, staging], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    assert.equal(drill.status, 0, drill.stderr)
    const manifest = drill.stdout.split(/\r?\n/).map(line => { try { return JSON.parse(line) } catch { return null } })
      .find(value => value?.format === 'open-notebook-rust-restore-drill')
    assert.ok(manifest, `the drill must print a manifest: ${drill.stdout}`)

    // ReleaseProof{artifact_hash,platform,schema,restore,privacy}
    for (const key of ['artifact_hash', 'platform', 'schema', 'restore', 'privacy']) {
      assert.ok(key in manifest, `the release proof must carry ${key}`)
    }
    assert.equal(manifest.artifact_hash, createHash('sha256').update(await readFile(archive)).digest('hex'), 'the proof is bound to the artifact bytes, not a label')
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform
    assert.equal(manifest.platform, platform, 'the proof names the platform that produced it')
    assert.notEqual(manifest.platform, platform === 'windows' ? 'linux' : 'windows', 'a proof from one platform cannot speak for another')
    assert.equal(manifest.schema.app, 53)
    assert.equal(manifest.restore.status, 'verified')
    assert.equal(manifest.privacy.sealed, 0, 'a workspace without personalization seals nothing')
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})
