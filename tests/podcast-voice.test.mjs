import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, root, startCore, waitForJob } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'

const firstQuote = '干燥记录确认静置时间为 80 秒。'
const secondQuote = '湿润记录确认静置时间为 120 秒。'
const firstLine = '先说明干燥条件。'
const secondLine = '再复核湿润条件。'
const spokenQuestion = '对当前实验条件再解释一次。'
const clip = wav(12_000, 24_000, 610).toString('base64')
const hostAudio = wav(18_000, 24_000, 725)
const position = 2_800
const clips = {
  [firstLine]: wav(81_600, 24_000, 330),
  [secondLine]: wav(28_800, 24_000, 500),
}
const base = (book, episode) => `/api/notebooks/${book.id}/podcasts/${episode.id}`
const playbackPath = (book, episode) => `${base(book, episode)}/playback`
const channel = (provider, name) => provider.calls.filter(call => call.path.endsWith(name))

function assertPcm(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE')
  assert.equal(bytes.toString('ascii', 36, 40), 'data')
  assert.equal(bytes.readUInt16LE(20), 1)
  assert.equal(bytes.readUInt16LE(22), 1)
  assert.equal(bytes.readUInt16LE(34), 16)
  const samples = bytes.subarray(44)
  assert.equal(samples.length, bytes.readUInt32LE(40))
  assert(samples.some(byte => byte !== 0))
  return { rate: bytes.readUInt32LE(24), frames: samples.length / 2 }
}

function validateMic(body, contentType) {
  assert.match(contentType, /^multipart\/form-data; boundary=/)
  const riff = body.indexOf('RIFF')
  assert(riff > 0)
  const wavEnd = riff + 8 + body.readUInt32LE(riff + 4)
  assert.deepEqual(assertPcm(body.subarray(riff, wavEnd)), { rate: 16_000, frames: 8_000 })
}

async function setup(t, options = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({
    transcribe: async (body, contentType) => {
      validateMic(body, contentType)
      return options.transcribe ? await options.transcribe() : spokenQuestion
    },
    speechAudio: body => options.speechAudio ? options.speechAudio(body) : clips[body.input] ?? hostAudio,
    reply: body => {
      const system = body.messages[0].content
      if (system.startsWith('Podcast voice interruption.')) {
        const input = JSON.parse(body.messages.at(-1).content)
        assert.equal(input.question, spokenQuestion)
        if (options.answer) return JSON.stringify(options.answer(input))
        assert.equal(input.speaker_name, '主持人')
        assert.equal(input.evidence_excerpt, firstQuote)
        return JSON.stringify({ answer: `按记录核对。${firstQuote}`, evidence_excerpt: firstQuote })
      }
      if (system.startsWith('你是播客台词编辑')) return JSON.stringify({ lines: [
        { speaker_id: 'speaker-host', text: firstLine, evidence_excerpt: firstQuote },
        { speaker_id: 'speaker-researcher', text: secondLine, evidence_excerpt: secondQuote },
      ] })
      return '## 对照提纲\n按条件复核两条记录。'
    },
  })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Voice fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'voice-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '带出处的播客' })
  const other = await request('POST', '/api/notebooks', { name: '另一间工作区' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, kind: 'text', title: '实验条件记录', content: firstQuote + secondQuote,
  })
  const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
    title: '语音插问验证', briefing: firstQuote + secondQuote, speaker_ids: ['speaker-host', 'speaker-researcher'],
    // The notebook scope is explicit: the script may only cite this source.
    source_ids: [source.id],
  })
  const voice = async () => waitForJob(request, await request('POST', `${base(book, episode)}/voice`, {}))
  const script = await waitForJob(request, await request('POST', `${base(book, episode)}/speak`, {}))
  assert.equal(script.status, 'completed', script.error)
  if (!options.legacy) {
    const job = await voice()
    assert.equal(job.status, 'completed', job.error)
  }
  const [episodeInfo] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
  return { app, request, provider, book, other, source, episode: episodeInfo, voice }
}

function pause(request, playback, timeline, position_ms = position) {
  return request('POST', `${playback}/voice-pause`, { timeline_id: timeline, position_ms })
}

function voiceBody(timeline, request_id = randomUUID(), audio_base64 = clip) {
  return { timeline_id: timeline, position_ms: position, request_id, audio_base64 }
}

test('voice interruption uses measured playback time, returns audible grounded speech and resumes the saved position', { timeout: 35_000 }, async t => {
  const { app, request, provider, book, other, episode } = await setup(t)
  const playback = playbackPath(book, episode)
  const state = await request('GET', playback)
  assert.equal(state.voice_ready, true)
  assert.equal(state.timeline_id, episode.timeline_id)
  assert.equal(state.duration_ms, 4_600)
  assert.deepEqual(state.segments.map(item => [item.position, item.start_ms, item.end_ms]),
    [[0, 0, 3_400], [1, 3_400, 4_600]])
  const output = await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${episode.timeline_id}.wav`))
  assert.deepEqual(assertPcm(output), { rate: 24_000, frames: 110_400 })
  assert.equal(episode.audio_format, 'wav')
  assert.notEqual(episode.lines[0].evidence_id, 'briefing')
  assert.equal(channel(provider, '/audio/transcriptions').length, 0)
  await assert.rejects(pause(request, playbackPath(other, episode), state.timeline_id), error => error.status === 404)
  await assert.rejects(pause(request, playback, randomUUID()), error => [400, 409].includes(error.status))
  await assert.rejects(pause(request, playback, state.timeline_id, state.duration_ms), error => error.status === 400)

  const checkpoint = await pause(request, playback, state.timeline_id)
  assert.equal(checkpoint.position_ms, position)
  assert.equal(checkpoint.status, 'paused')
  await assert.rejects(request('POST', `${playback}/voice-interrupt`, voiceBody(state.timeline_id, randomUUID(), 'aGVsbG8=')),
    error => error.status === 400)
  assert.equal(channel(provider, '/audio/transcriptions').length, 0)

  const body = voiceBody(state.timeline_id)
  const reply = await request('POST', `${playback}/voice-interrupt`, body)
  assert.equal(reply.transcript, spokenQuestion)
  assert.equal(reply.speaker_name, '主持人')
  assert.equal(reply.line_position, 0, '2.8 seconds is still in the longer first line')
  assert.equal(reply.evidence_id, episode.lines[0].evidence_id)
  assert.equal(reply.evidence_excerpt, firstQuote)
  assert(reply.answer.includes(firstQuote))
  assert.equal(reply.resume_position_ms, position)
  assert(Number.isFinite(reply.latency_ms) && reply.latency_ms >= 0)
  const audio = assertPcm(Buffer.from(reply.audio_base64, 'base64'))
  assert.equal(audio.frames / audio.rate, 0.75)
  assert.equal(channel(provider, '/audio/transcriptions').length, 1)
  assert.equal(channel(provider, '/audio/speech').at(-1).body.voice, 'alloy')
  assert.equal(channel(provider, '/audio/speech').length, 3)
  await assert.rejects(request('POST', `${playback}/voice-interrupt`, body), error => error.status === 409)
  assert.equal(channel(provider, '/audio/transcriptions').length, 1, 'the same recording request cannot be sent twice')

  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const retained = await read('GET', playback)
    assert.equal(retained.position_ms, position)
    assert.equal(retained.status, 'paused')
    assert(!JSON.stringify(retained).includes(spokenQuestion))
    assert(!JSON.stringify(retained).includes(reply.audio_base64))
    const resumed = await read('POST', `${playback}/resume`, { timeline_id: state.timeline_id })
    assert.equal(resumed.position_ms, position)
    assert.equal(resumed.playback.status, 'playing')
    assert.equal(channel(provider, '/audio/transcriptions').length, 1)
  } finally {
    await reopened.cleanup()
  }
})

test('the voice workflow stops after resume or unsupported evidence, and rejects a detached source', { timeout: 35_000 }, async t => {
  let hold = true
  const heard = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, provider, book, episode, source } = await setup(t, {
    transcribe: async () => {
      if (hold) {
        heard.resolve()
        await release.promise
      }
      return spokenQuestion
    },
    answer: () => ({ answer: '我会朗读另一段引文。', evidence_excerpt: '这句话不在当前证据里。' }),
  })
  const playback = playbackPath(book, episode)
  const timeline = episode.timeline_id
  const baseline = channel(provider, '/audio/speech').length
  const replies = () => provider.calls.filter(call =>
    call.body.messages?.[0]?.content?.startsWith('Podcast voice interruption.'))
  await pause(request, playback, timeline)
  const body = voiceBody(timeline)
  const pending = request('POST', `${playback}/voice-interrupt`, body).then(result => ({ result }), error => ({ error }))
  try {
    await Promise.race([heard.promise, delay(5000, undefined, { ref: false })
      .then(() => assert.fail('transcription provider did not receive the recording'))])
    await assert.rejects(request('POST', `${playback}/voice-interrupt`, voiceBody(timeline)), error => error.status === 409)
    const resumed = await request('POST', `${playback}/resume`, { timeline_id: timeline })
    assert.equal(resumed.position_ms, position)
  } finally {
    release.resolve()
  }
  const cancelled = await pending
  assert.equal(cancelled.error?.status, 409)
  assert.equal(replies().length, 0)
  assert.equal(channel(provider, '/audio/speech').length, baseline)

  hold = false
  await pause(request, playback, timeline)
  await assert.rejects(request('POST', `${playback}/voice-interrupt`, voiceBody(timeline)),
    error => [400, 422, 502].includes(error.status))
  assert.equal(replies().length, 1)
  assert.equal(channel(provider, '/audio/speech').length, baseline)
  const after = await request('GET', playback)
  assert.equal(after.position_ms, position)
  assert.equal(after.status, 'paused')

  const transcriptions = channel(provider, '/audio/transcriptions').length
  await request('DELETE', `/api/notebooks/${book.id}/sources/${source.id}`)
  await assert.rejects(request('POST', `${playback}/voice-interrupt`, voiceBody(timeline)),
    error => [400, 404, 409].includes(error.status))
  assert.equal(channel(provider, '/audio/transcriptions').length, transcriptions)
  assert.equal(channel(provider, '/audio/speech').length, baseline)
})

test('legacy audio stays usable until reviewed lines publish a verifiable voice timeline', { timeout: 30_000 }, async t => {
  let malformed = true
  const { app, book, episode } = await setup(t, {
    legacy: true, speechAudio: body => malformed ? Buffer.alloc(48, 7) : clips[body.input] ?? hostAudio,
  })
  await app.core.stop()
  const directory = path.join(app.dataDir, 'assets', 'podcasts')
  await mkdir(directory, { recursive: true })
  const oldFile = `${episode.id}.mp3`
  const oldAudio = await readFile(path.join(root, 'crates/notebook-audio-preprocess/tests/fixtures/stereo-cbr.mp3'))
  await writeFile(path.join(directory, oldFile), oldAudio)
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare("UPDATE podcast_episodes SET audio_name=?,status='voiced' WHERE id=?").run(oldFile, episode.id)
  } finally {
    db.close()
  }
  const reopened = await startCore(app.dataDir)
  try {
    const request = reopened.core.request.bind(reopened.core)
    const read = () => request('GET', `/api/notebooks/${book.id}/podcasts`).then(([value]) => value)
    const initial = await read()
    assert.equal(initial.audio_format, 'mp3')
    assert.equal(initial.timeline_id, null)
    assert.equal((await request('GET', playbackPath(book, episode))).voice_ready, false)
    const upgrade = async () => waitForJob(request, await request('POST', `${base(book, episode)}/voice`, {}))
    assert.equal((await upgrade()).status, 'failed')
    assert.equal((await read()).audio_format, 'mp3')
    assert.deepEqual(await readFile(path.join(directory, oldFile)), oldAudio)
    malformed = false
    const upgraded = await upgrade()
    assert.equal(upgraded.status, 'completed', upgraded.error)
    const voiced = await read()
    assert.equal(voiced.audio_format, 'wav')
    assert.equal((await request('GET', playbackPath(book, episode))).timeline_id, voiced.timeline_id)
    assert.deepEqual(assertPcm(await readFile(path.join(directory, `${voiced.timeline_id}.wav`))),
      { rate: 24_000, frames: 110_400 })
  } finally {
    await reopened.cleanup()
  }
})
