// T23-A slice: accept one identified Windows candidate installer on a clean per-user
// setup, then leave the machine clean again.
//
// What it does, in order, and what it refuses to assume:
//
//   identity   hash the installer bytes (never an inferred value), prove it is an
//              NSIS package, and prove its file name carries the commit under test.
//   install    install it per user, into a temporary directory, with no elevation,
//              then read the *packaged* sidecar out of the installed payload and
//              compare its SHA-256 with the core this working tree built.
//   import     launch the installed application on a temporary data directory and
//              profile, import a two-page PDF through the real file-picker bridge,
//              and record the source, the stored original and the index state.
//   restart    close the application, launch it again, and re-read all three.
//   control    launch a third time on an *empty* data directory: the notebook and the
//              source must be absent, which is what makes the restart observations
//              evidence about persisted state instead of about a live process.
//   uninstall  run the installed uninstaller silently, then check that the install
//              directory, the registry record and any new shortcut are gone.
//
// Exit codes: 0 passed, 1 failed, 2 not_run (wrong platform or a missing prerequisite).
// A not_run is never a pass. Every phase writes into <work-dir>/state.json so a
// single phase can be re-run against the same installation.
//
// Deliberately not covered: see NOT_COVERED in the receipt.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'
import { pdfFixture } from '../tests/pdf-fixture.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'Usage: node scripts/verify-windows-install.mjs --installer <setup.exe> [--core <open-notebook-core.exe>] [--commit <short-sha>] [--expect-installer-sha256 <hex>] [--phases identity,install,import,restart,control,uninstall] [--work-dir <dir>] [--out <receipt-dir>] [--keep]'
const APP_ID = 'org.opennotebook.rust.desktop'
const PRODUCT_NAME = 'Open Notebook Rust'
// electron-builder derives the NSIS application GUID as UUIDv5(appId, ELECTRON_BUILDER_NS_UUID)
// (app-builder-lib/out/targets/nsis/NsisTarget.js:49,261). Recomputing it here lets the harness
// name the exact registry keys the installer writes, instead of guessing them.
const NSIS_NAMESPACE = '50e065bc-3134-11e6-9bab-38c9862bdaf3'
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${uuidV5(APP_ID, NSIS_NAMESPACE)}`
const INSTALL_MARKER_KEY = `HKCU\\Software\\${uuidV5(APP_ID, NSIS_NAMESPACE)}`
const MACHINE_MARKER_KEY = `HKLM\\Software\\${uuidV5(APP_ID, NSIS_NAMESPACE)}`
const ALL_PHASES = ['identity', 'install', 'import', 'restart', 'control', 'uninstall']

const NOT_COVERED = [
  'One machine, one user account, one architecture (windows-x64). No other account, no other CPU architecture and no other operating system was exercised.',
  'Code signing: the candidate is unsigned (CSC_IDENTITY_AUTO_DISCOVERY=false), so nothing here says anything about signature validity, publisher identity or SmartScreen behaviour.',
  'Upgrade, downgrade and rollback: this installs one candidate over nothing. Re-installing a newer version over this one, and uninstalling back to it, are not tested.',
  'Broken or truncated installers, an interrupted install, a read-only target directory and a full disk are out of scope (E23 lists them; this ticket does not).',
  'The Rust core and the renderer are exercised only through the flows below. DOCX/OCR/audio imports, model conversations and workspace backup/restore are not verified here; tests/packaged-smoke.test.mjs covers some of that on the unpacked build.',
  'Index state is read from the workspace API and a local text-mode search. No embedding provider runs, so vector index state is not covered.',
  'Uninstall cleanliness is checked for the paths this harness knows about (install directory, HKCU/HKLM records, shortcut directories, the two roaming/local product directories). Anything written elsewhere on the machine is not enumerated.',
]

const options = readOptions(process.argv.slice(2))
const phases = new Set(options.phases ? options.phases.split(',').map(value => value.trim()).filter(Boolean) : ALL_PHASES)
const checks = []
const notes = []
const blocked = []
const phaseErrors = []
const phasesRan = []
const phasesNotRun = []
const state = { workDir: options.workDir, installDir: '', installedByHarness: false, app: null }
const LABEL = { passed: 'PASS', failed: 'FAIL', not_checked: 'NOTE' }

function uuidV5(name, namespace) {
  const bytes = Buffer.from(namespace.replace(/-/g, ''), 'hex')
  const digest = createHash('sha1').update(bytes).update(Buffer.from(name, 'utf8')).digest().subarray(0, 16)
  digest[6] = (digest[6] & 0x0f) | 0x50
  digest[8] = (digest[8] & 0x3f) | 0x80
  const hex = digest.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function readOptions(argv) {
  const parsed = {}
  const known = { '--installer': 'installer', '--core': 'core', '--commit': 'commit', '--expect-installer-sha256': 'expectInstallerSha256', '--phases': 'phases', '--work-dir': 'workDir', '--out': 'out', '--timeout-ms': 'timeoutMs' }
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]
    if (name === '--keep') { parsed.keep = true; continue }
    if (name === '--help') { console.log(USAGE); process.exit(0) }
    const key = known[name]
    const value = argv[index + 1]
    if (!key || value === undefined || value.startsWith('--')) throw new Error(`Unexpected argument "${name}". ${USAGE}`)
    parsed[key] = value
    index++
  }
  return parsed
}

function pass(id, detail, extra) { record(id, 'passed', detail, extra) }
function fail(id, detail, extra) { record(id, 'failed', detail, extra) }
function note(detail) { notes.push(detail); console.log(`NOTE ${detail}`) }
// A blocked phase is a not_run: it must never let the whole run report "passed".
// Every phase returns false on those early exits; main() turns that into exit code 2.
function blocked_(detail) { blocked.push(detail); console.log(`BLOCKED ${detail}`) }

function record(id, status, detail, extra = {}) {
  checks.push({ id, status, detail, ...extra })
  console.log(`${LABEL[status]} ${id}: ${detail}`)
}

// A hard failure stops the remaining phases; checks still accumulate for the receipt.
class PhaseError extends Error {}

const show = value => typeof value === 'string' ? value : JSON.stringify(value)
async function expect(id, condition, detail, extra) {
  if (condition) pass(id, detail, extra)
  else { fail(id, detail, extra); throw new PhaseError(`${id}: ${detail}`) }
}

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }

async function sha256File(filename) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk)
  return hash.digest('hex')
}

async function readPrefix(filename, bytes) {
  const chunks = []
  let total = 0
  const stream = createReadStream(filename, { start: 0, end: bytes - 1 })
  for await (const chunk of stream) { chunks.push(chunk); total += chunk.length }
  return Buffer.concat(chunks, total)
}

async function exists(filename) { try { await access(filename); return true } catch { return false } }
async function listDir(dir) { try { return await readdir(dir) } catch { return [] } }

function run(command, args, { timeoutMs = 120_000, cwd = root } = {}) {
  return new Promise(resolve => {
    const started = Date.now()
    const finish = result => resolve({ stdout: '', stderr: '', error: '', ...result, durationMs: Date.now() - started })
    const onExit = (error, stdout, stderr) => {
      const code = !error ? 0 : typeof error.code === 'number' ? error.code : 1
      finish({ code, stdout: String(stdout), stderr: String(stderr), error: error ? error.message : '' })
    }
    try {
      execFile(command, args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, onExit)
    } catch (error) {
      // Node throws synchronously when CreateProcess itself fails, for example for a file
      // that is not an executable image. That is a failed command, not a harness error, so
      // it must arrive as an exit code the phase can assert on.
      finish({ code: 1, error: error.message })
    }
  })
}

async function regQuery(key, value) {
  const args = ['query', key]
  if (value) args.push('/v', value)
  const result = await run('reg.exe', args, { timeoutMs: 15_000 })
  if (result.code !== 0) return null
  const line = result.stdout.split(/\r?\n/).filter(row => value ? row.trim().startsWith(value) : false)
  const values = {}
  for (const row of result.stdout.split(/\r?\n/)) {
    const match = row.match(/^\s{4}(\S+)\s+REG_\w+\s+(.*)$/)
    if (match) values[match[1]] = match[2]
  }
  if (value) return values[value] ?? null
  return Object.keys(values).length ? values : null
}

async function isElevated() {
  const result = await run('whoami.exe', ['/groups'], { timeoutMs: 15_000 })
  return /S-1-16-12288/.test(result.stdout)
}

async function shortcutSnapshot() {
  const roots = [path.join(os.homedir(), 'Desktop'), path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs')]
  const found = []
  async function walk(dir, depth = 0) {
    if (depth > 4) return
    for (const entry of await listDir(dir)) {
      const full = path.join(dir, entry)
      let info
      try { info = await stat(full) } catch { continue }
      if (info.isDirectory()) await walk(full, depth + 1)
      else if (entry.toLowerCase().endsWith('.lnk')) found.push(full)
    }
  }
  for (const dir of roots) await walk(dir)
  return found.sort()
}

async function closeApp(app, timeout = 15_000) {
  const launcher = app.process()
  let watchdog
  const timeLimit = new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error('the installed app did not exit normally before the shutdown deadline')), timeout) })
  const alive = () => launcher.pid && launcher.exitCode === null && launcher.signalCode === null
  try {
    await Promise.race([app.close(), timeLimit])
    return { exitCode: launcher.exitCode, timedOut: false }
  } catch (error) {
    if (alive()) await run('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F'], { timeoutMs: 15_000 }).catch(() => {})
    throw error
  } finally { clearTimeout(watchdog) }
}

async function loadState() {
  try {
    const raw = JSON.parse(await readFile(path.join(state.workDir, 'state.json'), 'utf8'))
    Object.assign(state, raw, { workDir: raw.workDir || state.workDir })
  } catch { /* The first phase creates it. */ }
}

async function saveState(extra = {}) {
  const { app, ...rest } = state
  await mkdir(state.workDir, { recursive: true })
  await writeFile(path.join(state.workDir, 'state.json'), JSON.stringify({ ...rest, ...extra }, null, 2) + '\n')
}

// --- launching the installed application -------------------------------------

async function launchInstalled({ profile, dataDir, tag }) {
  const executable = state.executable || path.join(state.installDir, `${PRODUCT_NAME}.exe`)
  const env = { ...process.env, ON_DATA_DIR: dataDir }
  delete env.ON_CORE_BIN
  delete env.ON_DEV_URL
  delete env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({ executablePath: executable, args: [`--user-data-dir=${profile}`], env, timeout: 30_000 })
  state.app = app
  const runtime = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, resources: process.resourcesPath, profile: app.getPath('userData'), electron: process.versions.electron }))
  await expect(`${tag}-packaged`, runtime.packaged === true, `installed app reports isPackaged=true (electron ${runtime.electron})`, { observed: runtime })
  await expect(`${tag}-resources`, path.normalize(runtime.resources) === path.join(state.installDir, 'resources'),
    `${tag}: the running process loads resources from the install directory (${runtime.resources})`, { observed: runtime.resources })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(20_000)
  await page.waitForURL('notebook://app/index.html')
  const core = await page.evaluate(() => window.notebook.runtime())
  await expect(`${tag}-core`, core.state === 'ready', `${tag}: bundled Rust core is ready (${core.state})`, { observed: core })
  return { app, page, runtime }
}

async function closeAndWait(tag) {
  const app = state.app
  if (!app) return
  state.app = null
  try {
    const closed = await closeApp(app)
    pass(`${tag}-closed`, `${tag}: the installed app exited on its own with code ${closed.exitCode}`)
  } catch (error) {
    fail(`${tag}-closed`, `${tag}: ${error.message}`)
    throw new PhaseError(error.message)
  }
}

const notebookRequest = (page, method, requestPath, body) =>
  page.evaluate(([method, requestPath, body]) => window.notebook.request(method, requestPath, body), [method, requestPath, body])

async function importPdfThroughUi(app, page, pdfPath) {
  const title = '安装版 PDF 验收'
  await page.getByRole('button', { name: '创建第一本笔记本', exact: true }).click()
  await page.getByLabel('笔记本名称').fill(title)
  await page.getByRole('button', { name: '创建笔记本', exact: true }).click()
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
  // Only the file-picker result is replaced; the utility process, the Rust core, the
  // SQLite workspace and the stored original are the real ones.
  await app.evaluate(({ dialog }, filename) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] }) }, pdfPath)
  await page.getByRole('button', { name: '添加资料', exact: true }).click()
  await page.getByRole('button', { name: /选择要添加的文件/ }).click()
  await page.getByRole('dialog', { name: '添加研究资料' }).getByRole('button', { name: '添加资料', exact: true }).click()
  const filename = path.basename(pdfPath)
  try {
    await page.getByRole('button', { name: `资料上下文：${filename}（全文）`, exact: true }).waitFor()
  } catch (error) {
    const details = await page.getByRole('dialog').innerText({ timeout: 1_000 }).catch(() => '')
    throw new Error(`the installed build did not list the imported PDF. ${details}`, { cause: error })
  }
  const [notebook] = await notebookRequest(page, 'GET', '/api/notebooks')
  return { title, notebook, filename }
}

async function readSourceState(page, notebookId, sourceId) {
  const workspace = await notebookRequest(page, 'GET', `/api/notebooks/${notebookId}/workspace`)
  const source = (workspace.sources || []).find(entry => entry.id === sourceId) || (workspace.sources || [])[0] || null
  const library = await notebookRequest(page, 'GET', '/api/sources?kind=pdf')
  return { source, workspace, library: (library.items || library || []).map(entry => ({ id: entry.id, title: entry.title, status: entry.status, chunk_count: entry.chunk_count })) }
}

async function searchProbe(page, notebookId, query) {
  // Two surfaces answer the same query and disagree about their record shape: the
  // library search (selected by kinds/notebook_ids/offset) answers one hit per
  // kind+record with `kind` and `id` = the record id, while the notebook-scoped search
  // returns evidence::search_hit records whose `id` is the chunk id and whose
  // `source_id` names the record. Ask both, so the receipt shows which of them still
  // knows the imported source, and assert on each explicitly.
  const library = await notebookRequest(page, 'POST', '/api/search', { notebook_id: notebookId, query, mode: 'text', kinds: ['source'] })
  const scoped = await notebookRequest(page, 'POST', '/api/search', { notebook_id: notebookId, query, mode: 'text' })
  return {
    library: { mode: library.mode, total_count: library.total_count, hits: (library.results || []).map(hit => `${hit.kind}:${hit.id}`) },
    notebook_scope: { mode: scoped.mode, hits: (scoped.results || []).map(hit => `${hit.source_id}#${hit.id}@${hit.page ?? 'no page'}`) },
  }
}
const libraryKnows = (probe, sourceId) => probe.library.hits.includes(`source:${sourceId}`)
const notebookScopeKnows = (probe, sourceId) => probe.notebook_scope.hits.some(hit => hit.startsWith(`${sourceId}#`))

// --- phases ------------------------------------------------------------------

async function phaseIdentity() {
  const installerPath = path.resolve(options.installer)
  state.installerPath = installerPath
  await saveState()
  if (!(await exists(installerPath))) {
    blocked_(`no installer at ${installerPath}`)
    return false
  }
  const info = await stat(installerPath)
  const digest = await sha256File(installerPath)
  const isPe = (await readPrefix(installerPath, 2)).toString('latin1') === 'MZ'
  // NSIS writes its "Nullsoft Install System" banner into the stub, well inside the
  // first few MiB; scanning the whole 200 MB package would only cost memory.
  const isNsis = (await readPrefix(installerPath, 4 * 1024 * 1024)).includes(Buffer.from('Nullsoft'))
  const name = path.basename(installerPath)
  state.installerSha256 = digest
  state.installerSize = info.size
  state.installerName = name
  await saveState()
  pass('installer-identity', `${name} is ${info.size} bytes, sha256 ${digest}`, { artifact: { name, size: info.size, sha256: digest, path: installerPath } })
  await expect('installer-is-nsis', isPe && isNsis, `the candidate is a PE/NSIS package (MZ header ${isPe}, Nullsoft marker ${isNsis})`)
  if (options.expectInstallerSha256) {
    await expect('installer-sha256-pinned', digest === options.expectInstallerSha256.toLowerCase(),
      `measured sha256 ${digest} matches the pinned value ${options.expectInstallerSha256}`, { measured: digest, expected: options.expectInstallerSha256 })
  } else {
    note('installer-sha256-pinned: no --expect-installer-sha256 given, so the digest above is recorded but not compared')
  }
  if (options.commit) {
    await expect('installer-names-commit', name.includes(options.commit),
      `${name} carries the commit it was built from (${options.commit})`, { name, commit: options.commit })
  } else {
    note('installer-names-commit: no --commit given, so the artifact name was not tied to a commit')
  }
  if (options.core) {
    const corePath = path.resolve(options.core)
    if (!(await exists(corePath))) { blocked_(`no built core at ${corePath}`); return false }
    const coreDigest = await sha256File(corePath)
    pass('built-core-identity', `expected sidecar ${corePath} is ${coreDigest}`, { built_core: { path: corePath, sha256: coreDigest, size: (await stat(corePath)).size } })
    state.kernel = { path: corePath, sha256: coreDigest }
    await saveState()
  } else {
    note('built-core-identity: no --core given, so the packaged sidecar cannot be tied to this working tree')
  }
}

async function phaseInstall() {
  await loadState()
  const installerPath = state.installerPath
  if (!installerPath || !(await exists(installerPath))) { blocked_('install: no installer recorded by the identity phase'); return false }
  await expect('not-elevated', !(await isElevated()), 'the acceptance runs without administrator rights')
  const machineMarker = await regQuery(MACHINE_MARKER_KEY, 'InstallLocation')
  if (machineMarker) {
    blocked_(`a per-machine installation already exists at ${machineMarker} (${MACHINE_MARKER_KEY}); a silent install would try to elevate, so this harness stops here`)
    return false
  }
  const perUserMarker = await regQuery(INSTALL_MARKER_KEY, 'InstallLocation')
  const uninstallBefore = await regQuery(UNINSTALL_KEY)
  if (perUserMarker || uninstallBefore) note(`a previous per-user record exists (${perUserMarker || 'install marker absent'}; uninstall record ${uninstallBefore ? 'present' : 'absent'}); the installer will reuse that location`)
  const shortcutsBefore = await shortcutSnapshot()
  const profileBefore = { roaming: await exists(path.join(process.env.APPDATA || '', PRODUCT_NAME)), local: await exists(path.join(process.env.LOCALAPPDATA || '', PRODUCT_NAME)) }
  const installDir = path.join(state.workDir, 'install', 'OpenNotebookRust')
  await mkdir(path.dirname(installDir), { recursive: true })
  // /S silent, /currentuser forces the per-user branch (so the silent upgrade path in
  // installer.nsi that can request elevation is unreachable), /D= must stay last and unquoted.
  const args = ['/S', '/currentuser', `/D=${installDir}`]
  const result = await run(installerPath, args, { timeoutMs: Number(options.timeoutMs || 900_000) })
  // Arm the cleanup before asserting anything about the payload: once the installer
  // has run, the machine is already changed, and a failing sidecar or notice check
  // must still lead to an uninstall rather than to a half-installed machine. The
  // shortcut and profile snapshots are taken here for the same reason: the uninstall
  // phase compares against them, and a missing "before" list would make that
  // comparison pass without checking anything.
  const registered = await regQuery(UNINSTALL_KEY)
  state.installedByHarness = true
  state.installDir = (registered?.InstallLocation || await regQuery(INSTALL_MARKER_KEY, 'InstallLocation') || installDir).trim()
  state.executable = path.join(state.installDir, `${PRODUCT_NAME}.exe`)
  state.shortcuts_before = shortcutsBefore
  state.shortcuts_after_install = await shortcutSnapshot()
  state.profile_before = profileBefore
  await saveState()
  await expect('installer-exit', result.code === 0, `the silent installer exited with code ${result.code} after ${result.durationMs} ms`, { observed: result })
  await expect('uninstall-record-per-user', Boolean(registered), `the installer wrote its uninstall record to HKCU (${UNINSTALL_KEY})`, { observed: registered })
  const resolved = state.installDir
  await expect('install-location-temporary', resolved && path.resolve(resolved).toLowerCase().startsWith(path.resolve(state.workDir).toLowerCase()),
    `the install landed under the temporary work directory (${resolved})`, { observed: resolved })
  const machineAfter = await regQuery(`HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${uuidV5(APP_ID, NSIS_NAMESPACE)}`)
  await expect('no-machine-record', !machineAfter, 'no machine-level uninstall record was created (per-user install)')
  const entries = await listDir(resolved)
  const executable = path.join(resolved, `${PRODUCT_NAME}.exe`)
  await expect('installed-executable', await exists(executable), `the installed launcher exists at ${executable}`, { observed: entries })
  const sidecar = path.join(resolved, 'resources', 'core', 'open-notebook-core.exe')
  await expect('installed-sidecar', await exists(sidecar), `the installed payload carries its Rust sidecar at resources/core/open-notebook-core.exe`)
  const sidecarDigest = await sha256File(sidecar)
  if (state.kernel?.sha256) {
    await expect('packaged-sidecar-matches-build', sidecarDigest === state.kernel.sha256,
      `the installed sidecar is byte-identical to the core built from this working tree (${sidecarDigest})`,
      { measured: sidecarDigest, expected: state.kernel.sha256 })
  } else {
    note(`packaged-sidecar-matches-build: the installed sidecar hashes to ${sidecarDigest}, but no --core was given, so it is not tied to this working tree`)
  }
  const notice = path.join(resolved, 'resources', 'licenses', 'tesseract-Apache-2.0.txt')
  note(await exists(notice)
    ? `the installed payload also carries resources/licenses/tesseract-Apache-2.0.txt (sha256 ${await sha256File(notice)}); scripts/verify-bundled-licenses.mjs checks that notice in detail`
    : 'resources/licenses/tesseract-Apache-2.0.txt is missing from the installed payload; scripts/verify-bundled-licenses.mjs reports that separately')
  state.installDir = resolved
  state.executable = executable
  state.installedByHarness = true
  state.installedSidecarSha256 = sidecarDigest
  await saveState()
  pass('install-per-user', `installed per user into ${resolved} without elevation; new shortcuts: ${state.shortcuts_after_install.filter(entry => !shortcutsBefore.includes(entry)).length}`, { installed: { dir: resolved, sidecar_sha256: sidecarDigest } })
}

async function phaseImport() {
  await loadState()
  if (!state.installDir) { blocked_('import: nothing is installed'); return false }
  const dataDir = path.join(state.workDir, 'data')
  const profile = path.join(state.workDir, 'profile')
  const pdfPath = path.join(state.workDir, 'fixtures', '双页研究资料.pdf')
  await mkdir(path.dirname(pdfPath), { recursive: true })
  await writeFile(pdfPath, pdfFixture())
  const fixtureDigest = await sha256File(pdfPath)
  const { app, page } = await launchInstalled({ profile, dataDir, tag: 'import' })
  const { title, notebook, filename } = await importPdfThroughUi(app, page, pdfPath)
  const { source, library } = await readSourceState(page, notebook.id, '')
  await expect('import-source-listed', Boolean(source), `the workspace lists the imported source (${filename})`, { observed: library })
  await expect('import-source-ready', source.status === 'ready' && source.chunk_count > 0,
    `the source is ready and its text was chunked into the index (status ${source.status}, ${source.chunk_count} chunks)`, { observed: source })
  const asset = path.join(dataDir, 'assets', `${source.id}.pdf`)
  const assetDigest = await sha256File(asset)
  await expect('import-original-bytes', assetDigest === fixtureDigest,
    `the stored original is byte-identical to the imported PDF (${assetDigest})`, { measured: assetDigest, expected: fixtureDigest })
  const search = await searchProbe(page, notebook.id, 'Experimental validation')
  await expect('import-index-library-queryable', libraryKnows(search, source.id),
    `the library index answers with source:${source.id} (${show(search.library)})`, { observed: search })
  await expect('import-index-notebook-queryable', notebookScopeKnows(search, source.id),
    `the notebook-scoped index returns a chunk of that source (${show(search.notebook_scope)})`, { observed: search })
  await page.locator('.source-open').filter({ hasText: filename }).click()
  const viewer = page.getByRole('dialog')
  await viewer.getByText('第 1 页', { exact: true }).waitFor()
  await viewer.getByText('第 2 页', { exact: true }).waitFor()
  await viewer.getByText(/Experimental validation on page two\./).waitFor()
  await viewer.getByText(/研究备忘/).waitFor()
  pass('import-reader', 'the reader renders both pages, including the GBK-mapped page-two text, from the installed build')
  await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
  await closeAndWait('import')
  state.dataDir = dataDir
  state.profileDir = profile
  state.imported = { notebookId: notebook.id, notebookTitle: title, sourceId: source.id, filename, status: source.status, chunk_count: source.chunk_count, asset, asset_sha256: assetDigest, fixture_sha256: fixtureDigest, search }
  await saveState()
}

async function phaseRestart() {
  await loadState()
  if (!state.imported) { blocked_('restart: nothing was imported in this work directory'); return false }
  const { app, page } = await launchInstalled({ profile: state.profileDir, dataDir: state.dataDir, tag: 'restart' })
  await page.getByRole('heading', { name: state.imported.notebookTitle, exact: true }).waitFor()
  await page.getByRole('button', { name: `资料上下文：${state.imported.filename}（全文）`, exact: true }).waitFor()
  const { source, library } = await readSourceState(page, state.imported.notebookId, state.imported.sourceId)
  await expect('restart-source-listed', Boolean(source) && source.id === state.imported.sourceId,
    `after the restart the source is still in the same notebook (${library.map(entry => entry.id).join(', ') || 'no sources'})`, { observed: library })
  await expect('restart-source-ready', source.status === state.imported.status && source.chunk_count === state.imported.chunk_count,
    `status and chunk count are unchanged (${source.status}, ${source.chunk_count} chunks; before: ${state.imported.status}, ${state.imported.chunk_count})`, { observed: source })
  const assetDigest = await sha256File(state.imported.asset)
  await expect('restart-original-bytes', assetDigest === state.imported.fixture_sha256,
    `the stored original still reads back byte-identical (${assetDigest})`, { measured: assetDigest, expected: state.imported.fixture_sha256 })
  const search = await searchProbe(page, state.imported.notebookId, 'Experimental validation')
  await expect('restart-index-library-queryable', libraryKnows(search, state.imported.sourceId),
    `the library index still answers for the source after the restart (${show(search.library)})`, { observed: search })
  await expect('restart-index-notebook-queryable', notebookScopeKnows(search, state.imported.sourceId),
    `the notebook-scoped index still returns a chunk of that source after the restart (${show(search.notebook_scope)})`, { observed: search })
  await page.locator('.source-open').filter({ hasText: state.imported.filename }).click()
  await page.getByRole('dialog').getByText(/Experimental validation on page two\./).waitFor()
  await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
  pass('restart-reader', 'the reader still renders the page-two text after the restart')
  await closeAndWait('restart')
  state.restarted = { chunk_count: source.chunk_count, asset_sha256: assetDigest, search }
  await saveState()
}

async function phaseControl() {
  await loadState()
  if (!state.imported) { blocked_('control: nothing was imported in this work directory'); return false }
  const dataDir = path.join(state.workDir, 'control-data')
  const profile = path.join(state.workDir, 'control-profile')
  await mkdir(dataDir, { recursive: true })
  const { page } = await launchInstalled({ profile, dataDir, tag: 'control' })
  const notebooks = await notebookRequest(page, 'GET', '/api/notebooks')
  await expect('control-empty-workspace', (notebooks || []).length === 0,
    `an empty data directory yields no notebook, so the restart observations came from the temporary data directory (${show(notebooks)})`, { observed: notebooks })
  const library = await notebookRequest(page, 'GET', '/api/sources?kind=pdf')
  const items = library.items || library || []
  await expect('control-no-source', !items.some(entry => entry.id === state.imported.sourceId),
    `the imported source id does not appear anywhere else (${show(items.map(entry => entry.id))})`, { observed: items.map(entry => entry.id) })
  await closeAndWait('control')
}

async function phaseUninstall() {
  await loadState()
  if (!state.installedByHarness || !state.installDir) { blocked_('uninstall: this work directory records no install made by this harness, so nothing was removed'); return false }
  const registered = await regQuery(UNINSTALL_KEY)
  const uninstallerExe = (registered?.UninstallString || '').match(/^"([^"]+)"/)?.[1]
    || path.join(state.installDir, `Uninstall ${PRODUCT_NAME}.exe`)
  await expect('uninstaller-present', await exists(uninstallerExe), `the installed uninstaller is present at ${uninstallerExe}`)
  const result = await run(uninstallerExe, ['/S', '/currentuser'], { timeoutMs: 300_000 })
  const deadline = Date.now() + 120_000
  let remainingDir = true
  while (Date.now() < deadline) {
    remainingDir = await exists(state.installDir)
    const record = await regQuery(UNINSTALL_KEY)
    if (!remainingDir && !record) break
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  const record = await regQuery(UNINSTALL_KEY)
  const marker = await regQuery(INSTALL_MARKER_KEY, 'InstallLocation')
  const leftovers = await listDir(state.installDir)
  await expect('uninstall-directory-removed', !remainingDir && leftovers.length === 0,
    `the install directory is gone (${state.installDir}${leftovers.length ? `; ${leftovers.length} entries left: ${leftovers.slice(0, 8).join(', ')}` : ''})`, { observed: leftovers })
  await expect('uninstall-registry-removed', !record && !marker,
    `the HKCU uninstall record and install marker are gone (uninstaller exit ${result.code} after ${result.durationMs} ms)`, { observed: { record, marker, exit: result.code } })
  const machineRecord = await regQuery(`HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${uuidV5(APP_ID, NSIS_NAMESPACE)}`)
  await expect('uninstall-no-machine-record', !machineRecord, 'no machine-level record was left behind')
  const shortcutsAfter = await shortcutSnapshot()
  if (!Array.isArray(state.shortcuts_before) || !Array.isArray(state.shortcuts_after_install)) {
    blocked_('uninstall: the pre-install shortcut snapshot is missing, so shortcut removal was not checked')
  } else {
    const added = state.shortcuts_after_install.filter(entry => !state.shortcuts_before.includes(entry))
    const stillThere = added.filter(entry => shortcutsAfter.includes(entry))
    await expect('uninstall-shortcuts-removed', stillThere.length === 0,
      `every shortcut the installer added was removed (${added.length} added: ${added.map(entry => path.basename(entry)).join(', ') || 'none'})`, { observed: { added, still_there: stillThere } })
  }
  const profileAfter = { roaming: await exists(path.join(process.env.APPDATA || '', PRODUCT_NAME)), local: await exists(path.join(process.env.LOCALAPPDATA || '', PRODUCT_NAME)) }
  const profileLeft = Object.entries(profileAfter).filter(([key, value]) => value && !state.profile_before?.[key]).map(([key]) => key)
  await expect('uninstall-no-new-product-directory', profileLeft.length === 0,
    `no new %APPDATA%/%%LOCALAPPDATA% directory named ${PRODUCT_NAME} appeared (roaming ${profileAfter.roaming}, local ${profileAfter.local})`, { observed: { profileBefore: state.profile_before, profileAfter } })
  pass('uninstall-clean', 'install directory, registry records and shortcuts are all gone')
  state.uninstalled = true
  await saveState()
}

const PHASE_RUNNERS = { identity: phaseIdentity, install: phaseInstall, import: phaseImport, restart: phaseRestart, control: phaseControl, uninstall: phaseUninstall }

async function main() {
  for (const phase of phases) if (!ALL_PHASES.includes(phase)) throw new Error(`Unknown phase "${phase}". ${USAGE}`)
  if (process.platform !== 'win32') {
    console.log('BLOCKED this acceptance installs a Windows NSIS candidate')
    blocked.push('the host is not Windows')
    return status()
  }
  if (!options.installer && phases.has('identity')) throw new Error(`--installer is required. ${USAGE}`)
  state.workDir = path.resolve(options.workDir || await mkdtemp(path.join(os.tmpdir(), 'on-t23a-')))
  if (!options.workDir) note(`work-dir: using the temporary directory ${state.workDir}`)
  await mkdir(state.workDir, { recursive: true })
  let failure = null
  for (const phase of ALL_PHASES) {
    if (!phases.has(phase)) continue
    if (failure && phase !== 'uninstall') { note(`${phase}: skipped because ${failure.phase} failed first`); phasesNotRun.push(phase); continue }
    console.log(`\n--- ${phase}${failure ? ' (cleanup after failure)' : ''} ---`)
    try {
      const ran = await PHASE_RUNNERS[phase]()
      if (ran === false) phasesNotRun.push(phase)
      else phasesRan.push(phase)
    } catch (error) {
      phaseErrors.push(`${phase}: ${error.message}`)
      if (!failure) failure = { phase, message: error.message }
      else note(`${phase}: also failed (${error.message})`)
    }
  }
  if (failure) fail('phase-completed', `the ${failure.phase} phase failed: ${failure.message}`)
  return status()
}

async function status() {
  const failed = checks.some(check => check.status === 'failed') || phaseErrors.length > 0
  // A requested phase that never ran makes the whole run a not_run: "we could not
  // check this" must never be reported as "this passed".
  const state_ = failed ? 'failed' : phasesNotRun.length ? 'not_run' : checks.length ? 'passed' : 'not_run'
  const receipt = {
    schema: 1, task: 'T23-A', evaluation: 'E23', platform: process.platform, arch: process.arch, node: process.version,
    recorded_at: new Date().toISOString(), command: ['node', 'scripts/verify-windows-install.mjs', ...process.argv.slice(2)],
    phases_requested: [...phases], phases_ran: phasesRan, phases_not_run: phasesNotRun, phase_errors: phaseErrors,
    status: state_, work_dir: state.workDir, blocked, checks, notes,
    installer: state.installerPath ? { path: state.installerPath, name: state.installerName || null, sha256: state.installerSha256 || null, size: state.installerSize || null } : null,
    built_core: state.kernel || null,
    installed: state.installDir ? { dir: state.installDir, sidecar_sha256: state.installedSidecarSha256 || null } : null,
    imported: state.imported || null, restarted: state.restarted || null, uninstalled: Boolean(state.uninstalled),
    not_covered: NOT_COVERED, model_calls: 0,
  }
  console.log(`\nnot covered: ${NOT_COVERED.length} limits recorded in the receipt${options.out ? '' : ' (pass --out to keep the receipt)'}`)
  for (const line of NOT_COVERED) console.log(`  - ${line}`)
  if (options.out) {
    const out = path.resolve(options.out)
    await mkdir(path.dirname(out), { recursive: true })
    await mkdir(out)
    await writeFile(path.join(out, 'receipt.tmp'), JSON.stringify(receipt, null, 2) + '\n')
    await rename(path.join(out, 'receipt.tmp'), path.join(out, 'receipt.json'))
    console.log(`receipt: ${path.join(out, 'receipt.json')}`)
  }
  if (!options.keep && state.workDir && await exists(state.workDir)) {
    await rm(state.workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    console.log(`work dir removed: ${state.workDir}`)
  } else if (state.workDir) {
    console.log(`work dir kept: ${state.workDir}`)
  }
  console.log(`result: ${state_}`)
  process.exitCode = state_ === 'passed' ? 0 : state_ === 'not_run' ? 2 : 1
}

// Playwright leaves a browser-like child alive if a phase throws mid-flight.
process.on('unhandledRejection', error => { console.error(`unhandled rejection: ${error?.stack || error}`); process.exitCode = 1 })

main().catch(async error => {
  console.error(error.stack || error.message)
  try { if (state.app) await closeApp(state.app, 5_000) } catch { /* best effort */ }
  process.exitCode = 1
})
