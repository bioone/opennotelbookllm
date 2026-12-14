import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile, readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { mockProvider, startCore } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'
import { runVideoJob } from './video-jobs.mjs'

const first = 'The original log records a 42 mm rise near the bridge.'
const second = 'The downstream gauge records a 17 mm rise.'
const list = book => `/api/notebooks/${book.id}/cinematic-videos`
const filmPath = (book, film) => `${list(book)}/${film.id}`
const ffmpeg = process.env.ON_FFMPEG ?? 'ffmpeg'
const ffprobe = process.env.ON_FFPROBE ?? 'ffprobe'
const ready = [ffmpeg, ffprobe].every(tool =>
  spawnSync(tool, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0)
const skip = !ready && process.env.ON_REQUIRE_ENCODER !== '1' ? 'local ffmpeg and ffprobe required' : false

function run(tool, args) {
  const output = spawnSync(tool, args, { windowsHide: true, encoding: 'utf8', timeout: 45_000 })
  assert.ifError(output.error)
  assert.equal(output.status, 0, output.stderr)
  return output.stdout
}

async function fixture(directory, name, visual = 'testsrc2=size=320x180:rate=24') {
  const file = path.join(directory, name)
  run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', visual,
    '-t', '6', '-an', '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', file])
  return (await readFile(file)).toString('base64')
}

function storyboard(body) {
  assert(body.messages[0].content.startsWith('Cinematic video storyboard.'))
  const input = JSON.parse(body.messages.at(-1).content)
  assert(!JSON.stringify(input).includes('UNSELECTED_CINEMA_SOURCE'))
  return JSON.stringify({scenes: [
    ['The bridge', 'Follow the same rain gauge towards the bridge. Keep a slow tracking camera.', first],
    ['The downstream bank', 'Continue tracking the same rain gauge along the river.', second],
  ].map(([title, visual_prompt, quote]) => {
    const offered = input.evidence.find(item => item.excerpt.includes(quote))
    assert(offered)
    return { title, visual_prompt, narration: quote, subtitle: quote, citations: [{ ref: offered.ref, quote }] }
  })})
}

async function setup(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const speech = await mockProvider({ reply: storyboard, speechAudio: wav(24_000 * 3, 24_000, 440) })
  t.after(speech.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: 'Cinematic river study' })
  const other = await request('POST', '/api/notebooks', { name: 'Another notebook' })
  const selected = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: 'Original field log', content: first + '\n' + second })
  const foreign = await request('POST', '/api/sources', { notebook_id: other.id, kind: 'text', title: 'Unselected work', content: 'UNSELECTED_CINEMA_SOURCE' })
  await request('POST', '/api/providers', {
    name: 'Cinematic narration fixture', kind: 'openai', base_url: speech.base_url, chat_model: 'fixture', is_default: true,
  })
  const inputs = { title: 'A river after rain', source_ids: [selected.id], prompt: 'Follow the same rain gauge.' }
  return { app, speech, request, book, other, selected, foreign, inputs }
}

test('R3-T13 cinematic storyboard and clip jobs preserve project identity and revision', { timeout: 45_000, skip }, async t => {
  const { app, speech, request, book, inputs } = await setup(t)
  const { ref } = await runVideoJob(request, 'cinematic_video', list(book), inputs)
  const base = list(book) + '/' + ref.id
  const draft = await request('GET', base)
  assert.equal(ref.revision_id, String(draft.revision))
  assert.equal(speech.calls.filter(item => item.path.endsWith('/chat/completions')).length, 1)
  const video = await fixture(app.dataDir, 'job.mp4')
  const omni = await movieProvider(t, app, async () => video)
  const clip = await runVideoJob(request, 'cinematic_video', base + '/scenes/' + draft.scenes[0].id + '/generate',
    { revision: draft.revision, provider_id: omni.provider.id, seconds: 6 })
  assert.equal(omni.requests.length, 1)
  assert.equal(clip.ref.id, ref.id)
  assert.equal(clip.ref.revision_id, String(draft.revision + 1))
  const usage = await request('GET', '/api/jobs/' + clip.jobId + '/usage')
  assert.equal(usage.video_requests, 1)
  assert.equal(usage.speech_requests, 0)
  const uploaded = await runVideoJob(request, 'cinematic_video', base + '/scenes/' + draft.scenes[1].id + '/upload',
    { revision: draft.revision + 1, video_base64: video })
  assert.equal(uploaded.ref.id, ref.id)
  assert.equal(uploaded.ref.revision_id, String(draft.revision + 2))
  assert.equal((await request('GET', '/api/jobs/' + uploaded.jobId + '/usage')).request_count, 0)
})

async function movieProvider(t, app, reply) {
  const requests = []
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      assert.equal(req.method, 'POST')
      assert(req.url.endsWith('/v1beta/interactions') || req.url.endsWith('/interactions'))
      assert.equal(req.headers['x-goog-api-key'], 'fixture-only-omni-key')
      const requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      assert.equal(requestBody.model, 'gemini-omni-1.2-flash')
      assert.equal(requestBody.response_format.type, 'video')
      assert.equal(requestBody.response_format.duration, '6s')
      assert(!JSON.stringify(requestBody).includes('UNSELECTED_CINEMA_SOURCE'))
      requests.push(requestBody)
      const data = await reply(requestBody)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'fixture-interaction', status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data }] }],
      }))
    } catch (error) {
      if (!res.destroyed) {res.writeHead(400); res.end(JSON.stringify({error:{message:error.message}}))}
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const provider = await app.core.request('POST', '/api/providers', {
    name: 'Local fixture Omni', kind: 'gemini', base_url: `http://127.0.0.1:${server.address().port}/v1beta`,
    chat_model: 'gemini-omni-1.2-flash', api_key: 'fixture-only-omni-key', is_default: false,
  })
  return { provider, requests }
}

const speechCalls = speech => speech.calls.filter(call => call.path.endsWith('/audio/speech')).length

test('Cinematic video uses approved real motion clips, keeps cited timing, and reopens verified media', { timeout: 105_000, skip }, async t => {
  const { app, speech, request, book, other, foreign, inputs } = await setup(t)
  const created = await request('POST', list(book), inputs)
  assert.equal(created.scenes.length, 2)
  const count = speech.calls.length
  await assert.rejects(request('POST', list(book), { ...inputs, source_ids: [foreign.id] }), error => [400,404].includes(error.status))
  assert.equal(speech.calls.length, count)
  await assert.rejects(request('GET', filmPath(other, created)), error => error.status === 404)

  const generated = await fixture(app.dataDir, 'generated.mp4')
  const local = await fixture(app.dataDir, 'local.mp4', 'testsrc2=size=352x198:rate=24')
  const omni = await movieProvider(t, app, async () => generated)
  const base = filmPath(book, created)
  const [one, two] = created.scenes
  const scene = item => `${base}/scenes/${item.id}`
  let film = await request('POST', `${scene(one)}/generate`, { revision: created.revision, provider_id: omni.provider.id, seconds: 6 })
  assert.equal(omni.requests.length, 1)
  assert.equal(film.scenes[0].clip.origin, 'generated')
  assert.equal(film.scenes[0].clip.approved, false)
  const picture = await request('GET', `${scene(one)}/media`)
  assert(Buffer.from(picture.video_base64, 'base64').length > 1000)
  film = await request('POST', `${scene(two)}/upload`, { revision: film.revision, video_base64: local })
  assert.equal(film.scenes[1].clip.origin, 'local')
  await assert.rejects(request('POST', `${base}/render`, { revision: film.revision }), error => [400,409].includes(error.status))
  assert.equal(speechCalls(speech), 0)
  for (const item of film.scenes) {
    film = await request('POST', `${scene(item)}/approve`, { revision: film.revision, clip_id: item.clip.id })
  }
  assert(film.scenes.every(item => item.clip.approved))
  const limitPath = `/api/notebooks/${book.id}/usage`
  await request('PATCH', limitPath, { request_limit: 3 }) // One storyboard and one generated clip.
  await assert.rejects(request('POST', base + '/render', { revision: film.revision }), e => e.code === 'usage_budget_exhausted')
  assert.equal(speechCalls(speech), 0)
  await request('PATCH', limitPath, { request_limit: null })
  const completed = await request('POST', `${base}/render`, { revision: film.revision })
  const { ref } = await runVideoJob(request, 'cinematic_video', base + '/render', { revision: film.revision })
  assert.equal(ref.id, film.id)
  assert.equal(ref.revision_id, String(film.revision))
  const usage = await request('GET', `/api/notebooks/${book.id}/usage`)
  assert.equal(usage.video_requests, 1)
  assert.equal(usage.speech_requests, 2)
  assert.equal(speechCalls(speech), 2)
  assert.equal(completed.render.timeline.length, 2)
  assert.equal(completed.render.timeline[0].start_ms, 0)
  assert.equal(completed.render.timeline[0].end_ms, completed.render.timeline[1].start_ms)
  const quote = await request('GET', `${scene(two)}/citations/1/resolve`)
  assert.equal(quote.open_current, true)
  assert.equal(quote.citation.content, second)
  const download = await request('GET', `${base}/media`)
  const output = path.join(app.dataDir, 'verified-cinematic.mp4')
  await writeFile(output, Buffer.from(download.video_base64, 'base64'))
  const probe = JSON.parse(run(ffprobe, ['-v','error','-show_streams','-of','json',output]))
  assert.deepEqual(probe.streams.map(item => item.codec_type).sort(), ['audio','subtitle','video'])
  const captions = run(ffmpeg, ['-v','error','-i',output,'-map','0:s:0','-f','webvtt','-'])
  assert(captions.includes('42 mm') && captions.includes('17 mm'))
  const frames = run(ffmpeg, ['-v','error','-i',output,'-map','0:v:0','-vf','fps=2','-frames:v','4','-f','framemd5','-'])
    .split(/\r?\n/).filter(line => /^\d+\s*,/.test(line)).map(line => line.split(',').at(-1).trim())
  assert(new Set(frames).size >= 2)
  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const recovered = await read('GET', base)
    assert.equal(recovered.render.sha256, completed.render.sha256)
    assert.equal((await read('GET', `${base}/media`)).video_base64, download.video_base64)
  } finally { await reopened.cleanup() }
})

for (const viaTaskCenter of [false, true]) {
  test(`cancelling after a visual request prevents late media publication (${viaTaskCenter ? 'Task Center' : 'editor'})`, { timeout: 45_000, skip }, async t => {
    const { app, request, book, inputs } = await setup(t)
    const created = await request('POST', list(book), inputs)
    const video = await fixture(app.dataDir, 'late-clip.mp4')
    const arrived = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const omni = await movieProvider(t, app, async () => {
      arrived.resolve()
      await reply.promise
      return video
    })
    const base = filmPath(book, created)
    const one = `${base}/scenes/${created.scenes[0].id}`
    const pending = request('POST', `${one}/generate`, { revision: created.revision, provider_id: omni.provider.id, seconds: 6 })
      .then(result => ({ result }), error => ({ error }))
    try {
      await Promise.race([arrived.promise, delay(7000, undefined, { ref: false }).then(() => assert.fail('the provider never received the request'))])
      const active = (await request('GET', base)).active
      assert.equal((await request('GET', '/api/jobs/' + active.id)).status, 'running')
      if (viaTaskCenter) await request('POST', '/api/jobs/' + active.id + '/cancel', {})
      else await request('POST', `${base}/cancel`, { revision: created.revision })
      assert.equal((await request('GET', base)).active.status, 'cancelled')
      assert.equal((await request('GET', '/api/jobs/' + active.id)).status, 'cancelled')
    } finally { reply.resolve() }
    await pending
    assert(!(await request('GET', base)).scenes[0].clip)
    assert.equal(omni.requests.length, 1)
  })
}

test('a static uploaded MP4 cannot pass as a cinematic motion clip', { timeout: 35_000, skip }, async t => {
  const { app, request, book, inputs } = await setup(t)
  const film = await request('POST', list(book), inputs)
  const base = filmPath(book, film)
  const video_base64 = await fixture(app.dataDir, 'static.mp4', 'color=blue:size=320x180:rate=24')
  await assert.rejects(request('POST', `${base}/scenes/${film.scenes[0].id}/upload`, { revision: film.revision, video_base64 }),
    error => [400,422].includes(error.status))
  assert(!(await request('GET', base)).scenes[0].clip)
})

test('local-only policy blocks cinematic prompts from a remote video connection', { timeout: 25_000, skip }, async t => {
  const { request, book, inputs } = await setup(t)
  const film = await request('POST', list(book), inputs)
  const remote = await request('POST', '/api/providers', {
    name: 'Remote test endpoint', kind: 'gemini', base_url: 'https://video.invalid/v1beta',
    chat_model: 'gemini-omni-1.2-flash', api_key: 'fixture-only-key', is_default: false,
  })
  const base = filmPath(book, film)
  await assert.rejects(request('POST', `${base}/scenes/${film.scenes[0].id}/generate`,
    { revision: film.revision, provider_id: remote.id, seconds: 6 }), error => error.code === 'egress_blocked')
  assert(!(await request('GET', base)).scenes[0].clip)
})
