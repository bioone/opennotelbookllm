import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'
import { lines, localVoiceProvider, microphoneHz, question, toneWav } from './podcast-voice-fixture.mjs'

const require = createRequire(import.meta.url)
const bookName = '语音播客验收'
const episodeTitle = '两处标牌'
const area = await mkdtemp(path.join(tmpdir(), 'on-podcast-voice-ui-'))
const dataDir = path.join(area, 'workspace')
const microphoneFile = path.join(area, 'fake-microphone.wav')
const provider = await localVoiceProvider()
let app

async function launch() {
  const args = [
    '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + microphoneFile,
    path.join(root, 'tests/electron-harness.cjs'),
  ]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const switches = await app.evaluate(({ app }) => ({
    fakeDevice: app.commandLine.hasSwitch('use-fake-device-for-media-stream'),
    file: app.commandLine.getSwitchValue('use-file-for-fake-audio-capture'),
    bypass: app.commandLine.hasSwitch('use-fake-ui-for-media-stream'),
  }))
  // Refuse to even press the record button if the synthetic capture switches
  // did not arrive exactly as supplied. Keep the production permission gate.
  assert.deepEqual(switches, { fakeDevice: true, file: microphoneFile, bypass: false })
  const page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('button', { name: '播客提纲', exact: true }).click()
  return page
}

try {
  await writeFile(microphoneFile, toneWav(48000, 6000, microphoneHz))
  const seed = await startCore(dataDir)
  let book
  const chunkIds = []
  try {
    const request = seed.core.request.bind(seed.core)
    book = await request('POST', '/api/notebooks', { name: bookName })
    await request('POST', '/api/providers', {
      name: '本机语音测试', kind: 'openai', base_url: provider.url, chat_model: 'podcast-fixture', is_default: true,
    })
    for (const [index, line] of lines.entries()) {
      const source = await request('POST', '/api/sources', { notebook_id: book.id,
        title: '地标来源' + (index + 1), content: '观测簿原文。' + line.quote, kind: 'text' })
      const stored = await request('GET', '/api/sources/' + source.id)
      const chunk = stored.chunks.find(item => item.content.includes(line.quote))
      assert.ok(chunk)
      chunkIds.push(chunk.id)
    }
  } finally { await seed.cleanup() }

  let page = await launch()
  const studio = () => page.getByRole('dialog', { name: '播客提纲' })
  const button = name => studio().getByRole('button', { name, exact: true })
  const program = () => studio().locator('audio[aria-label="播客原节目"]')
  const host = () => studio().locator('audio[aria-label="主持人语音回答"]')
  const read = route => page.evaluate(url => window.notebook.request('GET', url), route)
  const episodes = '/api/notebooks/' + book.id + '/podcasts'
  await studio().getByLabel('节目标题').fill(episodeTitle)
  await studio().getByLabel('节目简报').fill('请依次核对以下观测。' + lines.map(line => line.quote).join(''))
  // T17: the scope is explicit; this scenario cites the two seeded sources.
  await studio().getByRole('radio', { name: '仅所选资料' }).check()
  for (const index of [1, 2]) await studio().getByRole('checkbox', { name: '地标来源' + index }).check()
  await button('生成提纲').click()
  await button('合成并播放').click()
  await button('确认台词并合成').click()
  await button('播放').waitFor()
  if (!await program().isVisible()) await button('播放').click()
  await page.waitForFunction(() => document.querySelector('audio[aria-label="播客原节目"]')?.duration > 0)
  assert.ok(Math.abs(await program().evaluate(audio => audio.duration) - 15) < 0.05)
  const [episode] = await read(episodes)
  const base = episodes + '/' + episode.id + '/playback'
  assert.deepEqual(episode.lines.map(line => line.evidence_id), chunkIds)
  assert.equal((await read(base)).duration_ms, 15000)
  assert.deepEqual(provider.speech.map(entry => entry.text), lines.map(line => line.text))

  async function watchProgram() {
    await program().evaluate(audio => {
      window.__podcastStarts = []
      audio.addEventListener('play', () => window.__podcastStarts.push(audio.currentTime))
    })
  }
  await watchProgram()
  async function recordAt(seconds) {
    // This uses the actual media timeline, as when seeking with the native
    // player's scrubber. Let it visibly advance before pressing interrupt.
    await program().evaluate(async (audio, position) => {
      audio.currentTime = position
      await audio.play()
    }, seconds)
    await page.waitForFunction(start => {
      const audio = document.querySelector('audio[aria-label="播客原节目"]')
      return audio && !audio.paused && audio.currentTime >= start + 0.06
    }, seconds)
    await button('语音插问').click()
    const recording = studio().getByText('正在录音…', { exact: true })
    const failure = studio().getByRole('region', { name: '播客播放器' }).getByRole('alert')
    await recording.or(failure).first().waitFor()
    assert.ok(await recording.isVisible(), (await failure.allInnerTexts()).join('\n'))
    const point = await program().evaluate(audio => ({ paused: audio.paused, ms: Math.round(audio.currentTime * 1000) }))
    assert.ok(point.paused)
    const checkpoint = await read(base)
    assert.equal(checkpoint.status, 'paused')
    assert.ok(Math.abs(checkpoint.position_ms - point.ms) <= 60, JSON.stringify({ checkpoint, point }))
    assert.ok(checkpoint.timeline_id)
    const starts = await page.evaluate(() => window.__podcastStarts.length)
    // A recording needs wall-clock samples. The endpoint separately measures
    // the exact frequency in the received PCM; elapsed time alone never passes.
    await delay(700)
    await button('结束录音并提问').click()
    return { ms: checkpoint.position_ms, starts, timeline: checkpoint.timeline_id, segments: checkpoint.segments }
  }
  async function inspectAnswer(expectedIndex, point) {
    // Check the actual pause timestamp against the stored timeline before
    // attributing any failure to the response or rendering.
    const segment = point.segments.find(item => item.start_ms <= point.ms && point.ms < item.end_ms)
    const index = segment?.position
    const trace = { pause_ms: point.ms, timeline_id: point.timeline, segment, expectedIndex }
    console.log('Podcast checkpoint', JSON.stringify(trace))
    assert.equal(index, expectedIndex, 'the test must pause inside its intended line: ' + JSON.stringify(trace))
    const section = studio().getByRole('region', { name: '语音插问回答' })
    await section.getByText(question, { exact: true }).waitFor()
    const call = provider.hosts.at(-1)
    assert.equal(call?.evidence_excerpt, lines[index].quote, JSON.stringify({ ...trace, host: call }))
    await section.getByText(lines[index].quote, { exact: true }).waitFor()
    await section.getByText(chunkIds[index], { exact: true }).waitFor()
    await section.getByRole('heading', { name: (index === 0 ? '主持人' : '研究员') + '的语音回答' }).waitFor()
    await section.getByText(new RegExp('第 ' + (index + 1) + ' 条台词')).waitFor()
    const position = await page.waitForFunction(() => {
      const audio = document.querySelector('audio[aria-label="主持人语音回答"]')
      if (audio && !audio.paused && audio.currentTime > 0.10) return { time: audio.currentTime, duration: audio.duration }
    })
    const measured = await position.jsonValue()
    assert.ok(measured.duration >= 2 && measured.time < measured.duration)
    const main = await program().evaluate(audio => ({ paused: audio.paused, ms: Math.round(audio.currentTime * 1000) }))
    assert.ok(main.paused)
    assert.ok(Math.abs(main.ms - point.ms) <= 60)
    const answerSpeech = provider.speech.at(-1)
    assert.equal(answerSpeech.text, call.answer)
    assert.equal(answerSpeech.voice, provider.speech[index].voice, 'use the speaker from the audible line')
    assert.equal(provider.errors.length, 0, provider.errors.join('\n'))
  }
  async function resumed(point) {
    await page.waitForFunction(n => window.__podcastStarts.length > n, point.starts)
    const startMs = await page.evaluate(() => Math.round(window.__podcastStarts.at(-1) * 1000))
    assert.ok(Math.abs(startMs - point.ms) <= 130, `expected resume at ${point.ms}, audio.play fired at ${startMs}`)
    await page.waitForFunction(ms => {
      const audio = document.querySelector('audio[aria-label="播客原节目"]')
      return audio && !audio.paused && audio.currentTime * 1000 >= ms + 70
    }, point.ms)
    assert.equal((await read(base)).status, 'playing')
  }

  // 3.1 s is deep inside the six-second first line. The old hardcoded
  // two-second attribution would already have switched to the other speaker.
  const first = await recordAt(3.1)
  await inspectAnswer(0, first)
  await resumed(first)

  const second = await recordAt(8.2)
  await inspectAnswer(1, second)
  assert.ok(await host().evaluate(audio => audio.currentTime < audio.duration - 0.4))
  await button('从原位置继续').click()
  await resumed(second)
  assert.ok(await host().evaluateAll(players => players.every(audio => audio.paused || audio.ended)))

  provider.rejectTranscription()
  const failed = await recordAt(10.35)
  await studio().getByRole('alert').filter({ hasText: /503|transcription unavailable/ }).first().waitFor()
  assert.equal(provider.stt.length, 3)
  assert.equal(provider.hosts.length, 2)
  const durable = await read(base)
  assert.equal(durable.status, 'paused')
  assert.equal(durable.position_ms, failed.ms)

  await app.close()
  app = undefined
  page = await launch()
  await button('播放').click()
  await button('从原位置继续').waitFor()
  await page.waitForFunction(ms => {
    const audio = document.querySelector('audio[aria-label="播客原节目"]')
    return audio?.readyState >= 1 && audio.paused && Math.abs(audio.currentTime * 1000 - ms) < 70
  }, failed.ms)
  await watchProgram()
  await button('从原位置继续').click()
  await resumed({ ...failed, starts: 0 })
  assert.deepEqual(provider.errors, [])
  assert.equal(provider.speech.length, 4, 'restart never regenerates a program or reply')
  console.log(`PASS synthetic microphone reached STT as 16 kHz PCM (${provider.stt.map(s => s.samples).join('/')} samples); audible host replies cited the two measured lines; natural end, early return and restart after failed STT restored ${first.ms}/${second.ms}/${failed.ms} ms`)
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts())
  if (provider.errors.length) console.error(provider.errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
