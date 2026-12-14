import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'
import { runVideoJob } from './video-jobs.mjs'

const readings = [
  ['启动电压', '低负载条件下的测量电压是 45 mV。'],
  ['稳态电压', '持续运行时的测量电压是 76 mV。'],
  ['额外读数', '历史对照条件下的测量电压是 90 mV。'],
]
const collection = book => `/api/notebooks/${book.id}/short-videos`

async function setup(t, options = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({
    reply: body => {
      assert(body.messages[0].content.startsWith('Short video storyboard.'))
      const input = JSON.parse(body.messages.at(-1).content)
      options.observe?.(input)
      assert(!JSON.stringify(input).includes('UNSELECTED_SHORT_SOURCE'))
      assert(!JSON.stringify(input).includes('FOREIGN_SHORT_SOURCE'))
      const scenes = readings.map(([title, quote]) => {
        const block = input.evidence.find(item => item.excerpt.includes(quote))
        assert(block)
        return { title, fact: quote, narration: quote, subtitle: quote, citations: [{ ref: block.ref, quote }] }
      })
      if (options.badFact) scenes[0].fact = '低负载条件下的测量电压是 360 mV。'
      return JSON.stringify({ scenes })
    },
    speechAudio: options.speechAudio ?? (body => wav(24_000 * (body.input.includes('76 mV') ? 31 : 27), 24_000, 485)),
  })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '电压测量短视频' })
  const other = await request('POST', '/api/notebooks', { name: '另一本笔记本' })
  const create = (nb, title, content) =>
    request('POST', '/api/sources', { notebook_id: nb.id, title, kind: 'text', content })
  const measurement = await create(book, '独立电压测量记录', readings.map(item => item[1]).join('\n'))
  await create(book, '未选来源', 'UNSELECTED_SHORT_SOURCE')
  const foreign = await create(other, '其他实验', 'FOREIGN_SHORT_SOURCE')
  await request('POST', '/api/providers', {
    name: 'Short fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-short', is_default: true,
  })
  const parameters = { title: '解释稳态电压', source_ids: [measurement.id], orientation: 'portrait', scene_count: 3, prompt: '关注运行条件' }
  return { app, request, provider, book, other, measurement, foreign, parameters }
}

const speechCount = provider => provider.calls.filter(item => item.path.endsWith('/audio/speech')).length

test('R3-T13 short video creation replay incurs a single model call', async t => {
  const { request, provider, book, parameters } = await setup(t)
  const { ref, jobId } = await runVideoJob(request, 'short_video', collection(book), parameters)
  const created = await request('GET', collection(book) + '/' + ref.id)
  assert.equal(String(created.revision), ref.revision_id)
  assert.equal(provider.calls.filter(item => item.path.endsWith('/chat/completions')).length, 1)
  assert.equal((await request('GET', '/api/jobs/' + jobId + '/usage')).chat_requests, 1)
})
const encoderReady = [process.env.ON_FFMPEG ?? 'ffmpeg', process.env.ON_FFPROBE ?? 'ffprobe']
  .every(command => spawnSync(command, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0)
const skipEncoding = !encoderReady && process.env.ON_REQUIRE_ENCODER !== '1' ? 'local ffmpeg and ffprobe required' : false

function decoded(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 40_000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('Short video keeps selected facts and produces a measured portrait MP4 with audio and subtitles', { timeout: 90_000, skip: skipEncoding }, async t => {
  assert(encoderReady, 'ON_REQUIRE_ENCODER requires both ffmpeg and ffprobe')
  const { app, request, provider, book, other, foreign, parameters } = await setup(t)
  const short = await request('POST', collection(book), parameters)
  const base = `${collection(book)}/${short.id}`
  assert.equal(short.scenes.length, 3)
  assert.equal(speechCount(provider), 0)
  const modelCalls = provider.calls.length
  await assert.rejects(request('POST', collection(book), { ...parameters, source_ids: [foreign.id] }),
    error => [400, 404].includes(error.status))
  assert.equal(provider.calls.length, modelCalls)
  await assert.rejects(request('GET', `${collection(other)}/${short.id}`), error => error.status === 404)
  const [first, second] = short.scenes
  const evidence = await request('GET', `${base}/scenes/${second.id}/citations/1/resolve`)
  assert.equal(evidence.open_current, true)
  assert.equal(evidence.citation.content, readings[1][1])
  const scenes = [second, first].map(scene => ({ id: scene.id, narration: scene.narration, subtitle: scene.fact }))
  const draft = await request('PATCH', base, { revision: short.revision, orientation: 'portrait', scenes })
  assert.deepEqual(draft.scenes.map(scene => scene.id), [second.id, first.id])
  await assert.rejects(request('POST', `${base}/render`, { revision: short.revision }), error => error.status === 409)
  assert.equal(speechCount(provider), 0)
  const limitPath = `/api/notebooks/${book.id}/usage`
  await request('PATCH', limitPath, { request_limit: 2 }) // One storyboard request already consumed.
  await assert.rejects(request('POST', base + '/render', { revision: draft.revision }), e => e.code === 'usage_budget_exhausted')
  assert.equal(speechCount(provider), 0)
  await request('PATCH', limitPath, { request_limit: null })
  const rendered = await request('POST', `${base}/render`, { revision: draft.revision })
  const { ref } = await runVideoJob(request, 'short_video', base + '/render', { revision: draft.revision })
  assert.equal(ref.id, short.id)
  assert.equal(ref.revision_id, String(draft.revision))
  assert.equal(rendered.render.revision, draft.revision)
  assert(Math.abs(rendered.render.duration_ms - 58_000) < 150)
  assert.equal(speechCount(provider), 2)
  const { filename, video_base64 } = await request('GET', `${base}/media`)
  assert.match(filename, /\.mp4$/)
  const file = path.join(app.dataDir, 'decoded-short.mp4')
  await writeFile(file, Buffer.from(video_base64, 'base64'))
  const probe = JSON.parse(decoded(process.env.ON_FFPROBE ?? 'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]))
  assert.deepEqual(probe.streams.map(item => item.codec_type).sort(), ['audio', 'subtitle', 'video'])
  const picture = probe.streams.find(item => item.codec_type === 'video')
  assert(picture.height > picture.width)
  assert.deepEqual([picture.width, picture.height], [rendered.render.width, rendered.render.height])
  assert(Math.abs(Number(probe.format.duration) - 58) < 0.25)
  const ffmpeg = process.env.ON_FFMPEG ?? 'ffmpeg'
  const captions = decoded(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'webvtt', '-'])
  assert(captions.includes('76 mV') && captions.includes('45 mV'))
  assert(captions.indexOf('76 mV') < captions.indexOf('45 mV'))
  assert(!captions.includes('90 mV'))

  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    assert.equal((await read('GET', base)).render.sha256, rendered.render.sha256)
    assert.equal((await read('GET', `${base}/media`)).video_base64, video_base64)
  } finally { await reopened.cleanup() }
})

test('short-video rendering preserves the draft after a real duration failure', { timeout: 30_000, skip: skipEncoding }, async t => {
  const { request, provider, book, measurement, parameters } = await setup(t, {
    speechAudio: () => wav(24_000, 24_000, 440),
  })
  const short = await request('POST', collection(book), parameters)
  const base = `${collection(book)}/${short.id}`
  await assert.rejects(request('POST', `${base}/render`, { revision: short.revision }), error => [400, 422].includes(error.status))
  const retained = await request('GET', base)
  assert.deepEqual(retained.scenes, short.scenes)
  assert(!retained.render)
  const calls = speechCount(provider)
  await request('DELETE', `/api/notebooks/${book.id}/sources/${measurement.id}`)
  await assert.rejects(request('POST', `${base}/render`, { revision: short.revision }),
    error => [400, 404, 409].includes(error.status))
  assert.equal(speechCount(provider), calls)
})

test('short-video generation declines a number absent from the cited source', async t => {
  const { request, provider, book, parameters } = await setup(t, { badFact: true })
  await assert.rejects(request('POST', collection(book), parameters), error => [400, 422, 502].includes(error.status))
  assert.deepEqual(await request('GET', collection(book)), [])
  assert.equal(speechCount(provider), 0)
})

test('short-video storyboarding only takes approved slide pages from selected sources', { timeout: 25_000 }, async t => {
  let offered
  const { app, request, provider, book, measurement, parameters } = await setup(t, { observe: input => { offered = input } })
  const asset = `${randomUUID()}.xlsx`
  const staging = path.join(app.dataDir, 'import-staging')
  await mkdir(staging, { recursive: true })
  await writeFile(path.join(staging, asset), 'desktop test spreadsheet snapshot')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id], embed: false,
    items: [{ kind: 'file', name: '实验表.xlsx', asset, title: '实验表' }],
  })
  await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: '实验表\n42 mM' }],
    cells: [{ sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false }],
  })
  const done = await waitForJob(request, job)
  assert.equal(done.status, 'completed', done.error)
  const deck = await request('POST', `/api/notebooks/${book.id}/slides`, { source_id: done.source_id })
  const fromSlide = { ...parameters, slide_deck_id: deck.id, slide_page_ids: [deck.pages[0].id] }
  await assert.rejects(request('POST', collection(book), fromSlide), error => [400, 404].includes(error.status))
  assert.equal(provider.calls.length, 0)
  const short = await request('POST', collection(book), { ...fromSlide, source_ids: [measurement.id, done.source_id] })
  assert.equal(short.scenes.length, 3)
  assert.deepEqual(offered.selected_slides.pages.map(page => page.position), [1])
  assert.equal(offered.selected_slides.pages[0].source_cell.raw, '42 mM')
})

test('speech synthesis leaves SQLite available, and a source relink prevents publishing the stale short', { timeout: 45_000, skip: skipEncoding }, async t => {
  const received = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, book, measurement, parameters } = await setup(t, {
    speechAudio: async () => {
      received.resolve()
      await release.promise
      return wav(24_000 * 20, 24_000, 420)
    },
  })
  const short = await request('POST', collection(book), parameters)
  const base = `${collection(book)}/${short.id}`
  const pending = request('POST', `${base}/render`, { revision: short.revision }).then(value => ({ value }), error => ({ error }))
  try {
    await Promise.race([received.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('speech synthesis did not start'))])
    await request('POST', '/api/notebooks', { name: '写入并行进行' })
    await request('DELETE', `/api/notebooks/${book.id}/sources/${measurement.id}`)
    await request('POST', `/api/notebooks/${book.id}/sources/${measurement.id}`, {})
  } finally { release.resolve() }
  const result = await pending
  assert([400, 409].includes(result.error?.status), JSON.stringify(result))
  assert(!(await request('GET', base)).render)
})
