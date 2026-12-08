// T01 slice: the baseline receipt must carry the five contract fields the
// development backlog requires —
//
//   test_receipt(snapshot, toolchain, fixture_hash, real_provider, report_hash)
//
// — and every one of those values must come from something the run actually
// observed, not from a placeholder or a plausible-looking default. This file is
// the independent side of that claim: it re-observes each value for itself
// (git, the four tool versions, the fixture bytes, the report bytes, the network
// taps) and fails when the receipt disagrees.
//
// It is deliberately hermetic: the driver runs inside a throwaway git repository
// built from the five key inputs, so nothing here depends on the state of the
// live working tree and nothing here writes to it.
//
// What this file does NOT prove: that the product behaves correctly, that the
// receipt is a complete credential for T01, or anything about a build, an
// installer or a real model provider.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { root } from './fixtures.mjs'

const DRIVER = 'scripts/review-baseline.mjs'
const FIXTURE = 'tests/core-process.test.mjs'
const INPUTS = [
  'Cargo.lock', 'package-lock.json', 'apps/desktop/electron/core-process.cjs', FIXTURE, DRIVER,
].sort()
const CONTRACT_FIELDS = ['snapshot', 'toolchain', 'fixture_hash', 'real_provider', 'report_hash']
const REPORT_FILES = ['core-process.tap', 'network-probe.mjs']
const SNAPSHOT_METHOD = 'git-worktree-v1'

const sha256 = data => createHash('sha256').update(data).digest('hex')

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...options })
}

function firstLine(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`.split('\n').map(line => line.trim()).find(line => line !== '') || ''
}

// The same four probes the driver must run. node is spawned through its own
// executable path because that is the runtime that actually executed the test.
const TOOL_PROBES = [
  { id: 'node', command: process.execPath, args: ['--version'], shell: false },
  { id: 'npm', command: 'npm', args: ['--version'], shell: true },
  { id: 'cargo', command: 'cargo', args: ['--version'], shell: true },
  { id: 'rustc', command: 'rustc', args: ['--version'], shell: true },
]

function observeToolchain() {
  return Object.fromEntries(TOOL_PROBES.map(probe => {
    const result = probe.shell
      ? run([probe.command, ...probe.args].join(' '), [], { shell: true })
      : run(probe.command, probe.args)
    const line = firstLine(result)
    return [probe.id, !result.error && result.status === 0 && line ? line : null]
  }))
}

function git(args, cwd) {
  return run('git', args, { cwd })
}

function observeGit(area) {
  const head = git(['rev-parse', 'HEAD'], area)
  assert.equal(head.status, 0, `git rev-parse HEAD failed: ${head.stderr}`)
  const status = git(['status', '--porcelain=v1', '-z'], area)
  assert.equal(status.status, 0, `git status failed: ${status.stderr}`)
  return {
    commit: head.stdout.trim(),
    dirty: (status.stdout || '').split('\0').filter(entry => entry !== '').sort(),
  }
}

const gitAvailable = run('git', ['--version']).status === 0
const needsGit = gitAvailable ? false : 'git is not available on PATH, and the snapshot contract is defined on a git worktree'

function runDriver(area, out, env = {}) {
  const childEnv = { ...process.env, ...env }
  delete childEnv.ON_SOURCE_MANIFEST
  if (!('NODE_OPTIONS' in env)) delete childEnv.NODE_OPTIONS
  return run(process.execPath, [DRIVER, '--out', out], { cwd: area, timeout: 120_000, env: childEnv })
}

// A throwaway copy of the five key inputs under git, optionally carrying a
// replaced fixture and/or a mutated driver.
async function prepareRepo(area, options = {}) {
  for (const file of INPUTS) {
    const target = path.join(area, file)
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(path.join(root, file), target)
  }
  await mkdir(path.join(area, 'notes'), { recursive: true })
  await writeFile(path.join(area, 'notes', 'scratch.txt'), 'Tracked, and not one of the receipt inputs.\n')
  if (options.fixtureSource) await writeFile(path.join(area, FIXTURE), options.fixtureSource)
  if (options.driverSource) await writeFile(path.join(area, DRIVER), options.driverSource)
  if (options.git === false) return area
  assert.equal(git(['init', '-q'], area).status, 0)
  assert.equal(git(['add', '-A'], area).status, 0)
  const commit = git(['-c', 'user.email=baseline@example.invalid', '-c', 'user.name=baseline',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'receipt fixture'], area)
  assert.equal(commit.status, 0, `git commit failed: ${commit.stdout}${commit.stderr}`)
  return area
}

async function readReceipt(out) {
  return JSON.parse(await readFile(path.join(out, 'receipt.json'), 'utf8'))
}

// Independent observation of everything the receipt claims, with the fixture
// bytes and the report bytes read from disk rather than reused from the receipt.
async function observe(area, out) {
  return {
    git: observeGit(area),
    toolchain: observeToolchain(),
    fixture: [{ path: FIXTURE, sha256: sha256(await readFile(path.join(area, FIXTURE))) }],
    report: await Promise.all(REPORT_FILES.map(async name => ({ path: name, sha256: sha256(await readFile(path.join(out, name))) }))),
  }
}

function assertContract(receipt, observed, label = '') {
  const where = label ? `${label}: ` : ''
  assert.equal(receipt.schema, 2, `${where}the receipt must use schema 2, which adds the five contract fields`)
  assert.deepEqual(receipt.contract?.required, CONTRACT_FIELDS, `${where}receipt.contract.required`)
  assert.deepEqual(receipt.contract?.not_run, [], `${where}receipt.contract.not_run`)
  assert.equal(receipt.contract?.complete, true, `${where}receipt.contract.complete`)
  for (const name of CONTRACT_FIELDS) {
    assert.ok(receipt[name], `${where}receipt.${name} is missing`)
    assert.equal(receipt[name].status, 'observed', `${where}receipt.${name}.status (${receipt[name].reason || 'no reason recorded'})`)
  }

  const snapshot = receipt.snapshot
  assert.equal(snapshot.method, SNAPSHOT_METHOD)
  assert.equal(snapshot.commit, observed.git.commit, `${where}snapshot.commit must be the commit of the worktree that ran`)
  assert.equal(snapshot.worktree_clean, observed.git.dirty.length === 0, `${where}snapshot.worktree_clean`)
  assert.deepEqual(snapshot.dirty_entries, observed.git.dirty, `${where}snapshot.dirty_entries`)
  assert.equal(snapshot.dirty_digest, sha256(JSON.stringify(observed.git.dirty)), `${where}snapshot.dirty_digest`)
  assert.equal(snapshot.inputs_fingerprint, receipt.input_fingerprint, `${where}snapshot.inputs_fingerprint must be the key-file fingerprint of this run`)
  assert.equal(snapshot.id, sha256(JSON.stringify([snapshot.method, snapshot.commit, snapshot.worktree_clean, snapshot.dirty_digest, snapshot.inputs_fingerprint])),
    `${where}snapshot.id must be the documented digest of its own components`)
  assert.match(String(snapshot.id), /^[0-9a-f]{64}$/)
  assert.ok(Array.isArray(snapshot.reproduce) && snapshot.reproduce.some(line => line.includes('rev-parse')) && snapshot.reproduce.some(line => line.includes('status')),
    `${where}snapshot.reproduce must name the commands that re-observe it`)

  for (const [id, version] of Object.entries(observed.toolchain)) {
    const component = receipt.toolchain.components?.[id]
    assert.ok(component, `${where}toolchain.components.${id} is missing`)
    if (version === null) {
      assert.equal(component.status, 'not_run', `${where}${id} is not installed here, so the receipt must say not_run instead of naming a version`)
      assert.equal(component.version, null)
      assert.ok(component.reason, `${where}${id}.reason must explain the missing observation`)
    } else {
      assert.equal(component.status, 'observed', `${where}toolchain.components.${id}.status`)
      assert.equal(component.version, version, `${where}toolchain.components.${id}.version must be the version this machine really reports`)
    }
  }

  assert.deepEqual(receipt.fixture_hash.files, observed.fixture, `${where}fixture_hash.files`)
  assert.equal(receipt.fixture_hash.id, sha256(JSON.stringify(observed.fixture)), `${where}fixture_hash.id must be the digest of the fixture bytes`)
  assert.deepEqual(receipt.report_hash.files, observed.report, `${where}report_hash.files must list every artifact written next to receipt.json`)
  assert.equal(receipt.report_hash.id, sha256(JSON.stringify(observed.report)), `${where}report_hash.id must be the digest of those artifacts`)
  assert.equal(receipt.log_sha256, observed.report[0].sha256, `${where}log_sha256 must stay the digest of the TAP log`)

  for (const name of ['real_provider', 'mock_provider']) {
    const field = receipt[name]
    assert.equal(typeof field.used, 'boolean', `${where}${name}.used must be a boolean`)
    assert.equal(typeof field.calls, 'number', `${where}${name}.calls must be a number`)
    assert.equal(field.used, field.calls > 0, `${where}${name}.used must agree with ${name}.calls (${field.calls})`)
    assert.deepEqual([...field.destinations].sort(), [...new Set(field.destinations)].sort(), `${where}${name}.destinations must not repeat a target`)
  }
  assert.equal(receipt.model_calls, receipt.real_provider.calls + receipt.mock_provider.calls,
    `${where}model_calls must be the observed sum, not an assumed zero`)
  return receipt
}

// A running loopback mock provider, the way the repository's HTTP fixtures do it.
const LOOPBACK_FIXTURE = `
import { createServer } from 'node:http'
import test from 'node:test'

test('fixture: loopback mock provider', async () => {
  const server = createServer((request, response) => { response.end('{}') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', { method: 'POST' })
    await response.text()
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
`

// 192.0.2.0/24 is TEST-NET-1 (RFC 5737): reserved for documentation and never
// routed, so an attempt there is recorded without depending on any real service.
const NON_LOOPBACK_FIXTURE = `
import net from 'node:net'
import test from 'node:test'

test('fixture: non-loopback destination', async () => {
  await new Promise(resolve => {
    const socket = net.connect({ host: '192.0.2.1', port: 9 })
    socket.on('error', () => resolve())
    setTimeout(() => { socket.destroy(); resolve() }, 300)
  })
})
`

// Both provider classes in one run: a real provider use must not be able to hide
// behind a mock being present.
const MIXED_FIXTURE = `
import { createServer } from 'node:http'
import net from 'node:net'
import test from 'node:test'

test('fixture: one loopback mock and one outbound destination', async () => {
  const server = createServer((request, response) => { response.end('{}') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', { method: 'POST' })
    await response.text()
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  await new Promise(resolve => {
    const socket = net.connect({ host: '192.0.2.1', port: 9 })
    socket.on('error', () => resolve())
    setTimeout(() => { socket.destroy(); resolve() }, 300)
  })
})
`

async function withRepo(run) {
  const area = await mkdtemp(path.join(tmpdir(), 'on-receipt-contract-'))
  const outRoot = await mkdtemp(path.join(tmpdir(), 'on-receipt-out-'))
  // The driver refuses to overwrite an existing receipt directory, so the
  // output path must not exist yet.
  const out = path.join(outRoot, 'receipt')
  try {
    await run(area, out)
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    await rm(outRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}

test('T01-A receipt carries the five contract fields with values observed during the run', { skip: needsGit }, async () => {
  await withRepo(async (area, out) => {
    await prepareRepo(area)
    const result = runDriver(area, out)
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    const receipt = await readReceipt(out)
    assert.equal(receipt.status, 'passed')
    assertContract(receipt, await observe(area, out))
    // The point of the field split: a run that used no provider at all must say
    // so on both lines rather than leaving the reader to infer it.
    assert.equal(receipt.real_provider.used, false)
    assert.equal(receipt.mock_provider.used, false)
    assert.ok(receipt.not_covered?.length >= 3, 'the receipt must state what it does not cover')
  })
})

test('T01-A snapshot follows the dirty worktree it was recorded in', { skip: needsGit }, async () => {
  await withRepo(async (area, out) => {
    await prepareRepo(area)
    const cleanRun = runDriver(area, out)
    assert.equal(cleanRun.status, 0, `${cleanRun.stdout}${cleanRun.stderr}`)
    const clean = await readReceipt(out)
    await writeFile(path.join(area, 'notes', 'scratch.txt'), 'Tracked, now modified after the first run.\n')
    await writeFile(path.join(area, 'notes', 'untracked.txt'), 'Added after the first run.\n')
    const dirtyOut = path.join(out, 'dirty')
    const dirtyRun = runDriver(area, dirtyOut)
    assert.equal(dirtyRun.status, 0, `${dirtyRun.stdout}${dirtyRun.stderr}`)
    const dirty = await readReceipt(dirtyOut)
    assert.notEqual(dirty.snapshot.id, clean.snapshot.id, 'a dirty worktree must not produce the same snapshot id as a clean one')
    assertContract(dirty, await observe(area, dirtyOut), 'dirty worktree')
    assert.equal(dirty.snapshot.worktree_clean, false)
    assert.ok(dirty.snapshot.dirty_entries.some(entry => entry.includes('scratch.txt')), JSON.stringify(dirty.snapshot.dirty_entries))
    assert.ok(dirty.snapshot.dirty_entries.some(entry => entry.includes('untracked.txt')), JSON.stringify(dirty.snapshot.dirty_entries))
  })
})

test('T01-A marks the snapshot not_run, with a reason, when the working copy is not a git repository', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-receipt-nogit-'))
  const outRoot = await mkdtemp(path.join(tmpdir(), 'on-receipt-nogit-out-'))
  const out = path.join(outRoot, 'receipt')
  try {
    await prepareRepo(area, { git: false })
    const result = runDriver(area, out)
    // An unobservable contract field must not silently turn the regression
    // itself into a different verdict.
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    const receipt = await readReceipt(out)
    assert.equal(receipt.status, 'passed')
    assert.equal(receipt.snapshot.status, 'not_run')
    assert.equal(receipt.snapshot.id, null, 'a not_run snapshot must not carry a digest that looks observed')
    assert.match(String(receipt.snapshot.reason), /git/i)
    assert.equal(receipt.contract.complete, false)
    assert.ok(receipt.contract.not_run.some(line => /^snapshot: /.test(line)), JSON.stringify(receipt.contract.not_run))
    assert.ok(receipt.contract.not_run.every(line => line.length > 'snapshot: '.length), 'every not_run field must carry a reason')
    // The other four fields are unaffected by the missing repository.
    assert.deepEqual(receipt.contract.observed, CONTRACT_FIELDS.filter(name => name !== 'snapshot'))
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    await rm(outRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('T01-A counts a loopback mock provider apart from a real provider', { skip: needsGit }, async () => {
  await withRepo(async (area, out) => {
    await prepareRepo(area, { fixtureSource: LOOPBACK_FIXTURE })
    const result = runDriver(area, out)
    assert.notEqual(result.status, 0, 'the replaced fixture is not the named regression, so the run must not report passed')
    const receipt = await readReceipt(out)
    assertContract(receipt, await observe(area, out), 'loopback fixture')
    assert.ok(receipt.mock_provider.calls > 0, `the loopback mock provider was not counted: ${JSON.stringify(receipt.mock_provider)}`)
    assert.equal(receipt.real_provider.used, false, JSON.stringify(receipt.real_provider))
    assert.equal(receipt.real_provider.calls, 0)
  })
})

test('T01-A records an attempt to a non-loopback destination as real provider use', { skip: needsGit }, async () => {
  await withRepo(async (area, out) => {
    await prepareRepo(area, { fixtureSource: NON_LOOPBACK_FIXTURE })
    const result = runDriver(area, out)
    assert.notEqual(result.status, 0, 'the replaced fixture is not the named regression, so the run must not report passed')
    const receipt = await readReceipt(out)
    assertContract(receipt, await observe(area, out), 'non-loopback fixture')
    assert.equal(receipt.real_provider.used, true, JSON.stringify(receipt.real_provider))
    assert.equal(receipt.real_provider.calls, 1)
    assert.deepEqual(receipt.real_provider.destinations, ['192.0.2.1:9'])
    assert.equal(receipt.mock_provider.calls, 0)
  })
})

test('T01-A changes fixture_hash and input_fingerprint when the fixture bytes change', { skip: needsGit }, async () => {
  await withRepo(async (area, out) => {
    await prepareRepo(area)
    assert.equal(runDriver(area, out).status, 0)
    const before = await readReceipt(out)
    const source = await readFile(path.join(area, FIXTURE), 'utf8')
    const changed = source.replace('const dataDir = await mkdtemp(', 'const dataDir = await mkdtemp( // changed')
    assert.notEqual(changed, source, 'the fixture mutation must actually change the bytes')
    await writeFile(path.join(area, FIXTURE), changed)
    const changedOut = path.join(out, 'changed')
    await runDriver(area, changedOut)
    const after = await readReceipt(changedOut)
    assert.notEqual(after.fixture_hash.id, before.fixture_hash.id, 'fixture_hash must follow the fixture bytes')
    assert.notEqual(after.input_fingerprint, before.input_fingerprint)
    assert.notDeepEqual(after.fixture_hash.files, before.fixture_hash.files)
  })
})

// Reverse verification: each entry breaks one thing the receipt claims and names
// the check that must go red because of it. A mutation that does not change the
// driver source is a test bug, not a passing case.
const MUTATIONS = [
  {
    id: 'drops real_provider from the receipt',
    from: '  real_provider: realProviderField, ',
    to: '',
    fixture: null,
    expect: /real_provider/,
  },
  {
    id: 'fabricates the snapshot id from a constant instead of the observed components',
    from: 'const snapshotId = digest(JSON.stringify([SNAPSHOT_METHOD, commit, dirtyEntries.length === 0, dirtyDigest, inputFingerprint]))',
    to: "const snapshotId = digest(JSON.stringify([SNAPSHOT_METHOD, commit, dirtyEntries.length === 0, dirtyDigest, '0'.repeat(64)]))",
    fixture: null,
    expect: /snapshot\.id/,
  },
  {
    id: 'pins report_hash to a constant',
    from: 'id: digest(JSON.stringify(reportFiles)),',
    to: "id: '0'.repeat(64),",
    fixture: null,
    expect: /report_hash\.id/,
  },
  {
    id: 'replaces every observed tool version with a plausible constant',
    from: "return { status: 'observed', version: text, observed_by: probe.observed_by, exit_code: result.status }",
    to: "return { status: 'observed', version: '1.0.0', observed_by: probe.observed_by, exit_code: result.status }",
    fixture: null,
    expect: /toolchain\.components\.(node|npm|cargo|rustc)\.version/,
  },
  {
    id: 'reports real_provider.used as false while a non-loopback attempt was recorded',
    from: 'realAttempts.length > 0, realAttempts.length',
    to: 'false, realAttempts.length',
    fixture: NON_LOOPBACK_FIXTURE,
    expect: /real_provider\.used/,
  },
]

test('T01-A fails when a contract field is fabricated or missing', { skip: needsGit }, async () => {
  const driverSource = await readFile(path.join(root, DRIVER), 'utf8')
  for (const mutation of MUTATIONS) {
    await withRepo(async (area, out) => {
      const mutated = driverSource.split(mutation.from).join(mutation.to)
      assert.notEqual(mutated, driverSource, `mutation "${mutation.id}" did not change ${DRIVER}; the check and the driver have drifted apart`)
      await prepareRepo(area, { driverSource: mutated, fixtureSource: mutation.fixture })
      const result = runDriver(area, out)
      assert.equal(result.error, undefined, result.error?.message)
      const receipt = await readReceipt(out)
      // The mutated run still produced real artifacts, so the untouched fields
      // are observed normally and only the fabrication under test can fail.
      const observed = await observe(area, out)
      assert.throws(() => assertContract(receipt, observed, mutation.id), mutation.expect,
        `mutation "${mutation.id}" was accepted by the contract check`)
    })
  }
})

test('T01-A counts a real provider use even when the same run also used a mock', { skip: needsGit }, async () => {
  await withRepo(async (area, out) => {
    await prepareRepo(area, { fixtureSource: MIXED_FIXTURE })
    const result = runDriver(area, out)
    assert.notEqual(result.status, 0, 'the replaced fixture is not the named regression, so the run must not report passed')
    const receipt = await readReceipt(out)
    assertContract(receipt, await observe(area, out), 'mixed fixture')
    assert.ok(receipt.mock_provider.calls > 0, JSON.stringify(receipt.mock_provider))
    assert.equal(receipt.real_provider.used, true, JSON.stringify(receipt.real_provider))
    assert.deepEqual(receipt.real_provider.destinations, ['192.0.2.1:9'])
    assert.equal(receipt.model_calls, receipt.real_provider.calls + receipt.mock_provider.calls)
  })
})
