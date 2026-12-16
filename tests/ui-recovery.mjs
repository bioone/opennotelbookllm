// R4-T22 desktop recovery drill: the two entries a single user actually has.
//
// 1. The replayable drill mode of the real Electron entry (`ON_RESTORE_DRILL_*`
//    in apps/desktop/electron/main.cjs). It backs the workspace up, restores it
//    through the production worker and prints a release proof:
//      * verified, with the platform and artifact hash the proof claims;
//      * the same proof for the same archive, so the drill replays;
//      * exit 2 and a named `schema_too_old` reason for a copy too old to
//        migrate (read-only, nothing written);
//      * exit 1 when the proof is offered for another platform.
// 2. The real restore the user sees: the desktop hands the live deletion ledger
//    to the worker, the dialog reports what was checked, and after the user
//    accepts the restored items a goal deleted *after* the backup is still
//    refused — proven on the bytes the provider actually received.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const electronBinary = require('electron')
const harness = path.join(root, 'tests/electron-harness.cjs')
const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-ui-'))
const output = path.join(root, 'test-output')
await mkdir(output, { recursive: true })
const report = { environment: null, drill: null, replay: null, read_only: null, platform: null, restore: null }
const FACT = '潮位计在正午记录读数。'
const QUESTION = '潮位计什么时候记录读数？'
const ALPHA = 'R4T22UI_ALPHA 偏好简洁单位'
const BETA = 'R4T22UI_BETA 每周五回顾潮位计'
const SUMMARY = 'R4T22UI_SUMMARY 依据每周回顾整理'
const REVOKED_PREFIX = 'personalization.revoked.v1:'
const HANDOFF_FORMAT = 'open-notebook-rust-revocation-handoff'
const DRILL_FORMAT = 'open-notebook-rust-restore-drill'

function sqlite(pathname, operation) {
  const db = new DatabaseSync(pathname)
  try { return operation(db) } finally { db.close() }
}

function drillOf(text) {
  for (const line of String(text).split(/\r?\n/)) {
    try {
      const value = JSON.parse(line)
      if (value?.format === DRILL_FORMAT) return value
    } catch { /* not the manifest */ }
  }
  return null
}

/** Run the real Electron entry in its drill mode and read the release proof. */
function runDesktopDrill(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(electronBinary, [harness], {
      windowsHide: true,
      env: electronEnv({
        ON_DATA_DIR: path.join(area, `drill-data-${Math.random().toString(16).slice(2)}`),
        ON_TEST_PROFILE_DIR: path.join(area, `drill-profile-${Math.random().toString(16).slice(2)}`),
        ON_CORE_BIN: binary,
        ...env,
      }),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)
      let proof = null
      try { proof = JSON.parse(line) } catch { /* the exit code and stderr still say what happened */ }
      resolve({ code, stdout, stderr, proof })
    })
  })
}

function exportWorkspace(workspace, archive) {
  const result = spawnSync(binary, ['--workspace-backup', workspace, archive], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
  assert.equal(result.status, 0, `the export must succeed: ${result.stdout}${result.stderr}`)
  return archive
}

async function unpackWorkspace(archive, staging, handoff) {
  await mkdir(staging, { recursive: true })
  if (handoff !== undefined) await writeFile(path.join(staging, 'restore-ledger.json'), JSON.stringify(handoff))
  const result = spawnSync(binary, ['--workspace-unpack', archive, staging], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
  return { status: result.status, manifest: drillOf(result.stdout), stderr: result.stderr }
}

function handoffRows(workspace) {
  const rows = sqlite(path.join(workspace, 'notebook.sqlite3'), db => db.prepare('SELECT key,value FROM app_settings WHERE key LIKE ?').all(`${REVOKED_PREFIX}%`))
  return {
    format: HANDOFF_FORMAT, version: 1,
    ledgers: rows.map(row => ({ notebook_id: String(row.key).slice(REVOKED_PREFIX.length), value: String(row.value) })),
  }
}

const providerReply = () => JSON.stringify({
  outcome: 'answered',
  answer: '潮位计在正午记录读数 [1]。',
  evidence: [{ ref: 1, quote: FACT }],
})

let app
let provider
try {
  provider = await mockProvider({ reply: providerReply })

  // -------------------------------------------------------------------------
  // A workspace with one deletion after its backup, for the interactive part,
  // and one with a deletion before, for the drill part.
  // -------------------------------------------------------------------------
  const live = path.join(area, 'live')
  const beforeBackup = path.join(area, 'before.onworkspace')
  await mkdir(live, { recursive: true })
  let connection, book, source, alpha, beta, summary
  {
    const seed = await startCore(live)
    try {
      const request = seed.core.request.bind(seed.core)
      connection = await request('POST', '/api/providers', { name: 'R4-T22 UI', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', embedding_model: '', is_default: true })
      book = await request('POST', '/api/notebooks', { name: 'R4-T22 UI 笔记本' })
      source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '潮位计', content: FACT })
      await request('PUT', `/api/notebooks/${book.id}/memory`, { enabled: true })
      alpha = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })).entry
      beta = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: BETA, kind: 'goal', provenance: 'user_entered' })).entry
      summary = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: SUMMARY, kind: 'fact', provenance: 'user_entered', depends_on: [beta.id] })).entry
    } finally { await seed.cleanup() }
  }
  exportWorkspace(live, beforeBackup)
  // The deletion happens after the backup: only the live ledger knows about it.
  {
    const seed = await startCore(live)
    try {
      await seed.core.request('DELETE', `/api/notebooks/${book.id}/memory/entries/${beta.id}`)
    } finally { await seed.cleanup() }
  }

  // -------------------------------------------------------------------------
  // 1. The desktop drill, replayed three ways.
  // -------------------------------------------------------------------------
  const drillArchive = path.join(area, 'drill.onworkspace')
  const drillTarget = path.join(area, 'drill-restored')
  const drillOut = path.join(area, 'drill-proof.json')
  const first = await runDesktopDrill({
    ON_RESTORE_DRILL_SOURCE: live, ON_RESTORE_DRILL_ARCHIVE: drillArchive,
    ON_RESTORE_DRILL_TARGET: drillTarget, ON_RESTORE_DRILL_OUT: drillOut,
  })
  assert.equal(first.code, 0, `the drill must verify: ${first.stdout}${first.stderr}`)
  assert.equal(first.proof.status, 'verified')
  assert.equal(first.proof.handoff, 'staged')
  assert.equal(first.proof.restore, 'verified')
  assert.equal(first.proof.expected_platform, first.proof.platform)
  assert.equal(first.proof.manifest.format, DRILL_FORMAT)
  assert.equal(first.proof.manifest.schema.app, 53)
  assert.equal(first.proof.manifest.restore.foreign_keys.violations, 0)
  assert.ok(first.proof.manifest.restore.files >= 1)
  assert.ok(first.proof.manifest.checks.some(check => check.name === 'revocation_seal' && check.outcome === 'pass'))
  const written = JSON.parse(await readFile(drillOut, 'utf8'))
  assert.deepEqual(written.manifest, first.proof.manifest, 'the proof saved to disk is the proof that was printed')
  report.drill = { status: 'passed', exit: first.code, manifest: first.proof.manifest.privacy, files: first.proof.manifest.restore.files }

  const second = await runDesktopDrill({
    ON_RESTORE_DRILL_SOURCE: live, ON_RESTORE_DRILL_ARCHIVE: drillArchive,
    ON_RESTORE_DRILL_TARGET: path.join(area, 'drill-restored-2'),
  })
  assert.equal(second.code, 0, second.stderr)
  assert.deepEqual(second.proof.manifest, first.proof.manifest, 'the same archive prints the same proof')
  report.replay = { status: 'passed', exit: second.code }

  // A copy too old to migrate: opened read-only, named reason, exit 2.
  const stageA = path.join(area, 'stage-old')
  const healthyA = exportWorkspace(live, path.join(area, 'healthy-a.onworkspace'))
  assert.equal((await unpackWorkspace(healthyA, stageA)).status, 0)
  const oldArchive = path.join(area, 'old.onworkspace')
  sqlite(path.join(area, 'stage-old', 'notebook.sqlite3'), db => db.exec('UPDATE schema_meta SET version=0'))
  exportWorkspace(stageA, oldArchive)
  const old = await runDesktopDrill({ ON_RESTORE_DRILL_ARCHIVE: oldArchive, ON_RESTORE_DRILL_TARGET: path.join(area, 'drill-old') })
  assert.equal(old.code, 2, `an old copy must degrade, not pass: ${old.stdout}${old.stderr}`)
  assert.equal(old.proof.status, 'read_only')
  assert.equal(old.proof.reason, 'schema_too_old')
  assert.equal(old.proof.manifest.restore.status, 'read_only')
  report.read_only = { status: 'passed', exit: old.code, reason: old.proof.reason }

  // A proof offered for another platform is refused.
  const wrongPlatform = first.proof.platform === 'linux' ? 'windows' : 'linux'
  const mismatch = await runDesktopDrill({
    ON_RESTORE_DRILL_ARCHIVE: drillArchive, ON_RESTORE_DRILL_TARGET: path.join(area, 'drill-mismatch'),
    ON_RESTORE_DRILL_EXPECT_PLATFORM: wrongPlatform,
  })
  assert.equal(mismatch.code, 1, `a proof from another platform must not pass: ${mismatch.stdout}${mismatch.stderr}`)
  assert.equal(mismatch.proof.status, 'failed')
  assert.match(mismatch.proof.error, new RegExp(wrongPlatform))
  report.platform = { status: 'passed', exit: mismatch.code, expected: wrongPlatform }

  // -------------------------------------------------------------------------
  // 2. The interactive restore through the real desktop IPC.
  // -------------------------------------------------------------------------
  let restoreDetail = ''
  const args = [harness]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  app = await electron.launch({
    executablePath: electronBinary, args,
    env: electronEnv({ ON_DATA_DIR: live, ON_TEST_PROFILE_DIR: path.join(area, 'profile'), ON_CORE_BIN: binary }),
    timeout: 30_000,
  })
  let page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  const electronWindow = await app.browserWindow(page)
  report.environment = {
    platform: process.platform,
    architecture: process.arch,
    electron: await electronWindow.evaluate(win => process.versions.electron),
    window_visible: await electronWindow.evaluate(win => win.isVisible()),
  }
  await page.locator('.sidebar').waitFor()
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.archive] })
    dialog.showMessageBox = async (_window, options) => {
      if (options.type === 'info') globalThis.restoreResult = options.detail
      return { response: 1 }
    }
  }, { archive: beforeBackup })

  const reloaded = page.waitForEvent('load', { timeout: 30_000 })
  await page.evaluate(() => window.notebook.restoreWorkspace()).catch(() => { /* the window reloads as the restore finishes */ })
  await reloaded
  page = await app.firstWindow()
  await page.locator('.sidebar').waitFor()
  restoreDetail = await app.evaluate(() => globalThis.restoreResult)
  assert.ok(restoreDetail.includes('已合并当前删除记录'), `the dialog must report the merge: ${restoreDetail}`)
  assert.match(restoreDetail, /已隔离待确认/, restoreDetail)

  const accepted = await page.evaluate(async id => {
    const profile = await window.notebook.request('GET', `/api/notebooks/${id}/memory`)
    const before = profile.injectable_count
    const after = await window.notebook.request('PUT', `/api/notebooks/${id}/memory`, { enabled: true, epoch: profile.scope.epoch, acknowledge_restore: true })
    return { before, after }
  }, book.id)
  assert.equal(accepted.before, 0, 'nothing is injected before the user accepts the restore')
  assert.ok(accepted.after.entries.some(entry => entry.id === alpha.id && entry.state === 'active'), 'the never-deleted entry is released')
  assert.ok(accepted.after.excluded.some(item => item.id === beta.id && item.reason === 'basis_revoked'), 'the deleted goal stays refused after acceptance')
  assert.ok(accepted.after.excluded.some(item => item.id === summary.id && item.reason === 'basis_revoked'), 'its dependent stays refused too')

  const before = provider.calls.length
  await page.evaluate(async ({ bookId, sourceId, providerId }) => {
    const session = await window.notebook.request('POST', '/api/sessions', { notebook_id: bookId, title: 'R4-T22 UI' })
    await window.notebook.request('POST', '/api/chat', { session_id: session.id, message: '潮位计什么时候记录读数？', provider_id: providerId, source_ids: [sourceId], mode: 'context' })
  }, { bookId: book.id, sourceId: source.id, providerId: connection.id })
  const call = provider.calls.slice(before).find(entry => entry.path.endsWith('/chat/completions'))
  assert.ok(call, 'the turn must reach the provider')
  const body = JSON.stringify(call.body)
  assert.ok(body.includes(ALPHA), 'the accepted entry is sent')
  assert.equal(body.includes(BETA), false, 'the goal deleted after the backup is never sent again')
  assert.equal(body.includes(SUMMARY), false, 'its dependent is never sent again')
  report.restore = { status: 'passed', detail: restoreDetail, excluded: accepted.after.excluded.map(item => item.reason) }
  console.log(`PASS desktop restore drill verified and replayed (files=${first.proof.manifest.restore.files}, sealed=${first.proof.manifest.privacy.sealed}, merged=${first.proof.manifest.privacy.merged})`)
  console.log(`PASS an old copy opens read-only with ${old.proof.reason} (exit ${old.code}); a ${wrongPlatform} proof cannot stand in`)
  console.log('PASS the real restore merged the live ledger, reported it in the dialog, and a post-backup deletion never reached the provider')
} catch (error) {
  report.status = 'failed'
  report.error = error.message
  if (app) {
    const page = app.windows()[0]
    if (page) console.error(`dialog: ${await app.evaluate(() => globalThis.restoreResult).catch(() => '')}`)
  }
  throw error
} finally {
  await writeFile(path.join(output, 'r4-22-ui.json'), JSON.stringify(report, null, 2) + '\n').catch(() => {})
  await app?.close().catch(() => {})
  await provider?.close().catch(() => {})
  await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
}
