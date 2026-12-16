// R4-T01 (joint R3-T17 / R3-T09 / R3-T13): a narration may only dispatch and
// publish against the membership generation and parse versions it started
// with. Unlinking a source while a line is in flight must stop the remaining
// dispatches, must release the unused reservation while keeping the sent
// request billed, must not publish a timeline, and a relink must not revive
// the stopped task. A finished episode stays playable.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { wav } from './audio-fixtures.mjs'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

const SAMPLE = '本实验测得延迟 42 ms。只测了一台设备，不能外推。'
const LINE_TEXTS = ['本实验测量延迟。', '这次延迟为四十二毫秒。', '这是一台设备上的观察。']

function scriptLines() {
  return LINE_TEXTS.map((text, index) => ({
    speaker_id: index === 1 ? 'speaker-researcher' : 'speaker-host',
    text,
    evidence_excerpt: index === 2 ? '只测了一台设备' : '延迟 42 ms',
  }))
}

async function providerFor(speechAudio) {
  return mockProvider({
    reply: async body => {
      const system = String(body.messages[0].content)
      if (system.startsWith('你是播客台词编辑')) return JSON.stringify({ lines: scriptLines() })
      return '## 提纲\n延迟评估与适用条件。'
    },
    ...(speechAudio ? { speechAudio } : {}),
  })
}

async function setup(app, provider) {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-01 mock', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', embedding_model: '', is_default: true, api_key: 'r4-01-key',
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-01 笔记本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '设备 A', content: SAMPLE,
  })
  const base = `/api/notebooks/${book.id}`
  const episode = await request('POST', `${base}/podcasts`, {
    title: '延迟', briefing: '请核对延迟。',
    speaker_ids: ['speaker-host', 'speaker-researcher'], source_ids: [source.id],
  })
  const script = await waitForJob(request, await request('POST', `${base}/podcasts/${episode.id}/speak`, {}))
  assert.equal(script.status, 'completed', script.error)
  const ready = await request('GET', `${base}/podcasts/${episode.id}`)
  assert.equal(ready.lines.length, 3)
  assert.equal(ready.scope_stale, false)
  return { request, book, source, base, episode }
}

function speechCalls(provider) {
  return provider.calls.filter(call => call.path.endsWith('/audio/speech'))
}

function episodeRow(dataDir, episodeId) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'), { readOnly: true })
  try {
    return db.prepare(
      `SELECT status,audio_name,
        (SELECT timeline_id FROM podcast_audio_timeline t WHERE t.episode_id=p.id) AS timeline_id
       FROM podcast_episodes p WHERE p.id=?`).get(episodeId)
  } finally {
    db.close()
  }
}

test('R4-T01: unlinking during the first in-flight line stops the remaining dispatches and never publishes', { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers()
  let firstStarted
  const started = new Promise(resolve => { firstStarted = resolve })
  let unlinked = false
  let afterUnlink = 0
  const provider = await providerFor(async () => {
    if (!unlinked) {
      firstStarted()
      await gate.promise
    } else {
      afterUnlink += 1
    }
    return wav(48_000, 24_000, 440)
  })
  const app = await startCore()
  let restarted
  try {
    const { request, source, base, episode } = await setup(app, provider)
    const pending = await request('POST', `${base}/podcasts/${episode.id}/voice`, {})
    await started
    await request('DELETE', `${base}/sources/${source.id}`)
    unlinked = true
    gate.resolve()
    const job = await waitForJob(request, pending)
    assert.equal(job.status, 'failed')
    assert.equal(job.error, '来源资料已撤销或变化，配音已停止，请重新审阅台词')
    // The first line was already sent; its cost stays on the ledger, while the
    // remaining reservation is released and no later line is dispatched.
    assert.equal(speechCalls(provider).length, 1)
    assert.equal(afterUnlink, 0)
    const usage = await request('GET', `/api/jobs/${job.id}/usage`)
    assert.equal(usage.request_count, 1)
    assert.equal(usage.speech_requests, 1)
    assert.equal(usage.reserved_requests, 0)
    const row = episodeRow(app.dataDir, episode.id)
    assert.equal(row.status, 'needs_review')
    assert.equal(row.audio_name, '')
    assert.equal(row.timeline_id, null)
    const detail = await request('GET', `${base}/podcasts/${episode.id}`)
    assert.equal(detail.scope_stale, true)
    assert.equal(detail.timeline_id, null)
    assert.equal(detail.has_audio, false)

    // The revocation state survives a real restart: reopening the workspace
    // still shows the unvoiced episode and the kept request count.
    await app.core.stop()
    restarted = await startCore(app.dataDir)
    const reopened = restarted.core.request.bind(restarted.core)
    const afterRestart = episodeRow(app.dataDir, episode.id)
    assert.equal(afterRestart.audio_name, '')
    assert.equal(afterRestart.timeline_id, null)
    const persisted = await reopened('GET', `${base}/podcasts/${episode.id}`)
    assert.equal(persisted.scope_stale, true)
    assert.equal(persisted.timeline_id, null)
    const persistedUsage = await reopened('GET', `/api/jobs/${job.id}/usage`)
    assert.equal(persistedUsage.request_count, 1)
  } finally {
    gate.resolve()
    await provider.close()
    await restarted?.core.stop()
    await app.core.stop()
    await rm(app.dataDir, { recursive: true, force: true })
  }
})

test('R4-T01: unlinking during the final in-flight line blocks publication inside the write transaction', { timeout: 30_000 }, async () => {
  let request
  let base
  let source
  let speech = 0
  const provider = await providerFor(async () => {
    speech += 1
    if (speech === 3) await request('DELETE', `${base}/sources/${source.id}`)
    return wav(48_000, 24_000, 440 + speech * 100)
  })
  const app = await startCore()
  try {
    const fixture = await setup(app, provider)
    request = fixture.request
    base = fixture.base
    source = fixture.source
    const job = await waitForJob(request, await request('POST', `${base}/podcasts/${fixture.episode.id}/voice`, {}))
    assert.equal(job.status, 'failed')
    assert.equal(speech, 3)
    const row = episodeRow(app.dataDir, fixture.episode.id)
    assert.equal(row.audio_name, '')
    assert.equal(row.timeline_id, null)
    const usage = await request('GET', `/api/jobs/${job.id}/usage`)
    assert.equal(usage.request_count, 3)
    assert.equal(usage.reserved_requests, 0)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T01: unlinking and relinking the same source mid-run does not revive the stopped task', { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers()
  let firstStarted
  const started = new Promise(resolve => { firstStarted = resolve })
  let held = true
  const provider = await providerFor(async () => {
    if (held) {
      held = false
      firstStarted()
      await gate.promise
    }
    return wav(48_000, 24_000, 440)
  })
  const app = await startCore()
  try {
    const { request, source, base, episode } = await setup(app, provider)
    const pending = await request('POST', `${base}/podcasts/${episode.id}/voice`, {})
    await started
    // The same id and the same contents come back, but the membership has a
    // fresh generation: the running task may not dispatch against it.
    await request('DELETE', `${base}/sources/${source.id}`)
    await request('POST', `${base}/sources/${source.id}`)
    gate.resolve()
    const job = await waitForJob(request, pending)
    assert.equal(job.status, 'failed')
    assert.equal(speechCalls(provider).length, 1)
    const row = episodeRow(app.dataDir, episode.id)
    assert.equal(row.audio_name, '')
    assert.equal(row.timeline_id, null)
    const detail = await request('GET', `${base}/podcasts/${episode.id}`)
    assert.equal(detail.scope_stale, true)
  } finally {
    gate.resolve()
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T01: a relink before admission does not inherit the old script approval', { timeout: 30_000 }, async () => {
  const provider = await providerFor()
  const app = await startCore()
  try {
    const { request, source, base, episode } = await setup(app, provider)
    await request('DELETE', `${base}/sources/${source.id}`)
    await request('POST', `${base}/sources/${source.id}`)
    await assert.rejects(request('POST', `${base}/podcasts/${episode.id}/voice`, {}), { status: 409 })
    assert.equal(speechCalls(provider).length, 0)
    const row = episodeRow(app.dataDir, episode.id)
    assert.equal(row.audio_name, '')
    assert.equal(row.timeline_id, null)
    const detail = await request('GET', `${base}/podcasts/${episode.id}`)
    assert.equal(detail.scope_stale, true)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R4-T01: a revoked re-synthesis keeps the previous finished episode playable', { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers()
  let firstStarted
  const started = new Promise(resolve => { firstStarted = resolve })
  let hold = false
  const provider = await providerFor(async () => {
    if (hold) {
      hold = false
      firstStarted()
      await gate.promise
    }
    return wav(48_000, 24_000, 440)
  })
  const app = await startCore()
  try {
    const { request, source, base, episode } = await setup(app, provider)
    const first = await waitForJob(request, await request('POST', `${base}/podcasts/${episode.id}/voice`, {}))
    assert.equal(first.status, 'completed', first.error)
    const before = episodeRow(app.dataDir, episode.id)
    assert.equal(before.status, 'voiced')
    assert.match(String(before.audio_name), /\.wav$/)
    const audioPath = path.join(app.dataDir, 'assets', 'podcasts', before.audio_name)
    const beforeBytes = await readFile(audioPath)

    // Editing the first line invalidates the approval; re-synthesis starts with
    // that line, and the source is revoked while it is in flight.
    await request('PATCH', `${base}/podcasts/${episode.id}/lines/0`, { text: '改过的第一句台词。' })
    hold = true
    const pending = await request('POST', `${base}/podcasts/${episode.id}/voice`, {})
    await started
    await request('DELETE', `${base}/sources/${source.id}`)
    gate.resolve()
    const job = await waitForJob(request, pending)
    assert.equal(job.status, 'failed')
    assert.equal(speechCalls(provider).length, 4)
    const after = episodeRow(app.dataDir, episode.id)
    assert.equal(after.audio_name, before.audio_name)
    assert.equal(after.timeline_id, before.timeline_id)
    assert.deepEqual(await readFile(audioPath), beforeBytes)
    const detail = await request('GET', `${base}/podcasts/${episode.id}`)
    assert.equal(detail.scope_stale, true)
    assert.equal(detail.status, 'needs_review')
    assert.equal(detail.timeline_id, before.timeline_id)
  } finally {
    gate.resolve()
    await provider.close()
    await app.cleanup()
  }
})
