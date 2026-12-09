import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createRecognizer } from '../apps/desktop/electron/ocr.mjs'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'
import { editedCaption, editedNarration, localShortVideoProvider, movieTitle, originalText, scenes } from './short-video-fixture.mjs'

const require = createRequire(import.meta.url)
const bookName = '雨量记录短片验收'
const expectedDuration = scenes.reduce((sum, scene) => sum + scene.seconds, 0)
const filename = 'approved-short.mp4'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function run(tool, args) {
  const child = spawnSync(tool, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, windowsHide: true })
  assert.equal(child.status, 0, child.error?.message ?? child.stderr?.toString('utf8'))
  return child.stdout
}
function ffmpeg(file, seconds, args) {
  return run('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-ss', String(seconds), '-i', file, ...args])
}

async function inspectDownload(file) {
  const info = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]))
  const picture = info.streams.find(stream => stream.codec_type === 'video')
  const sound = info.streams.find(stream => stream.codec_type === 'audio')
  assert.ok(picture && picture.height > picture.width && picture.width >= 360, 'the MP4 must have a real portrait picture')
  assert.ok(sound && Number(sound.sample_rate) >= 16000)
  assert.equal(info.streams.find(stream => stream.codec_type === 'subtitle')?.codec_name, 'mov_text')
  const duration = Number(info.format.duration)
  assert.ok(duration >= 45 && duration <= 75 && Math.abs(duration - expectedDuration) < 0.4, 'unexpected duration ' + duration)
  const captions = ffmpeg(file, 0, ['-map', '0:s:0', '-f', 'webvtt', 'pipe:1']).toString('utf8')
  const cueBlocks = captions.trim().split(/\r?\n\s*\r?\n/).filter(block => block.includes('-->'))
  assert.equal(cueBlocks.length, 2, captions)
  assert.equal(cueBlocks[0].split(/\r?\n/).at(-1), editedCaption, captions)
  assert.equal(cueBlocks[1].split(/\r?\n/).at(-1), scenes[1].subtitle, captions)
  function timecode(stamp) { return stamp.trim().split(':').reduce((seconds, part) => 60 * seconds + Number(part), 0) }
  const bounds = cueBlocks.map(block => block.split(/\r?\n/).find(line => line.includes('-->')).split('-->').map(timecode))
  const expectedBounds = [[0, scenes[0].seconds], [scenes[0].seconds, expectedDuration]]
  for (const [i, pair] of bounds.entries()) for (const [j, value] of pair.entries()) {
    assert.ok(Math.abs(value - expectedBounds[i][j]) < 0.35, captions)
  }

  const recognizer = createRecognizer()
  const ocr = []
  try {
    for (const [index, scene] of scenes.entries()) {
      const at = index === 0 ? 2 : scenes[0].seconds + 2
      // Read the fact card separately from the captions. An embedded caption
      // track alone cannot prove the actual rendered picture shows the data.
      const frame = ffmpeg(file, at, ['-map', '0:v:0', '-frames:v', '1', '-vf',
        'crop=iw:ih*0.44:0:ih*0.24,scale=1080:-2', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'])
      const text = await recognizer.text(frame)
      const compact = value => value.toUpperCase().replace(/[^A-Z0-9]/g, '')
      const normalized = compact(text)
      const [place, amount] = index === 0 ? ['VALLEY', '42MM'] : ['RIDGE', '17MM']
      assert.ok([place, amount, compact(scene.source)].every(label => normalized.includes(label)),
        `fact card ${index + 1} must show its place, measurement, unit and source: ${JSON.stringify(text)}`)
      ocr.push(text.replace(/\s+/g, ' ').trim())
      const subtitleFrame = ffmpeg(file, at, ['-map', '0:v:0', '-frames:v', '1', '-vf',
        'crop=iw:ih*0.18:0:ih*0.75,scale=1080:-2', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'])
      const subtitleText = await recognizer.text(subtitleFrame)
      const expectedCaption = index === 0 ? editedCaption : scene.subtitle
      assert.ok(compact(subtitleText).includes(compact(expectedCaption)),
        `burned-in subtitle ${index + 1} OCR: ${JSON.stringify(subtitleText)}`)

      // Decode a short interval from each actual audio stream and match it to
      // the tone the local TTS returned for that specific approved sentence.
      const pcm = ffmpeg(file, at, ['-t', '0.2', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'])
      const n = pcm.length / 2
      assert.ok(n >= 2400)
      let energy = 0, real = 0, imag = 0
      for (let i = 0; i < n; i++) {
        const sample = pcm.readInt16LE(i * 2), angle = 2 * Math.PI * scene.hz * i / 16000
        energy += sample * sample
        real += sample * Math.cos(angle); imag += sample * Math.sin(angle)
      }
      assert.ok(energy / n > 100 ** 2 && 2 * (real * real + imag * imag) > 0.35 * energy * n,
        `scene ${index + 1} did not contain the approved narration's ${scene.hz} Hz signal`)
    }
  } finally { await recognizer.close() }
  return { width: picture.width, height: picture.height, duration, ocr }
}

async function launch(dataDir) {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  return electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
}

run('ffmpeg', ['-version'])
run('ffprobe', ['-version'])
const area = await mkdtemp(path.join(tmpdir(), 'on-short-video-ui-'))
const dataDir = path.join(area, 'workspace')
const provider = await localShortVideoProvider()
let app
try {
  const seed = await startCore(dataDir)
  let providerId
  try {
    const request = seed.core.request.bind(seed.core)
    const book = await request('POST', '/api/notebooks', { name: bookName })
    providerId = (await request('POST', '/api/providers', { name: '本机分镜和配音', kind: 'openai',
      base_url: provider.url, chat_model: 'short-video-fixture', is_default: true })).id
    for (const [index, scene] of scenes.entries()) {
      await request('POST', '/api/sources', { notebook_id: book.id, title: scene.source, kind: 'text', content: originalText(scene, index) })
    }
  } finally { await seed.cleanup() }
  app = await launch(dataDir)
  let page
  async function openBook() {
    page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    await page.waitForURL('notebook://app/index.html')
    await page.getByTitle(bookName, { exact: true }).click()
  }
  await openBook()
  const dialog = () => page.getByRole('dialog', { name: '短视频', exact: true })
  const studio = () => page.getByRole('region', { name: '工作室' })
  const button = (where, name) => where.getByRole('button', { name, exact: true })
  const sceneBox = num => dialog().getByRole('region', { name: '分镜 ' + num, exact: true })
  const video = () => dialog().locator('video[aria-label="短视频预览"]')
  await button(studio(), '新建短视频').click()
  await dialog().getByLabel('短视频标题').fill(movieTitle)
  await dialog().getByLabel('创作要求').fill('比较两处降雨记录，逐场标出雨量和单位。')
  await dialog().getByLabel('分镜数量').fill('2')
  await dialog().getByRole('combobox', { name: '画幅' }).selectOption('portrait')
  await dialog().getByRole('combobox', { name: '分镜模型' }).selectOption(providerId)
  for (const scene of scenes) await dialog().getByRole('checkbox', { name: scene.source, exact: true }).check()
  await button(dialog(), '生成分镜').click()
  for (const [index, scene] of scenes.entries()) {
    const box = sceneBox(index + 1)
    await box.getByText(scene.fact, { exact: true }).first().waitFor()
    assert.equal(await box.getByLabel('第 ' + (index + 1) + ' 场字幕').inputValue(), scene.subtitle)
    await box.getByRole('button', { name: new RegExp('核对引用 .*' + scene.source + '$') }).click()
    const snapshot = dialog().getByRole('region', { name: '分镜引用快照' })
    await snapshot.getByText(scene.fact, { exact: true }).waitFor()
    await button(snapshot, '打开当前原文').click()
    const reader = page.getByRole('dialog', { name: scene.source, exact: true })
    await reader.locator('.reader-chunk.highlighted').getByText(originalText(scene, index), { exact: true }).waitFor()
    await button(reader, '返回短视频').click()
  }
  await sceneBox(1).getByLabel('第 1 场旁白').fill(editedNarration)
  await sceneBox(1).getByLabel('第 1 场字幕').fill(editedCaption)
  await button(dialog(), '保存分镜').click()
  await button(dialog(), '渲染短视频').click()
  const renderError = dialog().getByRole('alert')
  await video().or(renderError).first().waitFor({ timeout: 240_000 })
  assert.ok(await video().isVisible(), (await renderError.allInnerTexts()).join('\n'))
  await page.waitForFunction(() => {
    const el = document.querySelector('video[aria-label="短视频预览"]')
    return el && el.readyState >= 1 && el.videoWidth > 0 && el.duration > 0
  }, undefined, { timeout: 30_000 })
  await video().evaluate(async element => { element.currentTime = 1; await element.play() })
  await page.waitForFunction(() => {
    const el = document.querySelector('video[aria-label="短视频预览"]')
    return el && !el.paused && el.currentTime >= 1.18 && el.getVideoPlaybackQuality().totalVideoFrames > 1
  })
  await video().evaluate(element => element.pause())
  const file = path.join(area, filename)
  const downloaded = await readElectronDownload(app, button(dialog(), '下载 MP4'), file)
  assert.match(downloaded.name, /\.mp4$/i)
  const verified = await inspectDownload(file)
  assert.deepEqual(provider.spoken, [editedNarration, scenes[1].narration])
  assert.equal(provider.scripts.length, 1)

  await app.close()
  app = undefined
  app = await launch(dataDir)
  await openBook()
  await button(studio(), '打开短视频 ' + movieTitle).click()
  assert.equal(await sceneBox(1).getByLabel('第 1 场字幕').inputValue(), editedCaption)
  assert.equal(await sceneBox(1).getByLabel('第 1 场旁白').inputValue(), editedNarration)
  const secondDownload = await readElectronDownload(app, button(dialog(), '下载 MP4'), path.join(area, 'reopened.mp4'))
  assert.equal(hash(secondDownload.bytes), hash(downloaded.bytes))
  assert.equal(provider.spoken.length, 2)
  assert.equal(provider.scripts.length, 1)
  assert.deepEqual(provider.errors, [])
  console.log(`PASS sourced storyboard, edited narration/captions, real Electron playback and unchanged download after restart; FFprobe ${verified.width}x${verified.height} ${verified.duration}s, timed mov_text, two audible narration signals; decoded fact cards: ${verified.ocr.join(' / ')}`)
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
