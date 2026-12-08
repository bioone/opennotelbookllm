// T15-B: the narrated preview must not claim more than it is.
//
// Two artifacts are covered here:
//   * the storyboard package (`storyboard.pkg`): text samples plus a real
//     WebVTT sidecar. It has no picture and no audio stream, and the response
//     says so instead of calling it decodable.
//   * the playable video (`final.mp4`): produced by an ffmpeg that is already
//     installed, and accepted only because an independent decoder sees a
//     picture track and an audio track in it.
//
// What is asserted throughout: every scene's timeline is the measured duration
// of that scene's real narration audio, and the exported captions carry those
// measured timecodes.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { root, startCore } from './fixtures.mjs'

const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]

const MP3_FIXTURE = path.join(root, 'crates', 'notebook-audio-preprocess', 'tests', 'fixtures', 'mono-bare.mp3')
const MP3_FIXTURE_MS = 360

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Mono PCM16 RIFF/WAVE with exactly `frames` playable frames. */
function wav(frames, rate = 16_000) {
  const data = Buffer.alloc(frames * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** The desktop stages narration audio as a bare `uuid.wav` / `uuid.mp3` key. */
async function stageNarration(dataDir, bytes, extension = 'wav') {
  const directory = path.join(dataDir, 'assets', 'videos', 'narration-staging')
  await mkdir(directory, { recursive: true })
  const key = `${randomUUID()}.${extension}`
  await writeFile(path.join(directory, key), bytes)
  return key
}

/** Parses a WebVTT file with nothing but the format itself. */
function vttCues(text) {
  assert.ok(text.startsWith('WEBVTT'), 'the caption file must start with the WebVTT signature')
  return text.slice('WEBVTT'.length).trim().split(/\n{2,}/).map(block => {
    const lines = block.split('\n')
    const timing = lines.findIndex(line => line.includes('-->'))
    assert.ok(timing >= 0, `cue has no timing line: ${JSON.stringify(block)}`)
    const [start, end] = lines[timing].split('-->').map(value => {
      const match = /^(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(value.trim())
      assert.ok(match, `bad WebVTT timecode: ${value}`)
      return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4])
    })
    return { start, end, text: lines.slice(timing + 1).join('\n') }
  })
}

/**
 * Reads the `mvhd` duration out of the storyboard package. This checks only
 * that the package's declared timeline follows the audio; it proves nothing
 * about playability, and the decoder tests are what decide that.
 */
function containerDuration(buf) {
  const boxes = buffer => {
    const found = []
    let offset = 0
    while (offset + 8 <= buffer.length) {
      const size = buffer.readUInt32BE(offset)
      const type = buffer.subarray(offset + 4, offset + 8).toString('ascii')
      if (size < 8 || offset + size > buffer.length) throw new Error(`损坏的封装盒 ${type}`)
      found.push({ type, payload: buffer.subarray(offset + 8, offset + size) })
      offset += size
    }
    if (offset !== buffer.length) throw new Error('封装末尾有无法读取的字节')
    return found
  }
  const moov = boxes(buf).find(box => box.type === 'moov')
  const mvhd = boxes(moov.payload).find(box => box.type === 'mvhd')
  assert.equal(mvhd.payload.readUInt32BE(12), 1000)
  return mvhd.payload.readUInt32BE(16)
}

/** Runs a tool, returning `null` instead of throwing when it is not installed. */
function tool(name, args, options = {}) {
  const result = spawnSync(name, args, { encoding: options.encoding ?? 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error?.code === 'ENOENT') return null
  return result
}

function hasTool(name) {
  const result = tool(name, ['-version'])
  return Boolean(result && result.status === 0 && new RegExp(`^${name} version`, 'm').test(result.stdout ?? ''))
}

const ffmpegMissing = !hasTool('ffmpeg')
const ffprobeMissing = !hasTool('ffprobe')
const encoderSkip = ffmpegMissing || ffprobeMissing ? 'ffmpeg/ffprobe are not on PATH; no encoding cross-check was run' : false

function ffprobe(entry, file, format = 'default=nw=1') {
  const result = tool('ffprobe', ['-v', 'error', '-show_entries', entry, '-of', format, file])
  assert.ok(result, 'ffprobe is not installed')
  assert.equal(result.status, 0, `ffprobe ${entry} failed: ${result.stderr}`)
  return result.stdout.replace(/\r/g, '').trim()
}

function ffprobeSeconds(file) {
  return Number(ffprobe('format=duration', file, 'csv=p=0'))
}

/** The duration of one stream, as the decoder reports it. */
function streamSeconds(file, selector = 'v:0') {
  const result = tool('ffprobe', ['-v', 'error', '-select_streams', selector, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file])
  assert.ok(result, 'ffprobe is not installed')
  assert.equal(result.status, 0, `ffprobe stream duration failed: ${result.stderr}`)
  return Number(result.stdout.replace(/\r/g, '').trim())
}

/** Decodes the frame at `seconds` and returns its dominant pixel colour. */
async function frameBackground(file, seconds) {
  // Written to a file rather than piped: a 1280x720 rgb24 frame is 2.7 MB and
  // a pipe can lose its tail when the encoder exits.
  const target = path.join(tmpdir(), `on-frame-${randomUUID()}.rgb`)
  try {
    const result = tool('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', target])
    assert.ok(result, 'ffmpeg is not installed')
    assert.equal(result.status, 0, `decoding a frame failed: ${result.stderr}`)
    const pixels = await readFile(target)
    assert.equal(pixels.length, 1280 * 720 * 3, 'expected one 1280x720 rgb24 frame')
    const histogram = new Map()
    for (let index = 0; index < pixels.length; index += 3) {
      const key = (pixels[index] << 16) | (pixels[index + 1] << 8) | pixels[index + 2]
      histogram.set(key, (histogram.get(key) ?? 0) + 1)
    }
    let background = 0
    let backgroundCount = 0
    for (const [key, count] of histogram) if (count > backgroundCount) { background = key; backgroundCount = count }
    // Everything far enough from the dominant colour is ink drawn on top of it.
    const distance = key => Math.abs((key >> 16) - (background >> 16)) + Math.abs(((key >> 8) & 0xff) - ((background >> 8) & 0xff)) + Math.abs((key & 0xff) - (background & 0xff))
    let inkCount = 0
    for (const [key, count] of histogram) if (distance(key) > 60) inkCount += count
    return { background, inkCount }
  } finally {
    await rm(target, { force: true })
  }
}

async function reviewedDeck(request, dataDir) {
  const book = await request('POST', '/api/notebooks', { name: '叙述视频' })
  const stage = path.join(dataDir, 'import-staging')
  const key = `${randomUUID()}.xlsx`
  await mkdir(stage)
  await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id],
    items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
    embed: false,
  })
  let done = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: '浓度比较\n42 mM' }],
    cells,
  })
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
    await delay(20)
    done = await request('GET', `/api/jobs/${done.id}`)
  }
  assert.equal(done.status, 'completed', done.error)
  return request('POST', `/api/notebooks/${book.id}/slides`, { source_id: done.source_id })
}

test('T15-B: the timeline is the measured narration audio, and the captions carry its timecodes', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    assert.equal(deck.pages.length, 2)
    // 27,200 frames at 16 kHz is exactly 1.700 s; 38,400 is exactly 2.400 s.
    // Neither is the 2000 ms the module used to invent.
    const video = await request('POST', `/api/slides/${deck.id}/video`, {
      scenes: [
        { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM', narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
        { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变', narration_audio: await stageNarration(app.dataDir, wav(38_400)) },
      ],
    })
    assert.deepEqual(
      video.scenes.map(scene => [scene.start_ms, scene.end_ms, scene.duration_ms, scene.duration_source, scene.narration_audio_ms]),
      [[0, 1700, 1700, 'narration_audio', 1700], [1700, 4100, 2400, 'narration_audio', 2400]],
    )
    assert.equal(video.duration_ms, 4100)
    assert.equal(video.duration_source, 'narration_audio')
    assert.equal(video.measured_scenes, 2)
    assert.equal(video.estimated_scenes, 0)

    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)
    assert.equal(sha256(await readFile(path.join(directory, 'scene-1.pkg'))), video.scenes[0].segment_sha256)
    assert.equal(containerDuration(await readFile(path.join(directory, 'scene-1.pkg'))), 1700)

    const packaged = await request('GET', `/api/videos/${video.id}/package`)
    assert.equal(packaged.decodable, undefined, 'the old field claimed a decoder verdict this module never had')
    assert.equal(packaged.storyboard.container_shape, 'self_parsed_boxes')
    assert.equal(packaged.storyboard.decoder_verified, false)
    assert.equal(packaged.storyboard.playable, false)
    assert.equal(packaged.storyboard.video_streams, 0)
    assert.equal(packaged.storyboard.audio_streams, 0)
    assert.equal(packaged.storyboard.text_samples, 2)
    assert.equal(packaged.duration_ms, 4100)
    assert.equal(packaged.duration_source, 'narration_audio')
    assert.equal(packaged.media, packaged.video.playable ? 'playable_video' : 'storyboard_preview')
    assert.equal(await readFile(path.join(directory, 'final.vtt'), 'utf8'), packaged.vtt)
    assert.equal(await readFile(path.join(directory, 'final.srt'), 'utf8'), '1\n00:00:00,000 --> 00:00:01,700\n浓度 42 mM\n\n2\n00:00:01,700 --> 00:00:04,100\n备注页不随单位改变\n\n')
    assert.deepEqual(vttCues(packaged.vtt).map(cue => [cue.start, cue.end]), [[0, 1700], [1700, 4100]])
    assert.deepEqual(vttCues(packaged.vtt).map(cue => cue.text), ['浓度 42 mM', '备注页不随单位改变'])
    assert.deepEqual(packaged.timeline.map(scene => [scene.start_ms, scene.end_ms]), [[0, 1700], [1700, 4100]])

    const storyboard = Buffer.from(packaged.storyboard.base64, 'base64')
    assert.equal(sha256(storyboard), video.final_sha256)
    assert.equal(containerDuration(storyboard), 4100)

    // Replacing one scene's narration audio moves that scene's timeline and
    // leaves the other scene's bytes untouched.
    const scene1 = await readFile(path.join(directory, 'scene-1.pkg'))
    const scene1Time = (await stat(path.join(directory, 'scene-1.pkg'))).mtimeMs
    await delay(40)
    const replaced = await request('PATCH', `/api/videos/${video.id}/scenes/2`, {
      narration: '第二场改为强调实验条件。',
      subtitle: '条件改变后需要重测',
      narration_audio: await stageNarration(app.dataDir, wav(49_600)),
    })
    assert.equal(replaced.scenes[0].segment_sha256, video.scenes[0].segment_sha256)
    assert.equal(replaced.scenes[0].built_at, video.scenes[0].built_at)
    assert.equal(replaced.scenes[0].rebuilt, false)
    assert.equal(replaced.scenes[0].duration_ms, 1700)
    assert.equal(replaced.scenes[1].rebuilt, true)
    assert.equal(replaced.scenes[1].duration_ms, 3100)
    assert.deepEqual(replaced.scenes.map(scene => [scene.start_ms, scene.end_ms]), [[0, 1700], [1700, 4800]])
    assert.equal(replaced.duration_ms, 4800)
    assert.deepEqual(await readFile(path.join(directory, 'scene-1.pkg')), scene1)
    assert.equal((await stat(path.join(directory, 'scene-1.pkg'))).mtimeMs, scene1Time)
    const rebuilt = await request('GET', `/api/videos/${video.id}/package`)
    assert.deepEqual(vttCues(rebuilt.vtt).map(cue => [cue.start, cue.end]), [[0, 1700], [1700, 4800]])
    assert.deepEqual(vttCues(rebuilt.vtt).map(cue => cue.text), ['浓度 42 mM', '条件改变后需要重测'])
    assert.equal(containerDuration(Buffer.from(rebuilt.storyboard.base64, 'base64')), 4800)

    // Same narration text, different audio length: the scene must be rebuilt,
    // because the segment's timeline changed even though its words did not.
    const remeasured = await request('PATCH', `/api/videos/${video.id}/scenes/2`, {
      narration: '第二场改为强调实验条件。',
      subtitle: '条件改变后需要重测',
      narration_audio: await stageNarration(app.dataDir, await readFile(MP3_FIXTURE), 'mp3'),
    })
    assert.notEqual(remeasured.scenes[1].segment_sha256, replaced.scenes[1].segment_sha256)
    assert.equal(remeasured.scenes[1].duration_ms, MP3_FIXTURE_MS)
    assert.equal(remeasured.scenes[1].narration_audio_ext, 'mp3')
    assert.equal(remeasured.duration_ms, 1700 + MP3_FIXTURE_MS)
  } finally { await app.cleanup() }
})

test('T15-B: a scene with no narration audio is reported as estimated, never as measured', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const scenes = [
      { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM' },
      { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变' },
    ]
    const video = await request('POST', `/api/slides/${deck.id}/video`, { scenes })
    assert.deepEqual(
      video.scenes.map(scene => [scene.duration_ms, scene.duration_source, scene.duration_note, scene.narration_audio_ms ?? null]),
      [[2000, 'estimated', 'no_narration_audio', null], [2000, 'estimated', 'no_narration_audio', null]],
    )
    assert.equal(video.duration_source, 'estimated')
    assert.equal(video.measured_scenes, 0)
    assert.equal(video.estimated_scenes, 2)
    // Without real narration audio there is no honest audio track to encode,
    // so the encoder is not run and the reason is stated.
    assert.equal(video.encoder.state, 'degraded')
    assert.equal(video.encoder.reason, 'missing_narration_audio')
    assert.equal(video.encoder.playable, false)

    const mixed = await request('PATCH', `/api/videos/${video.id}/scenes/1`, {
      narration: scenes[0].narration,
      subtitle: scenes[0].subtitle,
      narration_audio: await stageNarration(app.dataDir, wav(27_200)),
    })
    assert.equal(mixed.duration_source, 'mixed')
    assert.equal(mixed.measured_scenes, 1)
    assert.equal(mixed.estimated_scenes, 1)
    assert.deepEqual(mixed.scenes.map(scene => [scene.start_ms, scene.end_ms, scene.duration_source]), [[0, 1700, 'narration_audio'], [1700, 3700, 'estimated']])
    assert.equal(mixed.encoder.state, 'degraded')
    assert.equal(mixed.encoder.reason, 'missing_narration_audio')

    const packaged = await request('GET', `/api/videos/${video.id}/package`)
    assert.equal(packaged.duration_ms, 3700)
    assert.equal(packaged.duration_source, 'mixed')
    assert.equal(packaged.media, 'storyboard_preview')
    assert.equal(packaged.video_base64, null, 'no video is offered when none was produced')
    assert.deepEqual(vttCues(packaged.vtt).map(cue => [cue.start, cue.end, cue.text]), [[0, 1700, '浓度 42 mM'], [1700, 3700, '备注页不随单位改变']])
  } finally { await app.cleanup() }
})

test('T15-B: unreadable narration audio fails the request instead of quietly estimating', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const scenes = [
      { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM' },
      { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变' },
    ]
    await assert.rejects(
      request('POST', `/api/slides/${deck.id}/video`, { scenes: [{ ...scenes[0], narration_audio: `${randomUUID()}.wav` }, scenes[1]] }),
      /旁白音频/,
    )
    const corrupt = await stageNarration(app.dataDir, Buffer.from('not audio at all'))
    await assert.rejects(
      request('POST', `/api/slides/${deck.id}/video`, { scenes: [{ ...scenes[0], narration_audio: corrupt }, scenes[1]] }),
      /旁白音频/,
    )
    const traversal = await stageNarration(app.dataDir, wav(16_000))
    await assert.rejects(
      request('POST', `/api/slides/${deck.id}/video`, { scenes: [{ ...scenes[0], narration_audio: `../${traversal}` }, scenes[1]] }),
      /旁白音频/,
    )
    assert.deepEqual(await readdir(path.join(app.dataDir, 'assets', 'videos')), ['narration-staging'])
  } finally { await app.cleanup() }
})

test('T15-B: real durations survive a restart, and stale audio is dropped when the line changes', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const video = await request('POST', `/api/slides/${deck.id}/video`, {
      scenes: [
        { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM', narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
        { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变', narration_audio: await stageNarration(app.dataDir, wav(38_400)) },
      ],
    })
    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)

    // A subtitle-only edit keeps the narration audio, so the real duration
    // stays. The segment is rewritten because the caption lives inside this
    // container; what must not change is the timeline.
    const captionEdit = await request('PATCH', `/api/videos/${video.id}/scenes/1`, { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mmol/L' })
    assert.deepEqual(
      [captionEdit.scenes[0].duration_ms, captionEdit.scenes[0].duration_source, captionEdit.scenes[0].narration_audio_ms],
      [1700, 'narration_audio', 1700],
    )
    assert.equal((await readFile(path.join(directory, 'narration-1.wav'))).length, wav(27_200).length)
    assert.equal(captionEdit.duration_ms, 4100)
    assert.equal(vttCues((await request('GET', `/api/videos/${video.id}/package`)).vtt)[0].text, '浓度 42 mmol/L')
    assert.equal(captionEdit.scenes[1].rebuilt, false, 'scene 2 did not change, so it must not be rebuilt')

    // A narration edit without new audio drops the audio that no longer matches.
    const lineEdit = await request('PATCH', `/api/videos/${video.id}/scenes/1`, { narration: '第一场改为强调浓度是 42。', subtitle: '浓度 42 mmol/L' })
    assert.deepEqual(
      [lineEdit.scenes[0].duration_ms, lineEdit.scenes[0].duration_source, lineEdit.scenes[0].duration_note],
      [2000, 'estimated', 'no_narration_audio'],
    )
    assert.equal(lineEdit.scenes[0].rebuilt, true)
    await assert.rejects(readFile(path.join(directory, 'narration-1.wav')))
    // Scene 2 never changed, so its audio and its duration are still real.
    assert.equal(lineEdit.scenes[1].duration_ms, 2400)
    assert.equal(lineEdit.scenes[1].rebuilt, false)
    assert.equal(lineEdit.encoder.reason, 'missing_narration_audio')

    // Re-opening the workspace re-measures from the kept bytes instead of
    // trusting anything cached.
    const reopened = await request('GET', `/api/videos/${video.id}`)
    assert.deepEqual(reopened.scenes.map(scene => [scene.duration_ms, scene.duration_source]), [[2000, 'estimated'], [2400, 'narration_audio']])
    assert.equal(reopened.duration_ms, 4400)
  } finally { await app.cleanup() }
})

test('T15-B: a real decoder reads back the narration durations and the caption timecodes', { skip: ffprobeMissing ? 'ffprobe is not on PATH; no decoder cross-check was run' : false, timeout: 60_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const video = await request('POST', `/api/slides/${deck.id}/video`, {
      scenes: [
        { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM', narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
        { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变', narration_audio: await stageNarration(app.dataDir, await readFile(MP3_FIXTURE), 'mp3') },
      ],
    })
    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)
    await request('GET', `/api/videos/${video.id}/package`)

    // 1. The durations the module used, measured again by ffprobe from the
    //    audio copies the render kept beside the segments.
    const wavSeconds = ffprobeSeconds(path.join(directory, 'narration-1.wav'))
    const mp3Seconds = ffprobeSeconds(path.join(directory, 'narration-2.mp3'))
    assert.equal(Math.round(wavSeconds * 1000), 1700)
    assert.equal(Math.round(mp3Seconds * 1000), MP3_FIXTURE_MS)
    assert.deepEqual(video.scenes.map(scene => scene.duration_ms), [Math.round(wavSeconds * 1000), Math.round(mp3Seconds * 1000)])

    // 2. The exported WebVTT, decoded by ffmpeg's own demuxer: pts_time and
    //    duration_time per cue must be the real cumulative timeline.
    const packets = ffprobe('packet=pts_time,duration_time', path.join(directory, 'final.vtt'), 'csv=p=0')
    const cues = packets.split('\n').map(line => line.split(',').map(Number))
    assert.deepEqual(
      cues.map(([start, duration]) => [Math.round(start * 1000), Math.round(start * 1000) + Math.round(duration * 1000)]),
      [[0, 1700], [1700, 1700 + MP3_FIXTURE_MS]],
    )

    // 3. The storyboard package is honestly still not playable: no decoder can
    //    take a picture or a sound out of it, and the store never says it can.
    const storyboardPath = path.join(directory, 'storyboard.pkg')
    const streams = ffprobe('stream=codec_type', storyboardPath, 'csv=p=0')
    const kinds = streams.split('\n').map(line => line.trim()).filter(Boolean)
    assert.deepEqual(kinds.filter(kind => ['video', 'audio'].includes(kind)), [], `unexpected stream types: ${streams}`)
    assert.notEqual(spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', storyboardPath, '-f', 'null', '-']).status, 0)
  } finally { await app.cleanup() }
})

test('T15-B/S1: the external encoder really produces a picture track and an audio track', { skip: encoderSkip, timeout: 120_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const video = await request('POST', `/api/slides/${deck.id}/video`, {
      scenes: [
        { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM', narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
        { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变', narration_audio: await stageNarration(app.dataDir, wav(38_400)) },
      ],
    })
    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)
    const playable = path.join(directory, 'final.mp4')

    assert.equal(video.encoder.state, 'ready')
    assert.equal(video.encoder.playable, true)
    assert.equal(video.encoder.decoder_verified, true)
    assert.equal(video.encoder.decoder, 'ffprobe')
    assert.equal(video.encoder.video_sha256, sha256(await readFile(playable)))
    assert.equal(video.encoder.video_bytes, (await stat(playable)).size)

    // The core reports the decoder's verdict, and it is a decoder's verdict
    // rather than this module's own box parser.
    const probe = video.encoder.probe
    assert.equal(probe.video_streams, 1)
    assert.equal(probe.audio_streams, 1)
    assert.equal(probe.subtitle_streams, 1)
    assert.ok(probe.codecs.includes('h264'), `expected h264 in ${probe.codecs}`)
    assert.ok(probe.codecs.includes('aac'), `expected aac in ${probe.codecs}`)
    assert.match(probe.container, /mp4/)
    assert.equal(video.encoder.picture, 'subtitle_on_color')

    // The encoded length is the sum of the narration durations as ffprobe
    // measures them, so a fixed per-scene constant could not satisfy this. The
    // picture stream is checked on its own as well: the audio track would mask
    // a wrong video length, because it is as long as the real narration is.
    const narrationMs = Math.round(ffprobeSeconds(path.join(directory, 'narration-1.wav')) * 1000)
      + Math.round(ffprobeSeconds(path.join(directory, 'narration-2.wav')) * 1000)
    assert.equal(narrationMs, 4100)
    assert.ok(Math.abs(probe.duration_ms - narrationMs) <= 50, `decoded duration was ${probe.duration_ms}, narration totals ${narrationMs}`)
    assert.ok(Math.abs(streamSeconds(playable) * 1000 - narrationMs) <= 50, `the picture track is ${streamSeconds(playable)}s, narration totals ${narrationMs}ms`)

    // The claim is checked again here, outside the core, by ffprobe and by a
    // full decode of every frame and every sample.
    assert.deepEqual(
      ffprobe('stream=codec_type', playable).replace(/codec_type=/g, '').split('\n').sort(),
      ['audio', 'subtitle', 'video'],
    )
    assert.ok(Math.abs(Number(ffprobe('format=duration', playable, 'csv=p=0')) * 1000 - narrationMs) <= 50)
    const decode = tool('ffmpeg', ['-hide_banner', '-v', 'error', '-i', playable, '-f', 'null', '-'])
    assert.equal(decode.status, 0, `a real decode failed: ${decode.stderr}`)

    // The picture really follows the scene timeline: two different backgrounds
    // at the two scenes' times, and the cut between them happens where the
    // first narration ends (1.700 s), not somewhere else.
    const first = await frameBackground(playable, 0.5)
    const second = await frameBackground(playable, 2.5)
    const afterTheCut = await frameBackground(playable, 1.8)
    const distance = (left, right) => Math.abs((left >> 16) - (right >> 16))
      + Math.abs(((left >> 8) & 0xff) - ((right >> 8) & 0xff))
      + Math.abs((left & 0xff) - (right & 0xff))
    assert.ok(distance(first.background, second.background) > 30, `the two scenes share a background: ${first.background} vs ${second.background}`)
    assert.ok(distance(afterTheCut.background, first.background) > 30, `at 1.8s the picture is still the first scene (${afterTheCut.background})`)
    assert.ok(distance(afterTheCut.background, second.background) < 30, `at 1.8s the picture should already be the second scene (${afterTheCut.background} vs ${second.background})`)
    assert.ok(first.inkCount > 500, `no caption ink in scene 1 (${first.inkCount} pixels)`)
    assert.ok(second.inkCount > 500, `no caption ink in scene 2 (${second.inkCount} pixels)`)

    // The response carries the same bytes, and the storyboard is still there
    // as its own honestly labelled artifact.
    const packaged = await request('GET', `/api/videos/${video.id}/package`)
    assert.equal(packaged.media, 'playable_video')
    assert.equal(packaged.storyboard.playable, false)
    assert.equal(packaged.storyboard.video_streams, 0)
    assert.equal(packaged.video_base64, (await readFile(playable)).toString('base64'))

    // Re-encoding after a scene changes must work with narration audio whose
    // sample rate differs from the other scene's: 16 kHz PCM next to an 8 kHz
    // MP3 is exactly what the concat would break on.
    const mixed = await request('PATCH', `/api/videos/${video.id}/scenes/2`, {
      narration: '第二场只保留备注。',
      subtitle: '备注页不随单位改变',
      narration_audio: await stageNarration(app.dataDir, await readFile(MP3_FIXTURE), 'mp3'),
    })
    assert.equal(mixed.duration_ms, 1700 + MP3_FIXTURE_MS)
    assert.equal(mixed.encoder.state, 'ready')
    assert.equal(mixed.encoder.playable, true)
    assert.equal(mixed.encoder.probe.video_streams, 1)
    assert.equal(mixed.encoder.probe.audio_streams, 1)
    assert.ok(Math.abs(mixed.encoder.probe.duration_ms - (1700 + MP3_FIXTURE_MS)) <= 50, `decoded duration was ${mixed.encoder.probe.duration_ms}`)
    assert.equal(video.encoder.video_sha256 === mixed.encoder.video_sha256, false, 'the re-encoded video must differ from the first one')
  } finally { await app.cleanup() }
})

test('T15-B/S1: without an encoder the render still publishes, and says why it has no video', { timeout: 30_000 }, async () => {
  const previous = process.env.ON_FFMPEG
  process.env.ON_FFMPEG = 'definitely-not-an-encoder'
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const video = await request('POST', `/api/slides/${deck.id}/video`, {
      scenes: [
        { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM', narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
        { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变', narration_audio: await stageNarration(app.dataDir, wav(38_400)) },
      ],
    })
    // The storyboard is complete and real; only the encoded video is missing.
    assert.deepEqual(video.scenes.map(scene => [scene.duration_ms, scene.duration_source]), [[1700, 'narration_audio'], [2400, 'narration_audio']])
    assert.equal(video.duration_ms, 4100)
    assert.equal(video.encoder.state, 'degraded')
    assert.equal(video.encoder.reason, 'encoder_missing')
    assert.equal(video.encoder.playable, false)
    assert.equal(video.encoder.decoder_verified, false)
    assert.match(video.encoder.detail, /ON_FFMPEG/)

    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)
    const files = await readdir(directory)
    assert.ok(!files.includes('final.mp4'), `a video must not exist when the encoder is missing: ${files}`)
    assert.ok(files.includes('storyboard.pkg'))
    assert.equal(containerDuration(await readFile(path.join(directory, 'storyboard.pkg'))), 4100)

    const packaged = await request('GET', `/api/videos/${video.id}/package`)
    assert.equal(packaged.media, 'storyboard_preview')
    assert.equal(packaged.video_base64, null, 'no video is offered when none was produced')
    assert.equal(packaged.video.reason, 'encoder_missing')
    assert.deepEqual(vttCues(packaged.vtt).map(cue => [cue.start, cue.end]), [[0, 1700], [1700, 4100]])
  } finally {
    await app.cleanup()
    if (previous === undefined) delete process.env.ON_FFMPEG
    else process.env.ON_FFMPEG = previous
  }
})
