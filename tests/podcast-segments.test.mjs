// R3-T17: the script must be grounded in the selected sources, not in whatever
// the notebook happens to hold. The selected source's middle marker reaches the
// actual model request, another notebook's marker never does, evidence can only
// cite the selected corpus, and a source that was reparsed invalidates the
// review instead of inheriting approval.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import test from 'node:test'
import { wav } from './audio-fixtures.mjs'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

const SELECTED_MARKER = 'SELECTED-MARKER-ALPHA-7'
const FORBIDDEN_MARKER = 'FORBIDDEN-MARKER-BETA-9'

function selectedContent() {
  return `${'甲'.repeat(400)}。${SELECTED_MARKER} 是本次选定资料中部的唯一标记。${'乙'.repeat(400)}。`
}
function forbiddenContent() {
  return `${'丙'.repeat(200)}。${FORBIDDEN_MARKER} 只属于另一本笔记本。${'丁'.repeat(200)}。`
}

/// A provider that writes an outline for the outline call and a script for the
/// script call. `scriptLines` is chosen by the test. `speechAudio` can vary the
/// per-line audio (or fail one line) for reuse and failure tests.
async function providerFor(scriptLines, speechAudio) {
  return mockProvider({
    reply: async body => {
      const system = body.messages[0].content
      if (String(system).startsWith('你是播客台词编辑')) return JSON.stringify({ lines: scriptLines })
      return '## 提纲\n只讨论选定资料中的标记事实。'
    },
    ...(speechAudio ? { speechAudio } : {}),
  })
}

/// A per-text tone, so unchanged lines have identical spans and an edited line
/// does not.
function toneFor(body) {
  const input = String(body.input ?? '')
  let sum = 0
  for (const ch of input) sum = (sum + ch.codePointAt(0)) % 500
  return wav(48_000, 24_000, 240 + sum)
}

const RATE = 24_000
function spanBytes(audio, segment) {
  const start = Math.round((segment.start_ms * RATE) / 1000) * 2
  const end = Math.round((segment.end_ms * RATE) / 1000) * 2
  return audio.subarray(start, end)
}

async function configured(request, provider) {
  await request('POST', '/api/providers', {
    name: 'Podcast scope fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', embedding_model: '', is_default: true, api_key: 'podcast-scope-key',
  })
}

async function episodeIn(request, notebook, sourceIds) {
  return request('POST', `/api/notebooks/${notebook.id}/podcasts`, {
    title: '标记核对',
    briefing: '简报：只讨论选定资料。',
    speaker_ids: ['speaker-host', 'speaker-researcher'],
    source_ids: sourceIds,
  })
}

test('R3-T17: the script request carries the selected source marker and never another notebook marker', { timeout: 30_000 }, async () => {
  const lines = [
    { speaker_id: 'speaker-host', text: '今天核对选定资料里的标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-researcher', text: '资料中部写了这个标记。', evidence_excerpt: SELECTED_MARKER },
  ]
  const provider = await providerFor(lines)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '选定资料本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const other = await request('POST', '/api/notebooks', { name: '另一本' })
    await request('POST', '/api/sources', {
      notebook_id: other.id, title: '禁止资料', kind: 'text', content: forbiddenContent(),
    })

    const episode = await episodeIn(request, book, [selected.id])
    assert.equal(episode.sources.length, 1)
    assert.equal(episode.sources[0].source_id, selected.id)
    assert.equal(typeof episode.sources[0].version_id, 'string')

    const spoken = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    assert.equal(spoken.status, 'completed', spoken.error)

    // The actual script request: selected marker in, forbidden marker out.
    const scriptCalls = provider.calls.filter(call => String(call.body.messages[0].content).startsWith('你是播客台词编辑'))
    assert.equal(scriptCalls.length, 1)
    const sent = JSON.stringify(scriptCalls[0].body)
    assert.match(sent, new RegExp(SELECTED_MARKER))
    assert.doesNotMatch(sent, new RegExp(FORBIDDEN_MARKER))
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, 0)

    // The reviewed lines cite the selected source's own chunk, not the briefing.
    const detail = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(detail.status, 'needs_review')
    assert.equal(detail.scope_stale, false)
    assert.equal(detail.lines.length, 2)
    assert.ok(detail.lines.every(line => line.evidence_id !== 'briefing'))
    assert.deepEqual(detail.sources.map(entry => entry.source_id), [selected.id])
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R3-T17: an evidence excerpt outside the selected scope cannot become a line', { timeout: 30_000 }, async () => {
  const lines = [
    { speaker_id: 'speaker-host', text: '引用另一本资料。', evidence_excerpt: FORBIDDEN_MARKER },
  ]
  const provider = await providerFor(lines)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '范围本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const other = await request('POST', '/api/notebooks', { name: '外部本' })
    await request('POST', '/api/sources', {
      notebook_id: other.id, title: '禁止资料', kind: 'text', content: forbiddenContent(),
    })

    const episode = await episodeIn(request, book, [selected.id])
    const spoken = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    assert.equal(spoken.status, 'completed', spoken.error)
    const detail = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(detail.status, 'needs_correction')
    assert.deepEqual(detail.lines, [])
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R3-T17: a reparsed source flags the script and blocks voice until it is regenerated', { timeout: 30_000 }, async () => {
  const lines = [
    { speaker_id: 'speaker-host', text: '先核对标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-researcher', text: '标记来自选定资料。', evidence_excerpt: SELECTED_MARKER },
  ]
  const provider = await providerFor(lines)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '版本本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const episode = await episodeIn(request, book, [selected.id])
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    assert.equal((await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)).status, 'needs_review')

    // The source is reparsed: the version the script recorded moved on.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      db.prepare('UPDATE sources SET version_id=? WHERE id=?').run('moved-podcast-version', selected.id)
    } finally { db.close() }

    const stale = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(stale.scope_stale, true)
    assert.equal(stale.status, 'needs_review')

    // Direct voice must not inherit the old approval.
    const speechBefore = provider.calls.filter(call => call.path.endsWith('/audio/speech')).length
    await assert.rejects(request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}), /版本已变化/)
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, speechBefore)

    // Regenerating against the new version clears stale and records it.
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    const refreshed = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(refreshed.scope_stale, false)
    assert.equal(refreshed.sources[0].version_id, 'moved-podcast-version')
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R3-T17: editing one line re-synthesizes only that line and keeps the other spans byte-identical', { timeout: 30_000 }, async () => {
  const scriptLines = [
    { speaker_id: 'speaker-host', text: 'A 段先讲标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-researcher', text: 'B 段核对标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-host', text: 'C 段收束。', evidence_excerpt: SELECTED_MARKER },
  ]
  const provider = await providerFor(scriptLines, toneFor)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '重做本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const episode = await episodeIn(request, book, [selected.id])
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    const firstVoice = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(firstVoice.status, 'completed', firstVoice.error)
    const speech = () => provider.calls.filter(call => call.path.endsWith('/audio/speech')).length
    assert.equal(speech(), 3)
    const firstDetail = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    const firstPlayback = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}/playback`)
    const firstAudio = await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${firstDetail.timeline_id}.wav`))

    // Only B changes; the episode leaves its approval behind.
    const edited = await request('PATCH', `/api/notebooks/${book.id}/podcasts/${episode.id}/lines/1`, { text: 'B 段改过的台词。' })
    assert.equal(edited.status, 'needs_review')
    assert.equal(edited.lines[1].text, 'B 段改过的台词。')

    const secondVoice = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(secondVoice.status, 'completed', secondVoice.error)
    assert.equal(speech(), 4, 'only the changed line is sent to the speech provider again')
    const secondDetail = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.notEqual(secondDetail.timeline_id, firstDetail.timeline_id)
    const secondPlayback = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}/playback`)
    const secondAudio = await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${secondDetail.timeline_id}.wav`))

    const span = (playback, position) => playback.segments.find(item => item.position === position)
    // Compare the PCM clips themselves: the WAV data chunk starts after the
    // header, and a few pre-processed frames on the edited B clip may shift
    // what follows it, so the unchanged C clip is searched near its span.
    const pcm = (audio, segment) => {
      const data = audio.indexOf(Buffer.from('data')) + 8
      const firstFrame = Math.round((segment.start_ms * RATE) / 1000)
      const frames = Math.round(((segment.end_ms - segment.start_ms) * RATE) / 1000)
      return audio.subarray(data + firstFrame * 2, data + (firstFrame + frames) * 2)
    }
    assert.deepEqual(pcm(secondAudio, span(secondPlayback, 0)), pcm(firstAudio, span(firstPlayback, 0)))
    const needle = pcm(firstAudio, span(firstPlayback, 2))
    const expected = firstAudio.indexOf(Buffer.from('data')) + 8 + Math.round((span(firstPlayback, 2).start_ms * RATE) / 1000) * 2
    let found = false
    for (let offset = Math.max(0, expected - 1024); offset <= expected + 1024; offset++) {
      if (secondAudio.subarray(offset, offset + needle.length).equals(needle)) {
        found = true
        break
      }
    }
    assert.ok(found, 'the unchanged C clip must be reused byte for byte')
    assert.notDeepEqual(pcm(secondAudio, span(secondPlayback, 1)), pcm(firstAudio, span(firstPlayback, 1)))
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R3-T17: a speech failure leaves the previous complete episode playable', { timeout: 30_000 }, async () => {
  const scriptLines = [
    { speaker_id: 'speaker-host', text: 'A 段先讲标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-researcher', text: 'B 段核对标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-host', text: 'C 段收束。', evidence_excerpt: SELECTED_MARKER },
  ]
  const failing = body => {
    if (String(body.input).includes('触发失败')) throw new Error('fixture speech failure')
    return toneFor(body)
  }
  const provider = await providerFor(scriptLines, failing)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '失败本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const episode = await episodeIn(request, book, [selected.id])
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    const firstVoice = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(firstVoice.status, 'completed', firstVoice.error)
    const firstDetail = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    const firstAudio = await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${firstDetail.timeline_id}.wav`))

    await request('PATCH', `/api/notebooks/${book.id}/podcasts/${episode.id}/lines/1`, { text: '触发失败的台词。' })
    const failed = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(failed.status, 'failed')

    // The old complete recording is still the published one.
    const after = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(after.has_audio, true)
    assert.equal(after.timeline_id, firstDetail.timeline_id)
    assert.deepEqual(await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${firstDetail.timeline_id}.wav`)), firstAudio)
    // The interruption endpoint waits for a re-reviewed script; the published
    // audio itself is still the old complete episode and stays on disk.
    await assert.rejects(request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}/playback`), /插话/)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R3-T17: a final write failure keeps the previous complete episode', { timeout: 30_000 }, async () => {
  const scriptLines = [
    { speaker_id: 'speaker-host', text: 'A 段先讲标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-researcher', text: 'B 段核对标记。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-host', text: 'C 段收束。', evidence_excerpt: SELECTED_MARKER },
  ]
  const provider = await providerFor(scriptLines, toneFor)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '写失败本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const episode = await episodeIn(request, book, [selected.id])
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    const first = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    const firstAudio = await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${first.timeline_id}.wav`))

    // The final database write is refused after the file is staged.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      db.exec("CREATE TRIGGER refuse_audio BEFORE UPDATE OF audio_name ON podcast_episodes WHEN NEW.audio_name <> OLD.audio_name BEGIN SELECT RAISE(ABORT,'refused'); END;")
    } finally { db.close() }

    await request('PATCH', `/api/notebooks/${book.id}/podcasts/${episode.id}/lines/1`, { text: '写失败时改过的台词。' })
    const failed = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(failed.status, 'failed')

    const after = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(after.has_audio, true)
    assert.equal(after.timeline_id, first.timeline_id)
    assert.deepEqual(await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${first.timeline_id}.wav`)), firstAudio)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})

test('R3-T17: an exhausted budget sends no first line and keeps the script unvoiced', { timeout: 30_000 }, async () => {
  const scriptLines = [
    { speaker_id: 'speaker-host', text: '预算不足时先说这句。', evidence_excerpt: SELECTED_MARKER },
    { speaker_id: 'speaker-researcher', text: '第二句也不该发出。', evidence_excerpt: SELECTED_MARKER },
  ]
  const provider = await providerFor(scriptLines, toneFor)
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await configured(request, provider)
    const book = await request('POST', '/api/notebooks', { name: '预算本' })
    const selected = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '选定资料', kind: 'text', content: selectedContent(),
    })
    const episode = await episodeIn(request, book, [selected.id])
    await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    await request('PATCH', `/api/notebooks/${book.id}/usage`, { request_limit: 0 })
    const before = provider.calls.filter(call => call.path.endsWith('/audio/speech')).length
    const failed = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(failed.status, 'failed')
    assert.match(String(failed.error), /额度|budget|足够/)
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, before)
    const after = await request('GET', `/api/notebooks/${book.id}/podcasts/${episode.id}`)
    assert.equal(after.has_audio, false)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})
