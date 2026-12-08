// T01-A baseline receipt driver.
//
// The development backlog requires the baseline receipt to carry the contract
//   test_receipt(snapshot, toolchain, fixture_hash, real_provider, report_hash)
// and every one of those values has to come from something this run observed.
// A field that cannot be observed is written as status "not_run" together with
// the reason; nothing is defaulted to a value that merely looks plausible.
//
// Exit codes: 0 the named regression passed, 1 it did not, 2 a prerequisite was
// missing. Contract completeness is reported inside the receipt and does not
// move the exit code: a machine without git still gets a usable verdict for the
// regression itself, and the receipt says which fields are missing.
//
// Deliberately not covered: see NOT_COVERED, which is stored in the receipt.

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const target = process.argv[2] === '--out' && process.argv.length === 4 ? process.argv[3] : ''
if (!target) throw new Error('Usage: node scripts/review-baseline.mjs --out <new-directory>')
const out = path.resolve(target)
await mkdir(path.dirname(out), { recursive: true })
await mkdir(out) // existing receipt directories are never overwritten
const digest = data => createHash('sha256').update(data).digest('hex')

const SNAPSHOT_METHOD = 'git-worktree-v1'
const TAP_FILE = 'core-process.tap'
const PROBE_FILE = 'network-probe.mjs'

const inputs = [
  'Cargo.lock', 'package-lock.json', 'apps/desktop/electron/core-process.cjs',
  'tests/core-process.test.mjs', 'scripts/review-baseline.mjs',
].sort()
// Fixtures are a named subset of the key inputs: the files whose bytes decide
// what the recorded command actually exercises.
const fixtureNames = ['tests/core-process.test.mjs']

const files = []
const blocked = []
for (const filename of inputs) {
  try { files.push({ path: filename, sha256: digest(await readFile(path.join(root, filename))) }) }
  catch (err) { files.push({ path: filename, sha256: null }); blocked.push(filename + ': ' + err.code) }
}
const inputFingerprint = blocked.length ? null : digest(JSON.stringify(files))

// ---------------------------------------------------------------------------
// snapshot: which source revision, in what worktree state, produced this run.
// Every component below is read here; the id is a digest of those components,
// so anyone can recompute it (see snapshot.reproduce).
// ---------------------------------------------------------------------------

function git(args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  if (result.error) return { ok: false, reason: `git could not be started: ${result.error.message}` }
  if (result.status !== 0) {
    const first = `${result.stderr || result.stdout || ''}`.trim().split('\n').map(line => line.trim()).find(line => line !== '')
    return { ok: false, reason: `git ${args.join(' ')} exited ${result.status}${first ? `: ${first}` : ''}` }
  }
  return { ok: true, stdout: result.stdout || '' }
}

function observeSnapshot() {
  const field = {
    status: 'not_run',
    method: SNAPSHOT_METHOD,
    vcs: 'git',
    commit: null,
    worktree_clean: null,
    dirty_entries: [],
    dirty_digest: null,
    inputs_fingerprint: inputFingerprint,
    id: null,
    observed_by: [
      `git -C <root> rev-parse HEAD`,
      `git -C <root> status --porcelain=v1 -z`,
      'sha256 of every file in inputs[]',
    ],
    reproduce: [
      'git -C <root> rev-parse HEAD',
      'git -C <root> status --porcelain=v1 -z   # split on NUL, drop empty tokens, sort',
      'dirty_digest = sha256(JSON.stringify(dirty_entries sorted the same way))',
      `id = sha256(JSON.stringify(['${SNAPSHOT_METHOD}', commit, worktree_clean, dirty_digest, inputs_fingerprint]))`,
    ],
    reason: null,
  }
  const head = git(['rev-parse', 'HEAD'])
  if (!head.ok) return { ...field, reason: head.reason }
  const commit = head.stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(commit)) return { ...field, reason: `git rev-parse HEAD printed "${commit}", which is not a 40-character commit id` }
  const status = git(['status', '--porcelain=v1', '-z'])
  const dirtyEntries = status.ok ? status.stdout.split('\0').filter(entry => entry !== '').sort() : []
  if (!status.ok) return { ...field, commit, reason: status.reason }
  if (inputFingerprint === null) {
    return { ...field, commit, dirty_entries: dirtyEntries, reason: 'a key input file was unreadable, so the key-file component of the snapshot does not exist (see inputs[] and blocked[])' }
  }
  const dirtyDigest = digest(JSON.stringify(dirtyEntries))
  const snapshotId = digest(JSON.stringify([SNAPSHOT_METHOD, commit, dirtyEntries.length === 0, dirtyDigest, inputFingerprint]))
  return {
    ...field,
    status: 'observed',
    commit,
    worktree_clean: dirtyEntries.length === 0,
    dirty_entries: dirtyEntries,
    dirty_digest: dirtyDigest,
    id: snapshotId,
  }
}

// ---------------------------------------------------------------------------
// toolchain: the exact versions present when this run happened. These are
// --version probes, not a claim that any build or test of that toolchain ran.
// ---------------------------------------------------------------------------

const TOOLCHAIN_PROBES = [
  { id: 'node', command: process.execPath, args: ['--version'], shell: false, observed_by: `"${process.execPath}" --version` },
  { id: 'npm', command: 'npm', args: ['--version'], shell: true, observed_by: 'npm --version' },
  { id: 'cargo', command: 'cargo', args: ['--version'], shell: true, observed_by: 'cargo --version' },
  { id: 'rustc', command: 'rustc', args: ['--version'], shell: true, observed_by: 'rustc --version' },
]

function observeToolVersion(probe) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 30_000, cwd: root }
  // npm and cargo are command shims on Windows, which Node refuses to spawn
  // without a shell, so those probes run the printed command line as written.
  const result = probe.shell
    ? spawnSync([probe.command, ...probe.args].join(' '), { ...options, shell: true })
    : spawnSync(probe.command, probe.args, options)
  const text = `${result.stdout || ''}\n${result.stderr || ''}`.split('\n').map(line => line.trim()).find(line => line !== '') || ''
  if (result.error) return { status: 'not_run', version: null, observed_by: probe.observed_by, exit_code: null, reason: `could not be started: ${result.error.code || result.error.message}` }
  if (result.status !== 0) return { status: 'not_run', version: null, observed_by: probe.observed_by, exit_code: result.status, reason: `exited ${result.status}${text ? `: ${text}` : ' without printing a version'}` }
  if (!text) return { status: 'not_run', version: null, observed_by: probe.observed_by, exit_code: result.status, reason: 'printed no version text' }
  return { status: 'observed', version: text, observed_by: probe.observed_by, exit_code: result.status }
}

function observeToolchain() {
  const components = Object.fromEntries(TOOLCHAIN_PROBES.map(probe => [probe.id, observeToolVersion(probe)]))
  const missing = Object.entries(components).filter(([, component]) => component.status !== 'observed')
  return {
    status: missing.length ? 'not_run' : 'observed',
    components,
    observed_by: TOOLCHAIN_PROBES.map(probe => probe.observed_by),
    reason: missing.length ? `not observed: ${missing.map(([id, component]) => `${id} (${component.reason})`).join('; ')}` : null,
  }
}

// ---------------------------------------------------------------------------
// fixture_hash: the bytes of the fixture the recorded command exercises.
// ---------------------------------------------------------------------------

function observeFixtureHash() {
  const fixtureFiles = fixtureNames.map(name => files.find(file => file.path === name)).filter(file => file?.sha256)
  const missing = fixtureNames.filter(name => !fixtureFiles.some(file => file.path === name))
  return {
    status: missing.length ? 'not_run' : 'observed',
    files: fixtureFiles,
    id: missing.length ? null : digest(JSON.stringify(fixtureFiles)),
    observed_by: `sha256 of each fixture file read from <root>: ${fixtureNames.join(', ')}`,
    reproduce: ['sha256 of each file in files[]', 'id = sha256(JSON.stringify(files))'],
    reason: missing.length ? `unreadable fixture files: ${missing.join(', ')}` : null,
  }
}

// ---------------------------------------------------------------------------
// real_provider / mock_provider: measured outbound connection attempts. The
// probe is injected with NODE_OPTIONS so it also instruments the test-runner
// children and everything they spawn, and it is written next to the receipt so
// a reader can see exactly what was measured.
// ---------------------------------------------------------------------------

const NETWORK_PROBE_SOURCE = [
  '// Written by scripts/review-baseline.mjs. Injected with NODE_OPTIONS=--import',
  '// so that the recorded command, the test runner it starts and every Node',
  '// process below them report their connection attempts to $ON_NET_PROBE_DIR.',
  "import { mkdirSync, writeFileSync } from 'node:fs'",
  "import path from 'node:path'",
  "import net from 'node:net'",
  "import tls from 'node:tls'",
  '',
  'const outDir = process.env.ON_NET_PROBE_DIR',
  'const attempts = []',
  '',
  'const describe = args => {',
  '  const first = args[0]',
  "  if (first && typeof first === 'object' && !Array.isArray(first)) {",
  '    const host = first.host || first.hostname || null',
  "    const unixPath = typeof first.path === 'string' ? first.path : null",
  '    return { host, port: first.port === undefined ? null : Number(first.port), unix_path: unixPath }',
  '  }',
  "  if (typeof first === 'number') return { host: typeof args[1] === 'string' ? args[1] : null, port: Number(first), unix_path: null }",
  "  if (typeof first === 'string') return { host: null, port: null, unix_path: first }",
  '  return { host: null, port: null, unix_path: null }',
  '}',
  '',
  '// A loopback or unix-socket destination is a local fixture; anything else is',
  '// an outbound attempt, which is the class a real model provider belongs to.',
  'const isLoopback = target => target.unix_path !== null || target.host === null ||',
  "  target.host === 'localhost' || target.host === '::1' || /^127\\./.test(target.host) ||",
  '  /^(::ffff:)?0:0:0:0:0:0:0:1$/.test(target.host)',
  '',
  'const record = target => { attempts.push({ ...target, loopback: isLoopback(target) }) }',
  '',
  'const patch = (holder, name, keep) => {',
  '  const original = holder[name]',
  "  if (typeof original !== 'function') return",
  '  try {',
  '    holder[name] = function (...args) {',
  '      try {',
  '        const target = describe(args)',
  '        if (keep(target)) record(target)',
  '      } catch {}',
  '      return original.apply(this, args)',
  '    }',
  '  } catch {}',
  '}',
  '',
  'const usable = target => target.host !== null || target.unix_path !== null',
  'patch(net.Socket.prototype, \'connect\', usable) // direct new Socket().connect()',
  "patch(net, 'connect', () => true)                // net.connect(), and undici/fetch",
  "patch(net, 'createConnection', () => true)       // the alias node:http captured",
  "patch(tls, 'connect', () => true)                // tls.connect(), and https",
  '',
  "process.on('exit', () => {",
  '  if (!outDir) return',
  '  try {',
  '    mkdirSync(outDir, { recursive: true })',
  "    writeFileSync(path.join(outDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(1, 3), attempts }))",
  '  } catch {}',
  '})',
].join('\n')

const TARGET_OF = attempt => (attempt.unix_path ? `unix:${attempt.unix_path}` : `${attempt.host === null ? 'localhost' : attempt.host}:${attempt.port === null ? '' : attempt.port}`)

await writeFile(path.join(out, PROBE_FILE), NETWORK_PROBE_SOURCE)
const probeUrl = pathToFileURL(path.join(out, PROBE_FILE)).href
const probeDumpDir = path.join(out, '.network-probe')

const command = ['--test', '--test-reporter=tap', 'tests/core-process.test.mjs']
const childEnv = { ...process.env, ON_NET_PROBE_DIR: probeDumpDir }
// A nested Node test run must not inherit another runner's context, or the
// child refuses to run the file at all.
delete childEnv.NODE_TEST_CONTEXT
childEnv.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --import "${probeUrl}"`.trim()
const result = blocked.length ? null : spawnSync(process.execPath, command, {
  cwd: root, encoding: 'utf8', timeout: 25_000, windowsHide: true, env: childEnv,
})
const log = (result?.stdout || '') + (result?.stderr || '') + (result?.error?.message || '')
const expected = /^ok 1 - forced core shutdown waits for exit before the SQLite workspace can be removed\s*$/m
const ranOne = /^# tests 1\s*$/m.test(log) && /^# pass 1\s*$/m.test(log)
const status = blocked.length ? 'not_run' : result.status === 0 && expected.test(log) && ranOne ? 'passed' : 'failed'
await writeFile(path.join(out, TAP_FILE), log)

const attempts = []
const dumpFiles = []
if (result) {
  try {
    for (const name of (await readdir(probeDumpDir)).sort()) {
      if (!name.endsWith('.json')) continue
      try {
        const dump = JSON.parse(await readFile(path.join(probeDumpDir, name), 'utf8'))
        dumpFiles.push(name)
        if (Array.isArray(dump.attempts)) attempts.push(...dump.attempts)
      } catch {}
    }
  } catch {}
  await rm(probeDumpDir, { recursive: true, force: true })
}

const providerReason = !result
  ? 'the recorded command did not run, so no connection attempt could be observed (see blocked)'
  : dumpFiles.length === 0
    ? 'the instrumentation recorded no process at all, so no attempt count can be reported'
    : null
const measured = providerReason === null
const providerField = (used, calls, destinations, definition) => ({
  status: measured ? 'observed' : 'not_run',
  used: measured ? used : null,
  calls: measured ? calls : null,
  destinations: measured ? destinations : [],
  definition,
  measured_by: `NODE_OPTIONS=--import "${PROBE_FILE}" patches net.Socket.prototype.connect, net.connect, net.createConnection and tls.connect in every Node process of this run; each process appends its attempts to $ON_NET_PROBE_DIR/<pid>.json, and ${dumpFiles.length} process dump(s) were collected and summarised here`,
  reason: providerReason,
})
const realAttempts = attempts.filter(attempt => attempt.loopback === false)
const mockAttempts = attempts.filter(attempt => attempt.loopback === true)
const realProviderField = providerField(realAttempts.length > 0, realAttempts.length, [...new Set(realAttempts.map(TARGET_OF))].sort(),
  'a TCP connect attempt to a destination that is neither a loopback address nor a local unix socket. A real model provider is one instance of that class')
const mockProviderField = providerField(mockAttempts.length > 0, mockAttempts.length, [...new Set(mockAttempts.map(TARGET_OF))].sort(),
  'a TCP connect attempt to a loopback address or a local unix socket. The repository\'s HTTP fixtures and mock providers are this class')

// ---------------------------------------------------------------------------
// report_hash: one digest over every artifact this run leaves next to
// receipt.json, so a reader can tell a tampered report directory from a
// complete one.
// ---------------------------------------------------------------------------

const reportFiles = [
  { path: TAP_FILE, sha256: digest(log) },
  { path: PROBE_FILE, sha256: digest(NETWORK_PROBE_SOURCE) },
]
const reportHashField = {
  status: 'observed',
  files: reportFiles,
  id: digest(JSON.stringify(reportFiles)),
  observed_by: `sha256 of each artifact written next to receipt.json in <out>: ${reportFiles.map(file => file.path).join(', ')}`,
  reproduce: ['sha256 of each file in files[]', 'id = sha256(JSON.stringify(files))'],
  reason: null,
}

const NOT_COVERED = [
  'Covers one Electron component regression: core process shutdown against a local SQLite file. It is not evidence about the product, the installer, other platforms or the performance of anything.',
  'toolchain records --version output only. This receipt does not claim that a Rust build, a test suite, a packaging step or the app itself ran.',
  'real_provider and mock_provider count TCP connect attempts seen by the injected probe. An attempt is not a successful model response, and work a provider SDK did inside a process this run never started is invisible here.',
  'The probe reports when a process exits normally; a process killed outright contributes no records.',
  'snapshot pins the whole tree by commit and the files in inputs[] by digest. On a dirty worktree it also pins the list of dirty paths, not the bytes of the dirty files outside inputs[].',
  'A receipt proves that this run happened and what it observed. It does not prove that the product answers correctly, that a real model was used correctly, or that another machine reproduces the same numbers.',
]

const snapshotField = observeSnapshot()
const toolchainField = observeToolchain()
const fixtureHashField = observeFixtureHash()
const contractFields = [
  ['snapshot', snapshotField],
  ['toolchain', toolchainField],
  ['fixture_hash', fixtureHashField],
  ['real_provider', realProviderField],
  ['report_hash', reportHashField],
]
const contract = {
  signature: 'test_receipt(snapshot,toolchain,fixture_hash,real_provider,report_hash)',
  required: contractFields.map(([name]) => name),
  observed: contractFields.filter(([, field]) => field.status === 'observed').map(([name]) => name),
  not_run: contractFields.filter(([, field]) => field.status !== 'observed').map(([name, field]) => `${name}: ${field.reason || 'no reason recorded'}`),
  complete: contractFields.every(([, field]) => field.status === 'observed'),
}

const receipt = {
  schema: 2, task: 'T01-A', evaluation: 'E01', platform: process.platform,
  arch: process.arch, node: process.version, recorded_at: new Date().toISOString(),
  inputs: files, input_fingerprint: inputFingerprint,
  command: ['node', ...command], status, blocked, exit_code: result?.status ?? null,
  signal: result?.signal ?? null, log_sha256: digest(log),
  model_calls: (realProviderField.calls ?? 0) + (mockProviderField.calls ?? 0),
  model_calls_basis: 'real_provider.calls + mock_provider.calls as measured by the injected probe; a connect attempt is necessary but not sufficient for a model call',
  snapshot: snapshotField, toolchain: toolchainField, fixture_hash: fixtureHashField,
  real_provider: realProviderField, mock_provider: mockProviderField, report_hash: reportHashField,
  contract, not_covered: NOT_COVERED,
  scope: 'core-process component, Node SQLite fixture',
}
await writeFile(path.join(out, 'receipt.tmp'), JSON.stringify(receipt, null, 2) + '\n')
await rename(path.join(out, 'receipt.tmp'), path.join(out, 'receipt.json'))
console.log(status, out)
if (!contract.complete) for (const line of contract.not_run) console.log('contract not_run ' + line)
process.exitCode = status === 'passed' ? 0 : status === 'not_run' ? 2 : 1
