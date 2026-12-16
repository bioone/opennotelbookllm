// R4-T22: a single user must be able to restore their private data and keep
// using the desktop app after a real upgrade. This suite drives the production
// restore worker (`open-notebook-core --workspace-unpack`) on real exported
// archives and reads the restore drill manifest it prints.
//
// The drill must, on a copy it was handed:
//   * classify the schema version against what this build can migrate (1..53);
//   * check the archive shape, `quick_check`, foreign keys and content counts
//     before and after migration, so a restore cannot silently lose rows;
//   * verify that every media file the database references is present and
//     readable (podcast audio is checked against its timeline digest/duration);
//   * merge the current workspace's deletion ledger handed to it by the desktop
//     and seal every restored personalization entry until the user accepts it;
//   * open a copy that is too old or too new read-only, name the reason, write
//     nothing, and refuse to install it;
//   * print the same manifest for the same input, so the drill is replayable.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { binary, mockProvider, root, startCore, waitForJob } from './fixtures.mjs'

const run = promisify(execFile)
const DRILL_FORMAT = 'open-notebook-rust-restore-drill'
const HANDOFF_FORMAT = 'open-notebook-rust-revocation-handoff'
// Keep in sync with `personalization::repo::REVOKED_PREFIX` and the literal in
// apps/desktop/electron/main.cjs; the guard at the bottom of this file checks all
// three instead of trusting this copy.
const REVOKED_PREFIX = 'personalization.revoked.v1:'
const RESTORE_MARKER = 'personalization.restore.v1'
const CONTENT_TABLES = ['notebooks', 'sources', 'notes', 'notebook_sources', 'sessions', 'messages', 'jobs', 'podcast_episodes', 'source_insights']

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** The one JSON line `--workspace-unpack` prints for the drill. */
function drillOf(stdout) {
  for (const line of String(stdout).split(/\r?\n/)) {
    try {
      const value = JSON.parse(line)
      if (value?.format === DRILL_FORMAT) return value
    } catch { /* not the manifest */ }
  }
  return null
}

/** Run the production worker and return its exit code plus the manifest. */
async function unpack(archive, staging, handoff) {
  await mkdir(staging, { recursive: true })
  if (handoff !== undefined) {
    await writeFile(path.join(staging, 'restore-ledger.json'), handoff === null ? 'null' : JSON.stringify(handoff))
  }
  try {
    const { stdout, stderr } = await run(binary, ['--workspace-unpack', archive, staging], { windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 })
    return { code: 0, stdout, stderr, manifest: drillOf(stdout) }
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : -1,
      stdout: String(error.stdout || ''), stderr: String(error.stderr || ''),
      manifest: drillOf(error.stdout),
    }
  }
}

/** The desktop copies the current workspace's ledger as raw `app_settings` rows. */
function handoffRows(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT key,value FROM app_settings WHERE key LIKE ?').all(`${REVOKED_PREFIX}%`)
    return {
      format: HANDOFF_FORMAT, version: 1,
      ledgers: rows.map(row => ({ notebook_id: String(row.key).slice(REVOKED_PREFIX.length), value: String(row.value) })),
    }
  } finally { db.close() }
}

function sqlite(pathname, operation) {
  const db = new DatabaseSync(pathname)
  try { return operation(db) } finally { db.close() }
}

function countsOf(dataDir) {
  return sqlite(path.join(dataDir, 'notebook.sqlite3'), db => {
    const counts = {}
    for (const table of CONTENT_TABLES) {
      const exists = db.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?) ok").get(table).ok
      if (exists) counts[table] = db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n
    }
    return counts
  })
}

async function exportOf(dataDir, archive) {
  const result = spawnSync(binary, ['--workspace-backup', dataDir, archive], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
  assert.equal(result.status, 0, `the export must succeed: ${result.stdout}${result.stderr}`)
  return archive
}

/** A compact workspace: one notebook, one source, memory with one deleted goal. */
async function seedSmall(dataDir) {
  const app = await startCore(dataDir)
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: 'R4-T22 演练' })
    await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '潮位计', content: '潮位计在正午记录读数。' })
    await request('PUT', `/api/notebooks/${book.id}/memory`, { enabled: true })
    const alpha = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: 'R4T22_ALPHA 偏好简洁单位', kind: 'preference', provenance: 'user_entered' })).entry
    const beta = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: 'R4T22_BETA 每周五回顾', kind: 'goal', provenance: 'user_entered' })).entry
    await request('DELETE', `/api/notebooks/${book.id}/memory/entries/${beta.id}`)
    return { book, alpha, beta }
  } finally { await app.cleanup() }
}

test('R4-T22: a healthy copy restores with matching counts, readable media and a sealed ledger', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-healthy-'))
  const live = path.join(area, 'workspace')
  const staging = path.join(area, 'restored')
  const archive = path.join(area, 'workspace.onworkspace')
  await mkdir(live, { recursive: true })

  const provider = await mockProvider({
    reply: body => String(body.messages[0].content).startsWith('你是播客台词编辑')
      ? JSON.stringify({ lines: [{ speaker_id: 'speaker-host', text: '请核对潮位计读数。', evidence_excerpt: '潮位计在正午记录读数。' }] })
      : '## 演练提纲\n潮位计与记录时间。',
  })
  // One deterministic teardown: the running core first, then the provider, then
  // the directory. Removing the area while a core still holds its database is
  // what Windows blocks on.
  let restored
  t.after(async () => {
    await restored?.cleanup().catch(() => {})
    await provider.close().catch(() => {})
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  })

  let episodeId
  {
    const app = await startCore(live)
    try {
      const request = app.core.request.bind(app.core)
      await request('POST', '/api/providers', { name: 'R4-T22 语音', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true })
      const book = await request('POST', '/api/notebooks', { name: 'R4-T22 媒体' })
      const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '潮位计', content: '潮位计在正午记录读数。' })
      await request('PUT', `/api/notebooks/${book.id}/memory`, { enabled: true })
      await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: 'R4T22_ALPHA 偏好简洁单位', kind: 'preference', provenance: 'user_entered' })
      const beta = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: 'R4T22_BETA 每周五回顾', kind: 'goal', provenance: 'user_entered' })).entry
      await request('DELETE', `/api/notebooks/${book.id}/memory/entries/${beta.id}`)
      const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, { title: '演练播客', briefing: '请核对潮位计。', speaker_ids: ['speaker-host'], source_ids: [source.id] })
      episodeId = episode.id
      const script = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
      assert.equal(script.status, 'completed', script.error)
      const voice = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
      assert.equal(voice.status, 'completed', voice.error)
    } finally { await app.cleanup() }
  }

  const expected = countsOf(live)
  assert.equal(expected.notebooks, 1)
  assert.equal(expected.podcast_episodes, 1)
  // The live workspace holds one published podcast WAV the drill must verify.
  const timeline = sqlite(path.join(live, 'notebook.sqlite3'), db => db.prepare('SELECT timeline_id FROM podcast_audio_timeline WHERE episode_id=?').get(episodeId))
  assert.ok(timeline?.timeline_id, 'the seeded episode must have a published timeline')
  const liveAudio = await readFile(path.join(live, 'assets', 'podcasts', `${timeline.timeline_id}.wav`))

  await exportOf(live, archive)
  const artifactHash = sha256(await readFile(archive))
  const handoff = handoffRows(live)
  assert.ok(handoff.ledgers.length >= 1, 'the seeded delete must leave a ledger row for the desktop to hand over')

  const result = await unpack(archive, staging, handoff)
  assert.equal(result.code, 0, `a healthy copy must restore: ${result.code} ${result.stderr}`)
  const manifest = result.manifest
  assert.ok(manifest, `the drill must print a manifest: ${result.stdout}`)

  // Schema, foreign keys, counts: the restore is classified and lossless.
  assert.equal(manifest.platform, process.platform === 'win32' ? 'windows' : process.platform)
  assert.equal(manifest.artifact_hash, artifactHash, 'the proof is bound to the artifact bytes')
  assert.equal(manifest.schema.found, 53)
  assert.equal(manifest.schema.app, 53)
  assert.equal(manifest.schema.status, 'supported')
  assert.equal(manifest.restore.status, 'verified')
  assert.equal(manifest.restore.foreign_keys.checked, true)
  assert.equal(manifest.restore.foreign_keys.violations, 0)
  assert.deepEqual(manifest.restore.tables.before, expected, 'the pre-migration counts describe the copy')
  assert.deepEqual(manifest.restore.tables.after, expected, 'the restore must not silently lose rows')

  // Media presence: one verified podcast WAV, and the bytes are readable
  // and identical to the live workspace.
  assert.equal(manifest.restore.media.checked, true)
  assert.equal(manifest.restore.media.podcasts, 1)
  assert.ok(manifest.restore.media.assets >= 1, 'the manifest counts the carried assets')
  assert.deepEqual(await readFile(path.join(staging, 'assets', 'podcasts', `${timeline.timeline_id}.wav`)), liveAudio)

  // Privacy: the deletion ledger rides along and every restored entry is sealed.
  assert.equal(manifest.privacy.source, 'handoff')
  assert.equal(manifest.privacy.merge, 'merged')
  assert.ok(manifest.privacy.tombstones >= 1, 'the archive ledger still holds the deleted entry')
  assert.ok(manifest.privacy.sealed >= 1, 'the restored entries are sealed until the user accepts the restore')
  const marker = sqlite(path.join(staging, 'notebook.sqlite3'), db => db.prepare('SELECT COUNT(*) n FROM app_settings WHERE key=?').get(RESTORE_MARKER).n)
  assert.equal(marker, 1, 'the staged copy records the restore generation')

  // The restored workspace opens and refuses every sealed entry.
  restored = await startCore(staging)
  const request = restored.core.request.bind(restored.core)
  const bookId = sqlite(path.join(staging, 'notebook.sqlite3'), db => db.prepare('SELECT id FROM notebooks').get().id)
  const memory = await request('GET', `/api/notebooks/${bookId}/memory`)
  assert.ok(memory.restore, 'the restored workspace must report the restore')
  assert.equal(memory.injectable_count, 0, 'a restore injects nothing before the user accepts it')
  assert.equal(manifest.privacy.sealed, memory.entries.length, 'every restored entry is sealed, and the manifest says how many')
  assert.ok(memory.entries.length >= 1, 'the restored memory is visible for review')
})

test('R4-T22: an old or newer copy opens read-only with a named reason and is never migrated', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-versions-'))
  t.after(() => rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const live = path.join(area, 'workspace')
  await mkdir(live, { recursive: true })
  await seedSmall(live)

  // Build the fixture chain through the real workers: unpack a healthy archive,
  // change only the recorded version, and export the copy.
  const healthy = await exportOf(live, path.join(area, 'healthy.onworkspace'))
  const stage = path.join(area, 'stage')
  assert.equal((await unpack(healthy, stage)).code, 0)
  const database = path.join(stage, 'notebook.sqlite3')
  const versionOf = where => sqlite(path.join(where, 'notebook.sqlite3'), db => db.prepare('SELECT version FROM schema_meta').get().version)

  for (const [value, expected, status] of [[0, 'schema_too_old', 'too_old'], [54, 'schema_too_new', 'too_new']]) {
    sqlite(database, db => { db.exec(`UPDATE schema_meta SET version=${value}`) })
    const variant = path.join(area, `variant-${value}.onworkspace`)
    await exportOf(stage, variant)
    const target = path.join(area, `restored-${value}`)
    const result = await unpack(variant, target)
    assert.equal(result.code, 1, `a ${expected} copy must not report success: ${result.stdout}${result.stderr}`)
    const manifest = result.manifest
    assert.ok(manifest, `the drill must still print what it saw: ${result.stdout}`)
    assert.equal(manifest.schema.found, value)
    assert.equal(manifest.schema.status, status)
    assert.equal(manifest.restore.status, 'read_only')
    assert.equal(manifest.restore.reason, expected)
    assert.equal(manifest.checks.find(check => check.name === 'schema_version').outcome, 'read_only')
    // Read-only means exactly that: the copy's recorded version is untouched
    // and no restore marker was written into it.
    const sealedBefore = sqlite(database, db => db.prepare('SELECT COUNT(*) n FROM app_settings WHERE key=?').get(RESTORE_MARKER).n)
    assert.equal(versionOf(target), value, 'a read-only drill never migrates')
    assert.equal(
      sqlite(path.join(target, 'notebook.sqlite3'), db => db.prepare('SELECT COUNT(*) n FROM app_settings WHERE key=?').get(RESTORE_MARKER).n),
      sealedBefore,
      'a read-only drill writes no restore marker',
    )
  }

  // A package that is not this format at all is refused without a manifest.
  const junk = path.join(area, 'junk.onworkspace')
  await writeFile(junk, 'not an archive\n')
  const corrupt = await unpack(junk, path.join(area, 'restored-junk'))
  assert.equal(corrupt.code, 1)
  assert.equal(corrupt.manifest, null, 'a package the worker cannot read has no drill to report')
  assert.match(corrupt.stderr, /不受支持|无效|文件格式|invalid Zip|EOCD/i)

  // An older copy this build can still migrate is migrated and verified: it is
  // not silently downgraded to read-only just for being old.
  sqlite(database, db => { db.exec('UPDATE schema_meta SET version=52') })
  await exportOf(stage, path.join(area, 'old-supported.onworkspace'))
  const migrated = await unpack(path.join(area, 'old-supported.onworkspace'), path.join(area, 'restored-52'))
  assert.equal(migrated.code, 0, migrated.stderr)
  assert.equal(migrated.manifest.schema.found, 52)
  assert.equal(migrated.manifest.schema.status, 'supported')
  assert.equal(migrated.manifest.schema.app, 53)
  const migratedTarget = path.join(area, 'restored-52')
  assert.equal(versionOf(migratedTarget), 53, 'a supported old copy is migrated to the app version')
  assert.deepEqual(migrated.manifest.restore.tables.after, migrated.manifest.restore.tables.before, 'migration keeps every content row')
})

test('R4-T22: foreign key damage and an unreadable handoff are refused, not restored', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-damage-'))
  t.after(() => rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const live = path.join(area, 'workspace')
  await mkdir(live, { recursive: true })
  await seedSmall(live)
  const healthy = await exportOf(live, path.join(area, 'healthy.onworkspace'))

  // Just enough damage to break one foreign key: drop a notebook with the
  // checks off, so the rows that reference it stay behind.
  const damaged = path.join(area, 'damaged')
  assert.equal((await unpack(healthy, damaged)).code, 0)
  sqlite(path.join(damaged, 'notebook.sqlite3'), db => {
    db.exec('PRAGMA foreign_keys=OFF')
    db.prepare('DELETE FROM notebooks WHERE id=?').run(db.prepare('SELECT id FROM notebooks').get().id)
  })
  const damagedArchive = await exportOf(damaged, path.join(area, 'damaged.onworkspace'))
  const broken = await unpack(damagedArchive, path.join(area, 'restored-damaged'))
  assert.equal(broken.code, 1, 'a copy with foreign key damage must not be restorable')
  assert.equal(broken.manifest.restore.status, 'failed')
  assert.ok(broken.manifest.restore.foreign_keys.violations >= 1, `the drill must report the violations: ${broken.stdout}`)
  assert.ok(broken.manifest.restore.foreign_keys.tables.includes('notebook_sources'), `the violating tables are named: ${broken.stdout}`)
  assert.deepEqual(broken.manifest.restore.foreign_keys.tables, [...broken.manifest.restore.foreign_keys.tables].sort(), 'the table list is deterministic')
  assert.equal(broken.manifest.checks.find(check => check.name === 'foreign_keys').outcome, 'fail')

  // A handoff the app cannot read means the current deletions cannot be merged;
  // the restore is refused rather than releasing old private data.
  const target = path.join(area, 'restored-handoff')
  const unreadable = await unpack(healthy, target, '{ this is not json')
  assert.equal(unreadable.code, 1)
  assert.equal(unreadable.manifest.restore.status, 'failed')
  assert.equal(unreadable.manifest.restore.reason, 'ledger_unreadable')
  assert.equal(unreadable.manifest.privacy.merge, 'refused_unreadable')
  assert.equal(sqlite(path.join(target, 'notebook.sqlite3'), db => db.prepare('SELECT COUNT(*) n FROM app_settings WHERE key=?').get(RESTORE_MARKER).n), 0, 'an unmergeable restore is not sealed and not activated')

  // With no current ledger at all (a new machine) the archive is still safe:
  // it restores, reports the pause, and seals every entry.
  const fresh = path.join(area, 'restored-fresh')
  const noLedger = await unpack(healthy, fresh)
  assert.equal(noLedger.code, 0, noLedger.stderr)
  assert.equal(noLedger.manifest.privacy.merge, 'paused_missing_ledger')
  assert.equal(noLedger.manifest.privacy.source, 'archive')
  assert.equal(noLedger.manifest.privacy.sealed, 1, 'the single never-deleted entry is sealed')
  assert.equal(noLedger.manifest.restore.status, 'verified')
})

test('R4-T22: a database that fails its own integrity check is refused before anything is installed', { timeout: 120_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-quick-'))
  t.after(() => rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const live = path.join(area, 'workspace')
  await mkdir(live, { recursive: true })
  await seedSmall(live)
  const archive = await exportOf(live, path.join(area, 'workspace.onworkspace'))

  // The archive stores the database verbatim. Damage a page inside it and patch
  // the stored entry's CRC, so the worker reads the damaged database instead of
  // the zip reader rejecting the file first.
  const bytes = await readFile(archive)
  const at = bytes.indexOf(Buffer.from('SQLite format 3\0'))
  assert.ok(at > 0, 'the archive must carry a stored SQLite file')
  let header = -1
  for (let index = at - 30; index >= 0; index--) {
    if (bytes.readUInt32LE(index) === 0x04034b50) { header = index; break }
  }
  assert.ok(header >= 0, 'the SQLite file must have a local zip header')
  const nameLength = bytes.readUInt16LE(header + 26)
  const extraLength = bytes.readUInt16LE(header + 28)
  const data = header + 30 + nameLength + extraLength
  assert.equal(data, at, 'the local header must line up with the file data')
  const size = bytes.readUInt32LE(header + 18)
  bytes.fill(0, data + 4096, Math.min(data + 8192, data + size))
  const crc = zlib.crc32(bytes.subarray(data, data + size))
  bytes.writeUInt32LE(crc, header + 14)
  for (let central = 0;;) {
    const found = bytes.indexOf(Buffer.from('PK\x01\x02', 'latin1'), central)
    assert.ok(found >= 0, 'the central directory entry must exist')
    const centralName = bytes.toString('utf8', found + 46, found + 46 + bytes.readUInt16LE(found + 28))
    if (centralName === 'notebook.sqlite3') { bytes.writeUInt32LE(crc, found + 16); break }
    central = found + 4
  }
  const brokenArchive = path.join(area, 'broken.onworkspace')
  await writeFile(brokenArchive, bytes)

  const result = await unpack(brokenArchive, path.join(area, 'restored'))
  assert.equal(result.code, 1, 'a database that fails its own integrity check must not restore')
  assert.ok(result.manifest, 'the drill reports the failure it found')
  assert.equal(result.manifest.restore.status, 'failed')
  assert.equal(result.manifest.restore.reason, 'database_corrupt')
  assert.equal(result.manifest.checks.find(check => check.name === 'quick_check').outcome, 'fail')
})

test('R4-T22: the drill manifest is deterministic and the desktop hands over the same raw rows', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-replay-'))
  t.after(() => rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const live = path.join(area, 'workspace')
  await mkdir(live, { recursive: true })
  await seedSmall(live)
  const archive = await exportOf(live, path.join(area, 'workspace.onworkspace'))
  const handoff = handoffRows(live)

  const first = await unpack(archive, path.join(area, 'replay-1'), handoff)
  const second = await unpack(archive, path.join(area, 'replay-2'), handoff)
  assert.equal(first.code, 0, first.stderr)
  assert.equal(second.code, 0, second.stderr)
  assert.deepEqual(second.manifest, first.manifest, 'the same archive and handoff must print the same manifest')

  // Exporting the same workspace again produces the same bytes; the manifest
  // is bound to them, so a rerun is comparable.
  const rerun = await exportOf(live, path.join(area, 'workspace-again.onworkspace'))
  assert.equal(sha256(await readFile(rerun)), first.manifest.artifact_hash, 'the archive bytes are stable for the same workspace')

  // The desktop and the worker must agree on the handoff contract. Read the
  // sources rather than trusting the copies in this file.
  const main = await readFile(path.join(root, 'apps', 'desktop', 'electron', 'main.cjs'), 'utf8')
  const repo = await readFile(path.join(root, 'crates', 'notebook-core', 'src', 'personalization', 'repo.rs'), 'utf8')
  const worker = await readFile(path.join(root, 'crates', 'notebook-core', 'src', 'workspace_backup.rs'), 'utf8')
  assert.ok(main.includes(`'${REVOKED_PREFIX}'`), 'main.cjs hands over the same revocation prefix')
  assert.ok(repo.includes(`"${REVOKED_PREFIX}"`), 'repo.rs writes the same revocation prefix')
  assert.ok(main.includes(`'${HANDOFF_FORMAT}'`), 'main.cjs writes the handoff format the worker parses')
  assert.ok(worker.includes(`"${HANDOFF_FORMAT}"`), 'workspace_backup.rs accepts the handoff format main.cjs writes')
  assert.match(main, /'restore-ledger\.json'/, 'main.cjs names the handoff file the worker reads')
  assert.match(worker, /"restore-ledger\.json"/, 'workspace_backup.rs names the handoff file it reads')
  assert.match(main, /ON_RESTORE_DRILL_ARCHIVE/, 'the desktop entry exposes the replayable drill')
})
