// R4-T22 privacy boundary: restoring an old copy must never resurrect content
// the user deleted. Two deletions are covered, because they travel different
// paths:
//
//   * deleted AFTER the backup was taken — the archive cannot know about it, so
//     the desktop hands the current revocation ledger to the restore drill and
//     the worker merges it;
//   * deleted BEFORE the backup was taken — the tombstone is already inside the
//     archive, so even a machine with no current ledger (a new computer) keeps
//     it refused after the user accepts the restored items.
//
// Every assertion is on the bytes that actually leave the process: the captured
// provider request body. Sealing is not treated as sufficient by itself — after
// the explicit restore acknowledgement the deleted item must still be refused.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import { binary, mockProvider, startCore } from './fixtures.mjs'

const run = promisify(execFile)
const FACT = '潮位计在正午记录读数。'
const QUESTION = '潮位计什么时候记录读数？'
const ALPHA = 'R4T22P_ALPHA 偏好简洁单位'
const BETA = 'R4T22P_BETA 每周五回顾潮位计'
const SUMMARY = 'R4T22P_SUMMARY 依据每周回顾整理'
const REVOKED_PREFIX = 'personalization.revoked.v1:'
const HANDOFF_FORMAT = 'open-notebook-rust-revocation-handoff'
const DRILL_FORMAT = 'open-notebook-rust-restore-drill'

function drillOf(stdout) {
  for (const line of String(stdout).split(/\r?\n/)) {
    try {
      const value = JSON.parse(line)
      if (value?.format === DRILL_FORMAT) return value
    } catch { /* not the manifest */ }
  }
  return null
}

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

const providerReply = () => JSON.stringify({
  outcome: 'answered',
  answer: '潮位计在正午记录读数 [1]。',
  evidence: [{ ref: 1, quote: FACT }],
})

async function open(t, dir) {
  const app = await startCore(dir)
  const request = app.core.request.bind(app.core)
  return { app, request }
}

async function seed(request, provider, name) {
  const connection = await request('POST', '/api/providers', {
    name: `R4-T22 ${name}`, kind: 'openai', base_url: provider.base_url,
    chat_model: `fixture-${name}`, embedding_model: '', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: `R4-T22 ${name}` })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '潮位计', content: FACT })
  await request('PUT', `/api/notebooks/${book.id}/memory`, { enabled: true })
  const alpha = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: ALPHA, kind: 'preference', provenance: 'user_entered' })).entry
  const beta = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: BETA, kind: 'goal', provenance: 'user_entered' })).entry
  const summary = (await request('POST', `/api/notebooks/${book.id}/memory/entries`, { text: SUMMARY, kind: 'fact', provenance: 'user_entered', depends_on: [beta.id] })).entry
  return { connection, book, source, alpha, beta, summary }
}

async function chat(request, provider, { connection, book, source }) {
  const before = provider.calls.length
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: 'R4-T22 privacy' })
  await request('POST', '/api/chat', { session_id: session.id, message: QUESTION, provider_id: connection.id, source_ids: [source.id], mode: 'context' })
  const call = provider.calls.slice(before).find(entry => entry.path.endsWith('/chat/completions'))
  assert.ok(call, 'the turn must reach the provider')
  return JSON.stringify(call.body)
}

function entryOf(memory, id) {
  return memory.entries.find(entry => entry.id === id)
}

/** A deleted item must be absent from the live profile, or explicitly refused. */
function isUsable(memory, id) {
  const live = memory.entries.find(entry => entry.id === id && entry.state === 'active')
  const refused = memory.excluded.some(item => item.id === id)
  return Boolean(live) && !refused
}

async function acknowledge(request, book) {
  const profile = await request('GET', `/api/notebooks/${book.id}/memory`)
  assert.ok(profile.restore?.marker, 'the restored workspace reports the restore generation')
  return request('PUT', `/api/notebooks/${book.id}/memory`, { enabled: true, epoch: profile.scope.epoch, acknowledge_restore: true })
}

test('R4-T22: a deletion made after the backup stays deleted once the restore is acknowledged', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-privacy-after-'))
  const live = path.join(area, 'workspace')
  const staging = path.join(area, 'restored')
  const archive = path.join(area, 'before-delete.onworkspace')
  await mkdir(live, { recursive: true })
  const provider = await mockProvider({ reply: providerReply })
  let restored
  t.after(async () => {
    await restored?.cleanup().catch(() => {})
    await provider.close().catch(() => {})
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  })

  let connection, book, source, alpha, beta, summary
  {
    const { app, request } = await open(t, live)
    try {
      ({ connection, book, source, alpha, beta, summary } = await seed(request, provider, 'after'))
      const before = await chat(request, provider, { connection, book, source })
      assert.ok(before.includes(ALPHA) && before.includes(BETA) && before.includes(SUMMARY), 'all three entries are usable before the deletion')
    } finally { await app.cleanup() }
  }

  // The backup is taken while BETA still exists.
  await run(binary, ['--workspace-backup', live, archive], { windowsHide: true, timeout: 120_000 })

  // Now the user deletes the goal and its dependent summary. The live ledger
  // holds the tombstones; the archive does not.
  {
    const { app, request } = await open(t, live)
    try {
      await request('DELETE', `/api/notebooks/${book.id}/memory/entries/${beta.id}`)
      const after = await chat(request, provider, { connection, book, source })
      assert.equal(after.includes(BETA), false, 'the deleted goal must stop being sent')
      assert.equal(after.includes(SUMMARY), false, 'a dependent of the deleted goal must stop being sent')
      assert.ok(after.includes(ALPHA), 'an unrelated entry keeps working')
    } finally { await app.cleanup() }
  }
  const handoff = handoffRows(live)
  assert.ok(handoff.ledgers.some(row => row.value.includes(beta.id)), 'the current ledger names the deleted goal')

  // Restore the old archive through the production worker, with the desktop's
  // ledger handoff.
  await mkdir(staging, { recursive: true })
  await writeFile(path.join(staging, 'restore-ledger.json'), JSON.stringify(handoff))
  const unpack = await run(binary, ['--workspace-unpack', archive, staging], { windowsHide: true, timeout: 120_000 })
  assert.equal(unpack.stderr, '')
  const manifest = drillOf(unpack.stdout)
  assert.ok(manifest, `the drill must report what it merged: ${unpack.stdout}`)
  assert.ok(manifest.privacy.merged >= 1, 'the deletion made after the backup is merged from the current ledger')
  assert.ok(manifest.privacy.isolated >= 1, 'its dependent is isolated at merge time, before the seal')

  {
    const opened = await open(t, staging)
    restored = opened.app
    const { request } = opened
    // Before the user accepts the restore, nothing at all is injected.
    const sealed = await request('GET', `/api/notebooks/${book.id}/memory`)
    assert.equal(sealed.injectable_count, 0, 'an unaccepted restore injects nothing')
    assert.equal(entryOf(sealed, beta.id).state, 'restored', 'the old copy shows the deleted goal for review')

    // The explicit acknowledgement releases the restore generation — but a
    // deleted item that was merged from the current ledger must stay refused.
    const accepted = await acknowledge(request, book)
    assert.equal(entryOf(accepted, alpha.id).state, 'active', 'an entry that was never deleted comes back')
    assert.equal(isUsable(accepted, beta.id), false, 'the deleted goal stays refused after the acknowledgement')
    assert.ok(accepted.revoked.some(entry => entry.object_uuid === beta.id), 'the merged tombstone survives the restore')
    assert.ok(accepted.excluded.some(item => item.id === summary.id && item.reason === 'basis_revoked'), 'the dependent of the deleted goal stays refused too')

    const restoredTurn = await chat(request, provider, { connection, book, source })
    assert.ok(restoredTurn.includes(ALPHA), 'the accepted entry is usable again')
    assert.equal(restoredTurn.includes(BETA), false, 'the deleted goal never comes back through the restored history')
    assert.equal(restoredTurn.includes(SUMMARY), false, 'its dependent never comes back either')
  }
})

test('R4-T22: a deletion made before the backup stays deleted on a new machine without a current ledger', { timeout: 180_000 }, async t => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-r4-22-privacy-before-'))
  const live = path.join(area, 'workspace')
  const staging = path.join(area, 'restored')
  const archive = path.join(area, 'after-delete.onworkspace')
  await mkdir(live, { recursive: true })
  const provider = await mockProvider({ reply: providerReply })
  let restored
  t.after(async () => {
    await restored?.cleanup().catch(() => {})
    await provider.close().catch(() => {})
    await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  })

  let connection, book, source, alpha, beta
  {
    const { app, request } = await open(t, live)
    try {
      ({ connection, book, source, alpha, beta } = await seed(request, provider, 'before'))
      await request('DELETE', `/api/notebooks/${book.id}/memory/entries/${beta.id}`)
    } finally { await app.cleanup() }
  }

  // The backup already carries the tombstone.
  await run(binary, ['--workspace-backup', live, archive], { windowsHide: true, timeout: 120_000 })

  // A new machine: no current ledger is handed over at all.
  await mkdir(staging, { recursive: true })
  await run(binary, ['--workspace-unpack', archive, staging], { windowsHide: true, timeout: 120_000 })

  const { app, request } = await open(t, staging)
  restored = app
  const sealed = await request('GET', `/api/notebooks/${book.id}/memory`)
  assert.equal(sealed.injectable_count, 0, 'a new machine isolates every restored entry until accepted')
  const accepted = await acknowledge(request, book)
  assert.equal(entryOf(accepted, alpha.id).state, 'active', 'the never-deleted entry is released by the acknowledgement')
  assert.equal(isUsable(accepted, beta.id), false, 'the tombstone inside the archive still refuses the deleted goal')
  assert.ok(accepted.revoked.some(entry => entry.object_uuid === beta.id))

  const restoredTurn = await chat(request, provider, { connection, book, source })
  assert.ok(restoredTurn.includes(ALPHA), 'the released entry is sent')
  assert.equal(restoredTurn.includes(BETA), false, 'the deleted goal is not resurrected by the old copy')
})
