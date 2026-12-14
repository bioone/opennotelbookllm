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
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { binary, root, startCore, mockProvider } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'
import { videoPublicationTests } from './video-publication.mjs'
import { videoReviewTests } from './video-review.mjs'
import { explainerJobTests } from './video-jobs.mjs'

videoPublicationTests({ reviewedDeck, stageNarration })
videoReviewTests({ reviewedDeck, stageNarration })
explainerJobTests({ reviewedDeck, stageNarration })

const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]

const MP3_FIXTURE = path.join(root, 'crates', 'notebook-audio-preprocess', 'tests', 'fixtures', 'mono-bare.mp3')
const MP3_FIXTURE_MS = 360

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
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

// A skip is not evidence, and this file is the only evidence for the claims that
// the film has a real picture track, a real audio track, and per-scene locality.
// The environment that gates the work must therefore have the encoder: CI sets
// ON_REQUIRE_ENCODER=1, and a missing ffmpeg fails the file loudly instead of
// quietly deleting six cross-checks. Unset locally, where ffmpeg is optional and
// the honest outcome is "not run", not "passed".
if (process.env.ON_REQUIRE_ENCODER === '1' && (ffmpegMissing || ffprobeMissing)) {
  throw new Error(
    'ON_REQUIRE_ENCODER=1 but ffmpeg/ffprobe are not on PATH, so the encoder cross-checks in this file would be ' +
      'skipped. Install ffmpeg, or unset ON_REQUIRE_ENCODER to record this run as not run instead of passed.',
  )
}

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

// The literal the whole T15-C/S2 acceptance is measured against, in
// milliseconds. 100 ms is room for the container's own frame padding, and 17 ms
// per scene is half a video frame at 30 fps: every scene's picture is rounded
// to a whole number of frames, so a scene can be half a frame off on its own
// and the sum can carry that. Nothing else is allowed.
const BASE_TOLERANCE_MS = 100
const HALF_A_FRAME_MS = 17
const toleranceMs = scenes => BASE_TOLERANCE_MS + HALF_A_FRAME_MS * scenes

/** The number of picture frames a real decode actually produced. */
function decodedFrames(file) {
  const result = tool('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file])
  assert.ok(result, 'ffprobe is not installed')
  assert.equal(result.status, 0, `counting decoded frames failed: ${result.stderr}`)
  return Number(result.stdout.replace(/\r/g, '').trim())
}

/**
 * The independent decoder's verdict on a file this process did not write:
 * a picture track and a sound track are present, every frame and every sample
 * decodes, and the length is the narration total within the stated tolerance.
 * Returns what the decoder measured.
 */
function assertDecodable(file, expectedMs, tolerance) {
  const kinds = ffprobe('stream=codec_type', file).replace(/codec_type=/g, '').split('\n').map(line => line.trim()).filter(Boolean)
  assert.ok(kinds.includes('video'), `no picture track: ${kinds}`)
  assert.ok(kinds.includes('audio'), `no sound track: ${kinds}`)
  const decode = tool('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'])
  assert.ok(decode, 'ffmpeg is not installed')
  assert.equal(decode.status, 0, `a real decode failed: ${decode.stderr}`)
  assert.ok(!/does not contain any stream/i.test(`${decode.stdout}${decode.stderr}`), `the decode found nothing to decode: ${decode.stdout}`)
  assert.ok(decodedFrames(file) > 0, 'not one picture frame decoded')
  const measured = Math.round(ffprobeSeconds(file) * 1000)
  assert.ok(
    Math.abs(measured - expectedMs) <= tolerance,
    `the decoder measured ${measured} ms, the narrations total ${expectedMs} ms, tolerance ${tolerance} ms`,
  )
  return measured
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
    // Nothing was encoded, so there is no strategy to report and no scene
    // clip to point at: the storyboard is the whole artifact.
    assert.equal(video.encoder.strategy, null)
    assert.deepEqual(video.encoder.clips, [])
    assert.equal(video.encoder.fallback, null)

    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)
    const files = await readdir(directory)
    assert.ok(!files.includes('final.mp4'), `a video must not exist when the encoder is missing: ${files}`)
    const clips = await readdir(path.join(directory, 'clips')).catch(() => [])
    assert.deepEqual(clips, [], `no scene clip may be written when the encoder is missing: ${clips}`)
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

test('T15-B: a workspace whose record claims a missing film can still be backed up, after the startup repair', { timeout: 60_000 }, async t => {
  // Only reachable in a workspace written before `encode_video` demoted the record
  // before deleting the film. Until it is repaired, `workspace_backup` refuses to
  // export the whole workspace, because the record claims an artifact no file can
  // answer. The evidence here is the record itself plus the export that follows.
  const area = await mkdtemp(path.join(tmpdir(), 'on-video-torn-'))
  const dataDir = path.join(area, 'workspace')
  const render = path.join(dataDir, 'assets', 'videos', randomUUID())
  await mkdir(render, { recursive: true })
  const record = path.join(render, 'encode.json')
  await writeFile(record, JSON.stringify({
    produced: true, reason: null, tool: 'ffmpeg', encoded_at: '2026-01-01T00:00:00Z', clips: [{ position: 1 }],
  }))
  const app = await startCore(dataDir)
  t.after(async () => {
    await app.cleanup()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  })

  const repaired = JSON.parse(await readFile(record, 'utf8'))
  assert.equal(repaired.produced, false, 'the false claim must not survive startup')
  assert.equal(repaired.reason, 'artifact_missing')
  assert.equal(repaired.encoded_at, '2026-01-01T00:00:00Z', 'what the last encode did is kept')
  assert.equal(repaired.clips[0].position, 1, 'the clips are still on disk and are kept')

  // And the workspace can be exported again: `workspace_backup` asks for the film
  // only while the record claims one. The export runs as its own process, the way
  // the desktop runs it.
  await app.cleanup()
  const archive = path.join(area, 'workspace.onworkspace')
  const exported = spawnSync(binary, ['--workspace-backup', dataDir, archive], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
  assert.equal(exported.status, 0, `the export must succeed after the repair: ${exported.stdout}${exported.stderr}`)
  assert.ok((await stat(archive)).size > 0, 'the export must write a real archive')
})

// T15-C/S2: one clip per scene, stitched at the end. The point of the whole
// structure is that a scene nobody touched is not encoded again — not "encoded
// again to the same bytes", but never handed to the encoder at all, which is
// what an unchanged file on disk proves.
test('T15-C/S2: editing one scene leaves the other scene clip byte-for-byte and mtime-for-mtime alone', { skip: encoderSkip, timeout: 180_000 }, async () => {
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

    // 1. The render really is one clip per scene, stitched, not one encode of
    //    the whole timeline.
    assert.equal(video.encoder.state, 'ready')
    assert.equal(video.encoder.strategy, 'per_scene_concat')
    assert.equal(video.encoder.fallback, null)
    assert.equal(video.encoder.clips.length, 2)
    assert.match(video.encoder.clips[0].file, /^scene-1-[0-9a-f]{16}\.mp4$/)
    assert.match(video.encoder.clips[1].file, /^scene-2-[0-9a-f]{16}\.mp4$/)
    assert.notEqual(video.encoder.clips[0].file, video.encoder.clips[1].file)
    for (const clip of video.encoder.clips) {
      assert.equal(clip.present, true)
      assert.equal(clip.reused, false)
      assert.ok(clip.bytes > 0, 'a clip with no bytes is not a clip')
    }

    // 2. The duration the decoder must reproduce, measured by the decoder from
    //    the narration bytes the render kept.
    const narrationMs = Math.round(ffprobeSeconds(path.join(directory, 'narration-1.wav')) * 1000)
      + Math.round(ffprobeSeconds(path.join(directory, 'narration-2.wav')) * 1000)
    assert.equal(narrationMs, 4100)
    assertDecodable(path.join(directory, 'final.mp4'), narrationMs, toleranceMs(2))
    assert.equal(video.encoder.verification.decoder, 'ffprobe')
    assert.ok(Math.abs(video.encoder.verification.duration_ms - narrationMs) <= toleranceMs(2))

    // 3. What scene 1 owns on disk right now.
    const clipPath = path.join(directory, 'clips', video.encoder.clips[0].file)
    const staleClipPath = path.join(directory, 'clips', video.encoder.clips[1].file)
    const clipBefore = await readFile(clipPath)
    const clipMtime = (await stat(clipPath)).mtimeMs
    const segmentBefore = await readFile(path.join(directory, 'scene-1.pkg'))
    const segmentMtime = (await stat(path.join(directory, 'scene-1.pkg'))).mtimeMs
    assert.equal(sha256(clipBefore), video.encoder.clips[0].sha256)
    assert.notEqual(sha256(clipBefore), video.encoder.clips[1].sha256)

    await delay(60)
    const replaced = await request('PATCH', `/api/videos/${video.id}/scenes/2`, {
      narration: '第二场改为强调实验条件。',
      subtitle: '条件改变后需要重测',
      narration_audio: await stageNarration(app.dataDir, wav(49_600)),
    })

    // 4. Scene 2 was re-encoded; scene 1 was reused, not re-encoded.
    assert.equal(replaced.encoder.state, 'ready')
    assert.equal(replaced.encoder.strategy, 'per_scene_concat')
    assert.deepEqual(replaced.encoder.clips.map(clip => [clip.file, clip.reused, clip.present]), [
      [video.encoder.clips[0].file, true, true],
      [replaced.encoder.clips[1].file, false, true],
    ])
    assert.notEqual(replaced.encoder.clips[1].file, video.encoder.clips[1].file)
    assert.equal(replaced.encoder.clips[0].sha256, video.encoder.clips[0].sha256)
    // The clip that no longer describes a scene in this render is gone; a
    // directory of dead clips would grow without bound.
    await assert.rejects(stat(staleClipPath))

    // 5. The claim, checked from outside the core: same bytes, same mtime.
    assert.deepEqual(await readFile(clipPath), clipBefore)
    assert.equal(sha256(await readFile(clipPath)), video.encoder.clips[0].sha256)
    assert.equal((await stat(clipPath)).mtimeMs, clipMtime)
    assert.equal(replaced.encoder.clips[0].mtime_ms, video.encoder.clips[0].mtime_ms)
    // The storyboard segment keeps the property T15-A gave it.
    assert.deepEqual(await readFile(path.join(directory, 'scene-1.pkg')), segmentBefore)
    assert.equal((await stat(path.join(directory, 'scene-1.pkg'))).mtimeMs, segmentMtime)

    // 6. And the stitched file is still a real video, as long as both scenes'
    //    narration, not just as long as it was before.
    const replacedMs = Math.round(ffprobeSeconds(path.join(directory, 'narration-1.wav')) * 1000)
      + Math.round(ffprobeSeconds(path.join(directory, 'narration-2.wav')) * 1000)
    assert.equal(replacedMs, 4800)
    assertDecodable(path.join(directory, 'final.mp4'), replacedMs, toleranceMs(2))
    assert.notEqual(replaced.encoder.video_sha256, video.encoder.video_sha256)
  } finally { await app.cleanup() }
})

test('T15-C/S2: a clip that is not the file its own name claims is rebuilt, never stitched in', { skip: encoderSkip, timeout: 180_000 }, async () => {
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
    const clipPath = path.join(directory, 'clips', video.encoder.clips[0].file)
    const good = await readFile(clipPath)

    // Damage scene 1's clip behind the core's back. Its name still claims the
    // content hash it was written for, so a render that trusted the name would
    // happily stitch rubbish into the final video.
    await delay(60)
    await writeFile(clipPath, Buffer.alloc(64))
    const rebuilt = await request('PATCH', `/api/videos/${video.id}/scenes/2`, {
      narration: '第二场改为强调实验条件。',
      subtitle: '条件改变后需要重测',
      narration_audio: await stageNarration(app.dataDir, wav(49_600)),
    })

    assert.equal(rebuilt.encoder.state, 'ready')
    // If the clip had been trusted on its name, the damaged file would have
    // been stitched, the decoder would have refused the join, and the render
    // would have fallen back to encoding the whole film. That is a safe ending
    // but the wrong one here: nothing about this scene changed.
    assert.equal(rebuilt.encoder.strategy, 'per_scene_concat', 'a clip that cannot be trusted has to be rebuilt, not replaced by a whole-film encode')
    assert.equal(rebuilt.encoder.fallback, null)
    assert.equal(rebuilt.encoder.clips.length, 2)
    assert.equal(rebuilt.encoder.clips[0].file, video.encoder.clips[0].file, 'the inputs did not change, so the name does not change')
    assert.equal(rebuilt.encoder.clips[0].reused, false, 'a clip whose bytes do not match its name must not be reused')
    const repaired = await readFile(clipPath)
    assert.equal(sha256(repaired), rebuilt.encoder.clips[0].sha256)
    assert.equal(repaired.length, good.length)
    assertDecodable(path.join(directory, 'final.mp4'), 1700 + 3100, toleranceMs(2))
  } finally { await app.cleanup() }
})

// This one needs a real encoder but no working probe: it points the core at a
// probe that is not there on purpose, so it can only be skipped for the encoder.
test('T15-C/S2: with no decoder to check the join, the core re-encodes the whole film instead of shipping an unchecked join', { skip: ffmpegMissing ? 'ffmpeg is not on PATH; nothing could be encoded' : false, timeout: 180_000 }, async () => {
  const previous = process.env.ON_FFPROBE
  process.env.ON_FFPROBE = 'definitely-not-a-probe'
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

    // A join nobody can check is not a join worth shipping, so the core takes
    // the path that needs no checking of a join. It says so.
    assert.equal(video.encoder.strategy, 'full_reencode')
    assert.equal(video.encoder.fallback.reason, 'decoder_missing')
    assert.match(video.encoder.fallback.detail, /ON_FFPROBE/)
    assert.deepEqual(video.encoder.clips, [])
    // And it does not claim the result is playable, because nothing verified it.
    assert.equal(video.encoder.decoder_verified, false)
    assert.equal(video.encoder.playable, false)
    assert.equal(video.encoder.state, 'unverified')
    assert.equal(video.encoder.probe, null)

    // The file that path produced is a real video all the same: the decoder in
    // this process is a different one from the one the core could not find.
    assert.ok(!(await readdir(directory)).includes('clips'), 'no clips are written on the whole-film path')
    assertDecodable(path.join(directory, 'final.mp4'), 4100, toleranceMs(2))
  } finally {
    await app.cleanup()
    if (previous === undefined) delete process.env.ON_FFPROBE
    else process.env.ON_FFPROBE = previous
  }
})

test('T15-C/S2: the whole-film fallback is a real video, not just a report of one', { skip: encoderSkip, timeout: 180_000 }, async () => {
  const previous = process.env.ON_VIDEO_STRATEGY
  process.env.ON_VIDEO_STRATEGY = 'full_reencode'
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

    // The escape hatch T15-C asks for: a machine whose clips will not stitch
    // can be told to encode the film in one pass, and the report says that is
    // what happened rather than pretending the join was used.
    assert.equal(video.encoder.strategy, 'full_reencode')
    assert.equal(video.encoder.fallback.reason, 'forced_by_env')
    assert.deepEqual(video.encoder.clips, [])
    assert.equal(video.encoder.state, 'ready')
    assert.equal(video.encoder.decoder_verified, true)
    const narrationMs = Math.round(ffprobeSeconds(path.join(directory, 'narration-1.wav')) * 1000)
      + Math.round(ffprobeSeconds(path.join(directory, 'narration-2.wav')) * 1000)
    assertDecodable(path.join(directory, 'final.mp4'), narrationMs, toleranceMs(2))
  } finally {
    await app.cleanup()
    if (previous === undefined) delete process.env.ON_VIDEO_STRATEGY
    else process.env.ON_VIDEO_STRATEGY = previous
  }
})

// T15-E: the explainer audit. Every scene says which reviewed outline page it
// was written for and what that page's numbers rest on; the finished film is
// checked against the narrations by the decoder that already verified it; and
// a page whose table moved refuses the build until somebody checks it.
test('T15-E: scenes record their reviewed basis and the decoder confirms the duration', { timeout: 60_000 }, async () => {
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

    // The audit points at the reviewed page, its hash, and the numbers and
    // evidence the page itself rests on.
    assert.equal(video.scenes[0].page.review_state, 'ready')
    assert.equal(video.scenes[0].page.id, deck.pages[0].id)
    assert.equal(video.scenes[0].page.content_hash, deck.pages[0].content_hash)
    assert.deepEqual(video.scenes[0].evidence.numbers, [{ label: '数值', value: '42', unit: 'mM', source_cell: '测量!B1' }])
    assert.equal(video.scenes[0].evidence.evidence.length, 1)
    assert.equal(video.scenes[0].evidence.evidence[0].raw, '42 mM')
    assert.equal(video.scenes[0].evidence.evidence[0].coordinate, 'B1')
    assert.deepEqual(video.scenes[1].evidence.numbers, [])

    // "Passes the duration check" is the decoder's own measurement against the
    // measured narrations, and it says who did the measuring.
    assert.equal(video.duration_check.ok, true)
    assert.equal(video.duration_check.checked_by, 'ffprobe')
    assert.equal(video.duration_check.planned_ms, 4100)
    assert.ok(Math.abs(video.duration_check.decoded_ms - 4100) <= video.duration_check.tolerance_ms, JSON.stringify(video.duration_check))
    assert.equal(video.encoder.playable, true)

    // The served film is the verified one, byte for byte, and it really decodes.
    const media = await request('GET', `/api/videos/${video.id}/media`)
    assert.equal(media.sha256, video.encoder.video_sha256)
    const bytes = Buffer.from(media.video_base64, 'base64')
    assert.equal(sha256(bytes), video.encoder.video_sha256)
    assert.equal(bytes.subarray(4, 8).toString('ascii'), 'ftyp')
    const served = path.join(app.dataDir, 'served-video.mp4')
    await writeFile(served, bytes)
    try { assertDecodable(served, 4100, video.duration_check.tolerance_ms) } finally { await rm(served, { force: true }) }

    // The subtitle file carries the same measured timecodes as the timeline.
    const subtitles = await request('GET', `/api/videos/${video.id}/subtitles`)
    assert.equal(sha256(Buffer.from(subtitles.vtt)), subtitles.sha256)
    assert.deepEqual(vttCues(subtitles.vtt).map(cue => [cue.start, cue.end, cue.text]), [
      [0, 1700, '浓度 42 mM'],
      [1700, 4100, '备注页不随单位改变'],
    ])
    assert.equal(subtitles.srt, '1\n00:00:00,000 --> 00:00:01,700\n浓度 42 mM\n\n2\n00:00:01,700 --> 00:00:04,100\n备注页不随单位改变\n\n')
  } finally { await app.cleanup() }
})

test('T15-E: a page whose numbers moved blocks the build until it is checked', { timeout: 60_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    const lines = async () => [
      { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM', narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
      { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变', narration_audio: await stageNarration(app.dataDir, wav(38_400)) },
    ]
    const first = await request('POST', `/api/slides/${deck.id}/video`, { scenes: await lines() })
    assert.equal(first.duration_check.ok, true)

    // The table moves behind the app's back; re-reading the deck flags the page.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try { db.prepare("UPDATE source_cells SET raw_value='99 mM' WHERE source_id=(SELECT source_id FROM slide_decks WHERE id=?) AND coordinate='B1'").run(deck.id) } finally { db.close() }
    const flagged = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(flagged.pages[0].review_state, 'needs_review')

    // Neither a fresh build nor a single-scene rebuild may pretend the page is
    // still current.
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: await lines() }), /第 1 页/)
    await assert.rejects(request('PATCH', `/api/videos/${first.id}/scenes/1`, { narration: '第一场改写。', subtitle: '浓度 42 mM' }), /第 1 页/)

    // Only an explicit rewrite clears it; the rebuild then records the new basis.
    const adopted = await request('PATCH', `/api/slides/${deck.id}/pages/${flagged.pages[0].id}`, { adopt_source_value: true })
    assert.equal(adopted.pages[0].review_state, 'ready')
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: await lines() }), /旁白|字幕/)
    const rebuilt = await request('PATCH', `/api/videos/${first.id}/scenes/1`, { narration: '第一场说明浓度是 99。', subtitle: '浓度 99 mM' })
    assert.equal(rebuilt.scenes[0].page.content_hash, adopted.pages[0].content_hash)
    assert.deepEqual(rebuilt.scenes[0].evidence.numbers, [{ label: '数值', value: '99', unit: 'mM', source_cell: '测量!B1' }])
  } finally { await app.cleanup() }
})

// R2-T19. Speaking a narration is a paid external call, so nothing may reach
// the provider before the render's own inputs are known to be buildable, and a
// build that fails or is overtaken by an edit must leave no staged file behind.
test('R2-T19: the speech provider is not called before the deck is checked, and a failed build leaves no staged file', { timeout: 120_000 }, async () => {
  let duringSpeech = null
  let failOnAttempt = null
  let attempts = 0
  const provider = await mockProvider({
    reply: () => '## 结论\n\n浓度是 42 mM。[1]\n',
    speechAudio: async () => {
      attempts += 1
      if (failOnAttempt === attempts) throw new Error('fixture speech failed')
      if (duringSpeech) {
        const action = duringSpeech
        duringSpeech = null
        await action()
      }
      return wav(16_000)
    },
  })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', { name: 'speech-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'speech-fixture', is_default: true })
    const speechAttempts = () => provider.calls.filter(call => call.path.endsWith('/audio/speech')).length
    const staging = path.join(app.dataDir, 'assets', 'videos', 'narration-staging')
    const staged = () => readdir(staging).catch(() => [])
    const lines = [
      { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM' },
      { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变' },
    ]

    // A deck that does not exist costs nothing.
    await assert.rejects(request('POST', `/api/slides/${randomUUID()}/video`, { scenes: lines, speak: true }), /幻灯片/)
    assert.equal(speechAttempts(), 0, 'a missing deck must not reach the speech provider')

    const deck = await reviewedDeck(request, app.dataDir)

    // A request that does not cover the deck costs nothing.
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: [lines[0]], speak: true }), /每一页/)
    assert.equal(speechAttempts(), 0, 'a scene-count mismatch must not reach the speech provider')

    // A page waiting for a source re-check costs nothing.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try { db.prepare("UPDATE source_cells SET raw_value='99 mM' WHERE source_id=(SELECT source_id FROM slide_decks WHERE id=?) AND coordinate='B1'").run(deck.id) } finally { db.close() }
    const flagged = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(flagged.pages[0].review_state, 'needs_review')
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: lines, speak: true }), /第 1 页/)
    assert.equal(speechAttempts(), 0, 'an unreviewed page must not reach the speech provider')

    // A line the core would refuse costs nothing.
    const adopted = await request('PATCH', `/api/slides/${deck.id}/pages/${flagged.pages[0].id}`, { adopt_source_value: true })
    assert.equal(adopted.pages[0].review_state, 'ready')
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: lines, speak: true }), /旁白|字幕/)
    assert.equal(speechAttempts(), 0, 'a stale measurement must be caught before speech')
    lines[0] = { narration: '第一场说明浓度是 99。', subtitle: '浓度 99 mM' }
    await assert.rejects(
      request('POST', `/api/slides/${deck.id}/video`, { scenes: [lines[0], { narration: '第二场。', subtitle: '带 --> 的非法字幕' }], speak: true }),
      /时间码|字幕/,
    )
    assert.equal(speechAttempts(), 0, 'an invalid line must not reach the speech provider')

    // The second utterance fails: the first staged file must not survive it.
    const beforeFailure = new Set(await staged())
    failOnAttempt = attempts + 2
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: lines, speak: true }))
    assert.equal(speechAttempts(), 2, 'both utterances were attempted')
    const failedLeftover = (await staged()).filter(key => !beforeFailure.has(key))
    assert.deepEqual(failedLeftover, [], 'a failed build must not leave its staged narration behind')

    // A page that moves while the provider is speaking refuses the publish and
    // cleans the staging; the render that already exists keeps its bytes.
    const existing = await request('POST', `/api/slides/${deck.id}/video`, {
      scenes: [
        { ...lines[0], narration_audio: await stageNarration(app.dataDir, wav(27_200)) },
        { ...lines[1], narration_audio: await stageNarration(app.dataDir, wav(38_400)) },
      ],
    })
    const page = (await request('GET', `/api/slides/${deck.id}`)).pages[1]
    const beforeOvertaken = new Set(await staged())
    duringSpeech = () => request('PATCH', `/api/slides/${deck.id}/pages/${page.id}`, { title: 'DURING_SPEECH_EDIT' })
    await assert.rejects(request('POST', `/api/slides/${deck.id}/video`, { scenes: lines, speak: true }), /变化/)
    const overtakenLeftover = (await staged()).filter(key => !beforeOvertaken.has(key))
    assert.deepEqual(overtakenLeftover, [], 'a build overtaken by an edit must clean its staged narration')
    assert.equal((await request('GET', `/api/videos/${existing.id}`)).final_sha256, existing.final_sha256, 'the render that already existed must keep its bytes')
  } finally {
    await app.cleanup()
    await provider.close()
  }
})

// R2-T20. A single-scene rebuild must keep the scene's stable page identity:
// the rebuilt scene's own input and audit come from the same page snapshot,
// the other scenes keep their clip, audio and audit, and a scene whose page is
// gone is refused instead of being rebound to whatever page took its position.
test('R2-T20: a rebuilt scene keeps its stable page identity and the audit of the same generation', { timeout: 60_000 }, async () => {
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
    const first = await request('GET', `/api/videos/${video.id}`)
    const pageA = first.scenes[0].page
    const pageB = first.scenes[1].page
    const sceneB = { sha: first.scenes[1].segment_sha256, built_at: first.scenes[1].built_at }

    // 42 -> 99: adopt the current value, then rebuild only scene 1.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try { db.prepare("UPDATE source_cells SET raw_value='99 mM' WHERE source_id=? AND coordinate='B1'").run(deck.source_id) } finally { db.close() }
    const flagged = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(flagged.pages[0].review_state, 'needs_review')
    await request('PATCH', `/api/slides/${deck.id}/pages/${flagged.pages[0].id}`, { adopt_source_value: true })
    const adopted = await request('GET', `/api/slides/${deck.id}`)
    const newHash = adopted.pages[0].content_hash
    assert.notEqual(newHash, pageA.content_hash)

    const url = `/api/videos/${video.id}/scenes/1`
    await assert.rejects(request('PATCH', url, { narration: first.scenes[0].narration, subtitle: first.scenes[0].subtitle }), /旁白|字幕/)
    await assert.rejects(request('PATCH', url, { narration: '浓度 42 mM', subtitle: '浓度 99 mM' }), /旁白/)
    await assert.rejects(request('PATCH', url, { narration: '浓度 99 mM', subtitle: '浓度 42 mM' }), /字幕/)
    const historical = await request('GET', `/api/videos/${video.id}`)
    assert.equal(historical.scenes[0].source_state, 'changed')
    assert.equal(historical.scenes[0].content_review, 'needs_review')
    assert.equal(historical.scenes[0].page.content_hash, pageA.content_hash)
    assert.equal(historical.final_sha256, first.final_sha256)
    const rebuilt = await request('PATCH', url, { narration: '浓度 99 mM', subtitle: '浓度 99 mM' })
    assert.equal(rebuilt.scenes[0].audio_state, 'absent')
    assert.equal(rebuilt.scenes[0].source_state, 'current')
    assert.notEqual(rebuilt.scenes[0].revision_id, first.scenes[0].revision_id)
    assert.equal(rebuilt.scenes[1].revision_id, first.scenes[1].revision_id)
    // The rebuilt scene's input and audit are one generation: the page it was
    // rebuilt from, with that page's current hash and numbers.
    assert.equal(rebuilt.scenes[0].page.id, pageA.id)
    assert.equal(rebuilt.scenes[0].page.content_hash, newHash)
    assert.match(rebuilt.scenes[0].slide_text, /99/)
    assert.doesNotMatch(rebuilt.scenes[0].slide_text, /42/)
    assert.match(JSON.stringify(rebuilt.scenes[0].evidence), /99/)
    // B keeps its clip, its audio and its audit byte for byte.
    assert.equal(rebuilt.scenes[1].segment_sha256, sceneB.sha)
    assert.equal(rebuilt.scenes[1].built_at, sceneB.built_at)
    assert.deepEqual(rebuilt.scenes[1].page, pageB)
    assert.equal(rebuilt.scenes[1].rebuilt, false)

    // Deleting A shifts B forward. Rebuilding scene 1 (A) must not silently
    // become B: its identity is gone, so the request conflicts.
    await request('DELETE', `/api/slides/${deck.id}/pages/${pageA.id}`)
    const conflict = await request('PATCH', `/api/videos/${video.id}/scenes/1`, { narration: first.scenes[0].narration, subtitle: first.scenes[0].subtitle }).catch(error => error)
    assert.equal(conflict.status, 409, JSON.stringify(conflict))
    assert.match(conflict.message, /页|重新生成/)
    // The old render and its old audit survive the refused rebuild.
    const still = await request('GET', `/api/videos/${video.id}`)
    assert.equal(still.final_sha256, rebuilt.final_sha256)
    assert.equal(still.scenes[0].page.id, pageA.id)
    assert.equal(still.scenes[0].page.content_hash, newHash)
    assert.equal(still.scenes[1].segment_sha256, sceneB.sha)
    // B can still be rebuilt through its own identity although it sits first now.
    const bRebuilt = await request('PATCH', `/api/videos/${video.id}/scenes/2`, { narration: first.scenes[1].narration, subtitle: first.scenes[1].subtitle })
    assert.equal(bRebuilt.scenes[1].page.id, pageB.id)
    assert.equal(bRebuilt.scenes[1].slide_text, rebuilt.scenes[1].slide_text)
  } finally { await app.cleanup() }
})
