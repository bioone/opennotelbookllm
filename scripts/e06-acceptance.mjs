// E06 acceptance driver: the whole protocol of T06's evaluation in one run,
// recorded as a receipt.
//
//   protocol  : 4K / 8K / long window, Chinese and English, a long history, the
//               answer placed on the first and on the last page, a mock endpoint
//               that refuses an over-budget body, and a comparison with the build
//               from before the routing change.
//   this file : runs the two recorded commands, reads the numbers they measured,
//               and writes receipt.json with the five contract fields
//               (snapshot, toolchain, fixture_hash, real_provider, report_hash)
//               plus one PASS/FAIL line per protocol item.
//
// Everything the receipt claims is read from an artifact this run produced: the
// matrix JSON, the two logs, the comparison records and the injected network
// probe. Nothing is defaulted to a value that merely looks plausible, and a
// protocol item that could not be exercised becomes NOT_COVERED rather than a
// pass.
//
// Usage:
//   $env:ON_CORE_BIN = '<current core binary>'
//   node scripts/e06-acceptance.mjs --out <new-directory> --before-core <pre-change core binary> [--before-revision <commit>]
//
// Exit codes: 0 every protocol item passed, 1 one did not, 2 a prerequisite was
// missing.

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const argv = process.argv.slice(2)
const option = name => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? '' : argv[index + 1]
}
const target = option('out')
const beforeCore = option('before-core')
const beforeRevision = option('before-revision')
if (!target) throw new Error('Usage: node scripts/e06-acceptance.mjs --out <new-directory> [--before-core <binary>]')
const out = path.resolve(target)
await mkdir(path.dirname(out), { recursive: true })
await mkdir(out) // an existing receipt directory is never overwritten
const digest = data => createHash('sha256').update(data).digest('hex')

const SNAPSHOT_METHOD = 'git-worktree-v1'
const TAP_FILE = 'acceptance.tap'
const READER_FILE = 'reader.log'
const MATRIX_FILE = 'matrix.json'
const PROBE_FILE = 'network-probe.mjs'
const COMPARISON_DIR = 'comparison'
const core = process.env.ON_CORE_BIN || ''

const INPUTS = [
  'Cargo.lock', 'package-lock.json',
  'crates/notebook-core/src/context_plan.rs', 'crates/notebook-core/src/notebook_chat.rs',
  'apps/desktop/src/App.tsx', 'apps/desktop/src/types.ts', 'apps/desktop/src/useNotebookTurn.ts',
  'tests/budget-fixture.mjs', 'tests/context-fixture.mjs', 'tests/context-acceptance.test.mjs',
  'tests/ui-context-coverage.mjs', 'scripts/e06-acceptance.mjs',
].sort()
// The files whose bytes decide what the recorded commands exercise.
const FIXTURES = [
  'crates/notebook-core/src/context_plan.rs',
  'tests/budget-fixture.mjs', 'tests/context-fixture.mjs',
  'tests/context-acceptance.test.mjs', 'tests/ui-context-coverage.mjs',
].sort()

const files = []
const blocked = []
for (const name of INPUTS) {
  try { files.push({ path: name, sha256: digest(await readFile(path.join(root, name))) }) }
  catch (error) { files.push({ path: name, sha256: null }); blocked.push(`${name}: ${error.code}`) }
}
const inputFingerprint = blocked.length ? null : digest(JSON.stringify(files))

async function observeBinary(label, file) {
  if (!file) return { status: 'not_run', label, path: null, sha256: null, reason: 'no path was given' }
  try {
    const bytes = await readFile(file)
    return { status: 'observed', label, path: path.relative(root, file) || file, sha256: digest(bytes), bytes: bytes.length }
  } catch (error) {
    return { status: 'not_run', label, path: file, sha256: null, reason: `unreadable: ${error.code}` }
  }
}

// ---------------------------------------------------------------------------
// snapshot / toolchain: the same shape T01-B established, so the two receipts
// can be read side by side.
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
    status: 'not_run', method: SNAPSHOT_METHOD, vcs: 'git', commit: null, worktree_clean: null,
    dirty_entries: [], dirty_digest: null, inputs_fingerprint: inputFingerprint, id: null,
    observed_by: [
      'git -C <root> rev-parse HEAD',
      'git -C <root> status --porcelain=v1 -z',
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
  if (!status.ok) return { ...field, commit, reason: status.reason }
  const dirtyEntries = status.stdout.split('\0').filter(entry => entry !== '').sort()
  if (inputFingerprint === null) return { ...field, commit, dirty_entries: dirtyEntries, reason: 'a key input file was unreadable, so the key-file component of the snapshot does not exist (see inputs[] and blocked[])' }
  const dirtyDigest = digest(JSON.stringify(dirtyEntries))
  return {
    ...field, status: 'observed', commit, worktree_clean: dirtyEntries.length === 0,
    dirty_entries: dirtyEntries, dirty_digest: dirtyDigest,
    id: digest(JSON.stringify([SNAPSHOT_METHOD, commit, dirtyEntries.length === 0, dirtyDigest, inputFingerprint])),
  }
}

const TOOLCHAIN_PROBES = [
  { id: 'node', command: process.execPath, args: ['--version'], shell: false, observed_by: `"${process.execPath}" --version` },
  { id: 'npm', command: 'npm', args: ['--version'], shell: true, observed_by: 'npm --version' },
  { id: 'cargo', command: 'cargo', args: ['--version'], shell: true, observed_by: 'cargo --version' },
  { id: 'rustc', command: 'rustc', args: ['--version'], shell: true, observed_by: 'rustc --version' },
]

function observeToolVersion(probe) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 30_000, cwd: root }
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

function observeFixtureHash() {
  const fixtureFiles = FIXTURES.map(name => files.find(file => file.path === name)).filter(file => file?.sha256)
  const missing = FIXTURES.filter(name => !fixtureFiles.some(file => file.path === name))
  return {
    status: missing.length ? 'not_run' : 'observed',
    files: fixtureFiles,
    id: missing.length ? null : digest(JSON.stringify(fixtureFiles)),
    observed_by: `sha256 of each fixture file read from <root>: ${FIXTURES.join(', ')}`,
    reproduce: ['sha256 of each file in files[]', 'id = sha256(JSON.stringify(files))'],
    reason: missing.length ? `unreadable fixture files: ${missing.join(', ')}` : null,
  }
}

// ---------------------------------------------------------------------------
// The network probe is the same instrument T01-B uses: every Node process below
// this run reports its TCP connect attempts, so "this ran against mocks" is an
// observation rather than an assumption.
// ---------------------------------------------------------------------------

const NETWORK_PROBE_SOURCE = [
  '// Written by scripts/e06-acceptance.mjs. Injected with NODE_OPTIONS=--import,',
  '// mirroring scripts/review-baseline.mjs (T01-B), so that the recorded commands,',
  '// the runners they start and every Node process below them report to',
  '// $ON_NET_PROBE_DIR. It sees Node sockets only: the Rust core opens its own',
  '// connections, which this instrument cannot observe.',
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
  "    return { host: first.host || first.hostname || null, port: first.port === undefined ? null : Number(first.port), unix_path: typeof first.path === 'string' ? first.path : null }",
  '  }',
  "  if (typeof first === 'number') return { host: typeof args[1] === 'string' ? args[1] : null, port: Number(first), unix_path: null }",
  "  if (typeof first === 'string') return { host: null, port: null, unix_path: first }",
  '  return { host: null, port: null, unix_path: null }',
  '}',
  '',
  'const isLoopback = target => target.unix_path !== null || target.host === null ||',
  "  target.host === 'localhost' || target.host === '::1' || /^127\\./.test(target.host) ||",
  '  /^(::ffff:)?0:0:0:0:0:0:0:1$/.test(target.host)',
  '',
  'const patch = (holder, name, keep) => {',
  '  const original = holder[name]',
  "  if (typeof original !== 'function') return",
  '  try {',
  '    holder[name] = function (...args) {',
  '      try {',
  '        const target = describe(args)',
  '        if (keep(target)) attempts.push({ ...target, loopback: isLoopback(target) })',
  '      } catch {}',
  '      return original.apply(this, args)',
  '    }',
  '  } catch {}',
  '}',
  '',
  "const usable = target => target.host !== null || target.unix_path !== null",
  "patch(net.Socket.prototype, 'connect', usable)",
  "patch(net, 'connect', () => true)",
  "patch(net, 'createConnection', () => true)",
  "patch(tls, 'connect', () => true)",
  '',
  "process.on('exit', () => {",
  '  if (!outDir) return',
  '  try {',
  '    mkdirSync(outDir, { recursive: true })',
  "    writeFileSync(path.join(outDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(1, 3), attempts }))",
  '  } catch {}',
  '})',
].join('\n')

await writeFile(path.join(out, PROBE_FILE), NETWORK_PROBE_SOURCE)
const probeUrl = pathToFileURL(path.join(out, PROBE_FILE)).href
const probeDumpDir = path.join(out, '.network-probe')
const TARGET_OF = attempt => (attempt.unix_path ? `unix:${attempt.unix_path}` : `${attempt.host === null ? 'localhost' : attempt.host}:${attempt.port === null ? '' : attempt.port}`)

const childEnv = { ...process.env, ON_NET_PROBE_DIR: probeDumpDir }
delete childEnv.NODE_TEST_CONTEXT
delete childEnv.ELECTRON_RUN_AS_NODE
childEnv.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --import "${probeUrl}"`.trim()
if (core) childEnv.ON_CORE_BIN = core
if (blocked.length) throw new Error(`a key input file is unreadable: ${blocked.join(', ')}`)

// ---------------------------------------------------------------------------
// Command 1: the matrix. Command 2: the Electron reader assertion.
// ---------------------------------------------------------------------------

const matrixPath = path.join(out, MATRIX_FILE)
const matrixCommand = ['--test', '--test-reporter=tap', 'tests/context-acceptance.test.mjs']
const matrixRun = spawnSync(process.execPath, matrixCommand, {
  cwd: root, encoding: 'utf8', timeout: 300_000, windowsHide: true,
  env: { ...childEnv, ON_E06_MATRIX: matrixPath },
})
const matrixLog = (matrixRun.stdout || '') + (matrixRun.stderr || '') + (matrixRun.error?.message || '')
await writeFile(path.join(out, TAP_FILE), matrixLog)

const readerCommand = ['tests/ui-context-coverage.mjs']
const readerRun = spawnSync(process.execPath, readerCommand, {
  cwd: root, encoding: 'utf8', timeout: 300_000, windowsHide: true, env: childEnv,
})
const readerLog = (readerRun.stdout || '') + (readerRun.stderr || '') + (readerRun.error?.message || '')
await writeFile(path.join(out, READER_FILE), readerLog)

let matrix = { cases: [] }
try { matrix = JSON.parse(await readFile(matrixPath, 'utf8')) } catch { matrix = { cases: [], unreadable: true } }
const byId = Object.fromEntries((matrix.cases ?? []).map(entry => [entry.id, entry]))

// ---------------------------------------------------------------------------
// Command 3 and 4: the same last-page measurement against the current core and
// against the core built from the revision before the routing change.
// ---------------------------------------------------------------------------

async function runComparison(label, binaryPath) {
  if (!binaryPath) return { status: 'not_run', label, reason: 'no core binary was given for this side of the comparison' }
  const recordPath = path.join(out, COMPARISON_DIR, `${label}.json`)
  await mkdir(path.dirname(recordPath), { recursive: true })
  const command = ['scripts/e06-compare-last-page.mjs', '--label', label, '--out', recordPath]
  // The binary carries its own source revision; the running tree's HEAD is not
  // the same thing for a build made from an earlier revision.
  if (label === 'before' && beforeRevision) command.push('--source-revision', beforeRevision)
  const run = spawnSync(process.execPath, command, {
    cwd: root, encoding: 'utf8', timeout: 300_000, windowsHide: true,
    env: { ...childEnv, ON_CORE_BIN: binaryPath },
  })
  const log = (run.stdout || '') + (run.stderr || '') + (run.error?.message || '')
  await writeFile(path.join(out, COMPARISON_DIR, `${label}.log`), log)
  let record = null
  try { record = JSON.parse(await readFile(recordPath, 'utf8')) } catch { record = null }
  return { status: record ? 'observed' : 'not_run', label, command: ['node', ...command], exit_code: run.status ?? null, binary: binaryPath, record, reason: record ? null : 'the comparison command produced no record' }
}

const before = await runComparison('before', beforeCore)
const after = await runComparison('after', core)

// ---------------------------------------------------------------------------
// Criteria: one line per protocol item, each one derived from the artifacts.
// ---------------------------------------------------------------------------

const windowCases = ['e06_4k_zh_answer_on_last_page', 'e06_4k_en_answer_on_last_page', 'e06_8k_zh_answer_on_last_page', 'e06_8k_en_answer_on_last_page', 'e06_16k_zh_answer_on_last_page', 'e06_16k_en_answer_on_last_page'].map(id => byId[id]).filter(Boolean)
const headCase = byId.e06_8k_zh_answer_on_first_page
const historyCase = byId.e06_8k_zh_long_history
const fitsCase = byId.e06_8k_zh_whole_document_fits
const refusedCase = byId.e06_over_budget_question
const guardCase = byId.e06_endpoint_guard_rejects_when_the_budget_shrinks
const criterion = (id, requirement, passed, observed) => ({ id, requirement, status: passed ? 'PASS' : 'FAIL', observed })

const criteria = [
  criterion('E06.window_matrix_ran', '4K / 8K / 16K, Chinese and English, answer on the last page: six cases measured', windowCases.length === 6, windowCases.map(entry => entry.id)),
  criterion('E06.no_over_budget_request', 'No request the endpoint received was over its input budget, and the endpoint refused none',
    windowCases.length === 6 && windowCases.every(entry => entry.rejected_by_endpoint === 0 && entry.outbound_bytes <= entry.input_budget_bytes),
    windowCases.map(entry => ({ id: entry.id, window: entry.window, outbound_bytes: entry.outbound_bytes, input_budget_bytes: entry.input_budget_bytes, rejected: entry.rejected_by_endpoint }))),
  criterion('E06.answer_on_last_page_reachable', 'The value that exists only on the last page reached the model in every window',
    windowCases.length === 6 && windowCases.every(entry => entry.tail_covered === true && entry.sent_pages.includes(14)),
    windowCases.map(entry => ({ id: entry.id, mode: entry.mode, tail_covered: entry.tail_covered, sent_pages: entry.sent_pages }))),
  criterion('E06.answer_on_first_page_reachable', 'An answer placed on the first page of a document that does not fit still reaches the model',
    Boolean(headCase) && headCase.sent_pages.includes(1) && headCase.evidence_count < headCase.chunks,
    headCase ? { sent_pages: headCase.sent_pages, evidence_count: headCase.evidence_count, chunks: headCase.chunks } : null),
  criterion('E06.long_history_yields_to_the_evidence', 'With six committed turns, history is dropped and the evidence is not',
    Boolean(historyCase) && historyCase.history_pairs_omitted > 0 && historyCase.tail_covered === true,
    historyCase ? { included: historyCase.history_pairs_included, omitted: historyCase.history_pairs_omitted, tail_covered: historyCase.tail_covered } : null),
  criterion('E06.whole_document_still_complete', 'A document that fits is sent whole and reported as complete',
    Boolean(fitsCase) && fitsCase.mode === 'complete' && fitsCase.sections_covered === fitsCase.sections_total,
    fitsCase ? { mode: fitsCase.mode, covered: fitsCase.sections_covered, total: fitsCase.sections_total } : null),
  criterion('E06.over_budget_question_refused_before_any_call', 'An over-long question fails before any embedding or model call',
    Boolean(refusedCase) && refusedCase.chat_calls === 0,
    refusedCase ?? null),
  criterion('E06.endpoint_refuses_over_budget_bodies', 'Reverse check: the same endpoint refuses an over-budget body (so the zero above means something)',
    Boolean(guardCase) && guardCase.rejected_by_endpoint === 1,
    guardCase ?? null),
  criterion('E06.coverage_reported_per_case', 'Every case reports which sections were sent, and the byte estimate that decided it',
    windowCases.length === 6 && windowCases.every(entry => entry.sections_total > 0 && entry.encoding === 'utf8-bytes-estimate'),
    windowCases.map(entry => ({ id: entry.id, mode: entry.mode, covered: entry.sections_covered, total: entry.sections_total, encoding: entry.encoding }))),
  criterion('E06.reader_shows_what_was_read', 'The desktop shows the sections of the turn that just ran, and shows none for an answer read back after a restart',
    readerRun.status === 0 && /PASS context coverage/.test(readerLog),
    { exit_code: readerRun.status ?? null, evidence: (readerLog.match(/PASS context coverage.*/) ?? [null])[0] }),
  criterion('E06.compared_with_the_previous_build', 'The same fixture was run against the core from before the routing change and the two records differ',
    before.status === 'observed' && after.status === 'observed' && before.record?.marker_reached_model === false && after.record?.marker_reached_model === true,
    { before: before.record ? { marker_reached_model: before.record.marker_reached_model, sent_pages: before.record.sent_pages, sent_pages_are_a_prefix: before.record.sent_pages_are_a_prefix, coverage_mode: before.record.coverage_mode } : before.reason,
      after: after.record ? { marker_reached_model: after.record.marker_reached_model, sent_pages: after.record.sent_pages, sent_pages_are_a_prefix: after.record.sent_pages_are_a_prefix, coverage_mode: after.record.coverage_mode } : after.reason }),
]

const tightest = windowCases.filter(entry => entry.margin_estimate_tokens >= 0).sort((left, right) => left.margin_estimate_tokens - right.margin_estimate_tokens)[0]

// ---------------------------------------------------------------------------
// provider fields, from the probe dumps
// ---------------------------------------------------------------------------

const attempts = []
let dumpCount = 0
try {
  for (const name of (await readdir(probeDumpDir)).sort()) {
    if (!name.endsWith('.json')) continue
    try {
      const dump = JSON.parse(await readFile(path.join(probeDumpDir, name), 'utf8'))
      dumpCount++
      if (Array.isArray(dump.attempts)) attempts.push(...dump.attempts)
    } catch {}
  }
} catch {}
await rm(probeDumpDir, { recursive: true, force: true })

const real = attempts.filter(attempt => attempt.loopback === false)
const mock = attempts.filter(attempt => attempt.loopback === true)
const providerField = (used, calls, destinations, definition) => ({
  status: 'observed', used, calls, destinations, definition,
  measured_by: `NODE_OPTIONS=--import "${PROBE_FILE}" patches net.Socket.prototype.connect, net.connect, net.createConnection and tls.connect in every Node process of this run; each process appends its attempts to $ON_NET_PROBE_DIR/<pid>.json, and ${dumpCount} process dump(s) were collected here`,
  reason: null,
})
const realProviderField = providerField(real.length > 0, real.length, [...new Set(real.map(TARGET_OF))].sort(),
  'a TCP connect attempt to a destination that is neither a loopback address nor a local unix socket. A real model provider is one instance of that class')
const mockProviderField = providerField(mock.length > 0, mock.length, [...new Set(mock.map(TARGET_OF))].sort(),
  "a TCP connect attempt to a loopback address or a local unix socket. This ticket's model fixtures are this class")

const reportFiles = [
  { path: TAP_FILE, sha256: digest(matrixLog) },
  { path: READER_FILE, sha256: digest(readerLog) },
  { path: PROBE_FILE, sha256: digest(NETWORK_PROBE_SOURCE) },
]
for (const name of [`${COMPARISON_DIR}/before.json`, `${COMPARISON_DIR}/after.json`]) {
  try { reportFiles.push({ path: name, sha256: digest(await readFile(path.join(out, name))) }) } catch {}
}
// matrix.json is written by the recorded command, so it is part of the report.
try { reportFiles.push({ path: MATRIX_FILE, sha256: digest(await readFile(matrixPath)) }) } catch {}

const NOT_COVERED = [
  'The budget is a UTF-8 byte estimate with one byte counted as one token (crates/notebook-core/src/context_plan.rs). No provider tokenizer ran, so nothing here says how many tokens a real endpoint would count.',
  'No real model answered: the measured provider class is the loopback fixture. This receipt says nothing about answer quality, and "the request fitted" is a statement about this estimate, verified by the endpoint that received it.',
  'The desktop shows the coverage of the turn that has just run. The plan is not stored with the answer (that needs a column on messages, which is not part of this ticket), so reopening a session shows the answer without it. tests/ui-context-coverage.mjs asserts that boundary instead of hiding it.',
  'The comparison against the previous build uses a core compiled from the revision before 6be06bc in a separate target directory. Both binaries are recorded by digest, but they were built at different times.',
  'The injected probe observes Node sockets. The Rust core opens its own connections, which this instrument cannot see, so real_provider.used=false is a statement about the Node side of this run.',
  'T06 depends_on T01, and T01 is not closed. This receipt records that T01-B landed the five-field receipt contract and its CI step; it does not claim that T01 is done.',
  'Every command here ran on Windows x64. No other platform was exercised.',
  tightest ? `The tightest case that still fitted was ${tightest.id} with an estimated margin of ${tightest.margin_estimate_tokens} bytes (window ${tightest.window}). "Fitted" means the endpoint accepted the body, not that a differently-tokenizing endpoint would.` : 'No window case reported a margin.',
]

const snapshotField = observeSnapshot()
const toolchainField = observeToolchain()
const fixtureHashField = observeFixtureHash()
const contractFields = [
  ['snapshot', snapshotField], ['toolchain', toolchainField], ['fixture_hash', fixtureHashField],
  ['real_provider', realProviderField], ['report_hash', { status: 'observed', files: reportFiles, id: digest(JSON.stringify(reportFiles)), observed_by: `sha256 of each artifact written to <out>: ${reportFiles.map(file => file.path).join(', ')}`, reproduce: ['sha256 of each file in files[]', 'id = sha256(JSON.stringify(files))'], reason: null }],
]
const contract = {
  signature: 'test_receipt(snapshot,toolchain,fixture_hash,real_provider,report_hash)',
  required: contractFields.map(([name]) => name),
  observed: contractFields.filter(([, field]) => field.status === 'observed').map(([name]) => name),
  not_run: contractFields.filter(([, field]) => field.status !== 'observed').map(([name, field]) => `${name}: ${field.reason || 'no reason recorded'}`),
  complete: contractFields.every(([, field]) => field.status === 'observed'),
}

const passed = criteria.every(entry => entry.status === 'PASS')
const receipt = {
  schema: 2, task: 'T06', evaluation: 'E06', platform: process.platform, arch: process.arch,
  node: process.version, recorded_at: new Date().toISOString(),
  protocol: '4K/8K/长窗下中英+长历史，答案置首页/末页，mock 端拒绝超预算体；对比现版。',
  commands: [
    { what: 'protocol matrix, endpoint-enforced budget, measured', command: ['node', ...matrixCommand], exit_code: matrixRun.status ?? null, log: TAP_FILE, log_sha256: digest(matrixLog) },
    { what: 'desktop reader assertion (real Electron app)', command: ['node', ...readerCommand], exit_code: readerRun.status ?? null, log: READER_FILE, log_sha256: digest(readerLog) },
    before.command ? { what: 'same fixture against the core from before the routing change', command: before.command, exit_code: before.exit_code, log: `${COMPARISON_DIR}/before.log` } : null,
    after.command ? { what: 'same fixture against the current core', command: after.command, exit_code: after.exit_code, log: `${COMPARISON_DIR}/after.log` } : null,
  ].filter(Boolean),
  inputs: files, input_fingerprint: inputFingerprint, blocked,
  core_binary: await observeBinary('current', core),
  before_binary: await observeBinary('before', beforeCore),
  criteria,
  measured_cases: matrix.cases ?? [],
  comparison: { before, after },
  snapshot: snapshotField, toolchain: toolchainField, fixture_hash: fixtureHashField,
  real_provider: realProviderField, mock_provider: mockProviderField,
  report_hash: contractFields.find(([name]) => name === 'report_hash')[1],
  contract, not_covered: NOT_COVERED,
  verdict: passed ? 'passed' : 'failed',
  scope: 'T06 / E06: notebook chat context budget, long-document routing, endpoint-enforced budget, desktop coverage reader',
}
await writeFile(path.join(out, 'receipt.tmp'), JSON.stringify(receipt, null, 2) + '\n')
await rename(path.join(out, 'receipt.tmp'), path.join(out, 'receipt.json'))
console.log(`E06 ${receipt.verdict} → ${out}`)
for (const entry of criteria) console.log(`  ${entry.status} ${entry.id}`)
for (const line of contract.not_run) console.log(`  contract not_run ${line}`)
process.exitCode = passed ? 0 : 1
