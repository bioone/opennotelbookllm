import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createRecognizer } from '../apps/desktop/electron/ocr.mjs'
import { binary, electronEnv, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'
import { cinematicProvider, filmTitle, movingFixtures, runTool, scenes, sourceText, testKey } from './cinematic-fixture.mjs'

const require = createRequire(import.meta.url)
const bookName = '步道镜头验收'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const area = await mkdtemp(path.join(tmpdir(), 'on-cinematic-ui-'))
const dataDir = path.join(area, 'workspace')
let app, provider

function verifyFilm(file) {
  const probe = JSON.parse(runTool('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]))
  const picture = probe.streams.find(s => s.codec_type === 'video')
  const audio = probe.streams.find(s => s.codec_type === 'audio')
  assert.ok(picture && picture.width > picture.height && picture.height >= 360)
  assert.ok(audio && Number(audio.sample_rate) >= 16000)
  assert.equal(probe.streams.find(s => s.codec_type === 'subtitle')?.codec_name, 'mov_text')
  const duration = scenes.reduce((sum, scene) => sum + scene.seconds, 0)
  assert.ok(Math.abs(Number(probe.format.duration) - duration) < 0.35)
  const decode = (at, args) => runTool('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-ss', String(at), '-i', file, ...args])
  const vtt = decode(0, ['-map', '0:s:0', '-f', 'webvtt', 'pipe:1']).toString('utf8')
  const cues = vtt.trim().split(/\r?\n\s*\r?\n/).filter(block => block.includes('-->'))
  assert.deepEqual(cues.map(block => block.split(/\r?\n/).at(-1)), scenes.map(scene => scene.subtitle))
  const interval = cue => cue.split(/\r?\n/).find(line => line.includes('-->')).split('-->')
    .map(time => time.trim().split(':').reduce((acc, part) => acc * 60 + Number(part), 0))
  let start = 0
  for (const [i, scene] of scenes.entries()) {
    const [cut, end] = interval(cues[i])
    assert.ok(Math.abs(cut - start) < 0.25 && Math.abs(end - start - scene.seconds) < 0.25, cues[i])
    // Sample only the movie window, excluding subtitles, headings and scene
    // transitions. Verify the approval selected the red retake and blue import.
    const frame = at => decode(at, ['-frames:v', '1', '-map', '0:v:0', '-vf',
      'crop=iw*0.74:ih*0.45:iw*0.13:ih*0.16,scale=64:36:flags=area,format=rgb24', '-f', 'rawvideo', 'pipe:1'])
    const a = frame(start + 1), b = frame(start + 2.25)
    assert.equal(a.length, 64 * 36 * 3); assert.equal(b.length, a.length)
    let variation = 0, tint = 0
    for (let j = 0; j < a.length; j++) variation += Math.abs(a[j] - b[j])
    for (let j = 0; j < a.length; j += 3) tint += a[j] - a[j + 2]
    assert.ok(variation / a.length > 1.2, 'static picture in scene ' + (i + 1))
    const redMinusBlue = tint / (a.length / 3)
    assert.ok(i === 0 ? redMinusBlue > 35 : redMinusBlue < -35, 'wrong footage in scene ' + (i + 1))
    const pcm = decode(start + 1, ['-t', '0.2', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'])
    const n = pcm.length / 2
    assert.ok(n >= 2400)
    let energy = 0, re = 0, im = 0
    for (let j = 0; j < n; j++) {
      const value = pcm.readInt16LE(2 * j), angle = 2 * Math.PI * scene.hz * j / 16000
      energy += value * value; re += value * Math.cos(angle); im += value * Math.sin(angle)
    }
    assert.ok(energy / n > 100 ** 2 && 2 * (re * re + im * im) > 0.35 * energy * n,
      'the film must contain this scene’s approved narration, not the 120 Hz source audio')
    start = end
  }
  return { width: picture.width, height: picture.height, duration: Number(probe.format.duration) }
}

async function readCredits(file) {
  const reader = createRecognizer()
  const credits = []
  try {
    let start = 0
    for (const scene of scenes) {
      const frame = runTool('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-ss', String(start + 1),
        '-i', file, '-map', '0:v:0', '-frames:v', '1', '-vf',
        'crop=iw*0.92:ih*0.13:iw*0.04:ih*0.78,scale=2000:-2', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'])
      const text = await reader.text(frame)
      const compact = value => value.toUpperCase().replace(/[^A-Z0-9]/g, '')
      const result = compact(text)
      assert.ok(result.includes(compact(scene.source)) && result.includes(compact(scene.fact)),
        `the actual picture must carry the source and quote for ${scene.title}: ${text}`)
      credits.push(text.replace(/\s+/g, ' ').trim())
      start += scene.seconds
    }
    return credits
  } finally { await reader.close() }
}

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(bookName, { exact: true }).click()
  return page
}
async function watchClip(page, player, from = 0.4) {
  const media = await player.elementHandle({ timeout: 150_000 })
  await page.waitForFunction(video => video.readyState >= 1 && video.videoWidth > 0 && video.duration > 0,
    media, { timeout: 90_000 })
  await player.evaluate(async (video, time) => { video.currentTime = time; await video.play() }, from)
  await page.waitForFunction(({ video, time }) => !video.paused && video.currentTime > time + 0.15
    && video.getVideoPlaybackQuality().totalVideoFrames > 1, { video: media, time: from })
  await player.evaluate(video => video.pause())
}

try {
  const fixtures = await movingFixtures(area)
  provider = await cinematicProvider(fixtures)
  const seed = await startCore(dataDir)
  let chat
  try {
    const request = seed.core.request.bind(seed.core)
    const book = await request('POST', '/api/notebooks', { name: bookName })
    chat = await request('POST', '/api/providers', { name: '本机分镜与旁白', kind: 'openai',
      base_url: provider.base + '/v1', chat_model: 'story-fixture', is_default: true })
    for (const scene of scenes) await request('POST', '/api/sources', {
      notebook_id: book.id, title: scene.source, content: sourceText(scene), kind: 'text',
    })
  } finally { await seed.cleanup() }
  let page = await launch()
  // The real desktop bridge registers the synthetic key with the live core.
  // The endpoint uses loopback throughout, including the visual provider.
  const visual = await page.evaluate(body => window.notebook.request('POST', '/api/providers', body), {
    name: '本机 Gemini Omni', kind: 'gemini', base_url: provider.base + '/v1beta', chat_model: 'gemini-omni-1.2-flash',
    is_default: false, api_key: testKey,
  })
  await page.reload()
  await page.getByTitle(bookName, { exact: true }).click()
  const studio = () => page.getByRole('region', { name: '工作室' })
  const dialog = () => page.getByRole('dialog', { name: '电影式视频', exact: true })
  const scene = i => dialog().getByRole('region', { name: '镜头 ' + i, exact: true })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const rawPreview = i => scene(i).locator('video[aria-label="镜头素材预览"]')
  const finalPlayer = () => dialog().locator('video[aria-label="电影视频预览"]')

  await button(studio(), '新建电影式视频').click()
  await dialog().getByLabel('视频标题').fill(filmTitle)
  await dialog().getByRole('combobox', { name: '分镜模型' }).selectOption(chat.id)
  await dialog().getByLabel('创作要求').fill('Follow two landmarks. Use moving footage and keep each quoted measurement.')
  for (const item of scenes) await dialog().getByRole('checkbox', { name: item.source, exact: true }).check()
  await button(dialog(), '生成电影分镜').click()
  await scene(1).waitFor()
  for (const [i, item] of scenes.entries()) {
    assert.equal(await scene(i + 1).getByLabel('字幕').inputValue(), item.subtitle)
    assert.equal(await scene(i + 1).getByLabel('旁白').inputValue(), item.fact)
  }
  const render = () => button(dialog(), '渲染成片')
  assert.ok(await render().isDisabled())
  await dialog().getByRole('combobox', { name: '视觉生成连接' }).selectOption(visual.id)
  await dialog().getByLabel('人物参考图', { exact: true }).setInputFiles(fixtures.reference)
  await dialog().getByRole('checkbox', { name: '发送参考图用于生成' }).check()

  await button(scene(1), '生成镜头素材').click()
  await watchClip(page, rawPreview(1))
  await button(scene(1), '批准这个镜头').click()
  await button(scene(1), '撤销批准').waitFor()
  await scene(2).getByLabel('本地镜头素材', { exact: true }).setInputFiles(fixtures.imported)
  await button(scene(2), '导入本地 MP4').click()
  await watchClip(page, rawPreview(2))
  await button(scene(2), '批准这个镜头').click()
  await button(scene(2), '撤销批准').waitFor()
  assert.equal(provider.generations.length, 1, 'local footage import must not call Omni')

  // Replace a previously approved shot with a different moving take. Wait for
  // the old approval and old media to disappear before approving the retake.
  const previousSrc = await rawPreview(1).getAttribute('src')
  await dialog().getByRole('checkbox', { name: '发送参考图用于生成' }).check()
  await button(scene(1), '生成镜头素材').click()
  await button(scene(1), '批准这个镜头').waitFor({ timeout: 90_000 })
  assert.ok(await render().isDisabled(), 'changing footage must invalidate its prior approval')
  const replacement = await rawPreview(1).elementHandle()
  await page.waitForFunction(({ video, old }) => video.src && video.src !== old, { video: replacement, old: previousSrc })
  await watchClip(page, rawPreview(1))
  assert.ok(await button(scene(1), '批准这个镜头').isEnabled())
  assert.ok(await button(scene(2), '撤销批准').isEnabled())
  assert.ok(await render().isDisabled(), 'even a fully loaded replacement must be approved again')
  await button(scene(1), '批准这个镜头').click()
  await button(scene(1), '撤销批准').waitFor()
  await dialog().getByRole('combobox', { name: '旁白连接' }).selectOption(chat.id)
  await render().click()
  const failure = dialog().getByRole('alert')
  await finalPlayer().or(failure).first().waitFor({ timeout: 240_000 })
  assert.ok(await finalPlayer().isVisible(), (await failure.allInnerTexts()).join('\n'))
  await watchClip(page, finalPlayer())
  const file = path.join(area, 'feature.mp4')
  const download = await readElectronDownload(app, button(dialog(), '下载 MP4'), file)
  assert.match(download.name, /\.mp4$/i)
  const verified = verifyFilm(file)
  const credits = await readCredits(file)
  assert.deepEqual(provider.spoken, scenes.map(item => item.fact))
  assert.equal(provider.generations.length, 2)

  await app.close()
  app = undefined
  page = await launch()
  await button(studio(), '打开电影式视频 ' + filmTitle).click()
  await watchClip(page, finalPlayer())
  const reopened = await readElectronDownload(app, button(dialog(), '下载 MP4'), path.join(area, 'reopened.mp4'))
  assert.equal(hash(reopened.bytes), hash(download.bytes))
  for (const [i, item] of scenes.entries()) {
    await button(dialog(), '跳到第 ' + (i + 1) + ' 幕').click()
    const expectedCut = i === 0 ? 0 : scenes[0].seconds
    await page.waitForFunction(({ video, time }) => Math.abs(video.currentTime - time) < 0.25,
      { video: await finalPlayer().elementHandle(), time: expectedCut })
    await dialog().getByRole('button', { name: /^查看当前幕引用 1/ }).click()
    const snapshot = dialog().getByRole('region', { name: '成片引用快照' })
    await snapshot.getByText(item.fact, { exact: true }).waitFor()
    await button(snapshot, '打开当前原文').click()
    const reader = page.getByRole('dialog', { name: item.source, exact: true })
    await reader.locator('.reader-chunk.highlighted').getByText(sourceText(item), { exact: true }).waitFor()
    await button(reader, '返回电影式视频').click()
  }
  assert.deepEqual(provider.errors, [])
  assert.equal(provider.scripts.length, 1)
  assert.equal(provider.generations.length, 2, 'reopening and inspecting the film must not regenerate footage')
  assert.equal(provider.spoken.length, 2)
  console.log(`PASS approved regenerated Omni footage and a local moving clip, played and downloaded ${verified.width}x${verified.height} ${verified.duration}s MP4, verified moving shots/narration/captions and both source jumps; decoded frame credits: ${credits.join(' / ')}`)
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error(await page.getByRole('dialog').allInnerTexts())
  if (provider?.errors.length) console.error(provider.errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider?.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
