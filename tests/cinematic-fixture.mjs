import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { wav } from './audio-fixtures.mjs'

export const filmTitle = 'Trail landmarks'
export const testKey = 'fixture-only-cinematic'
export const scenes = [
  { source: 'Oak field log', title: 'Oak approach', fact: 'The oak is 12 m from the path.',
    visual_prompt: 'Slow tracking shot toward an oak tree beside the path.', subtitle: 'OAK: 12 m', hz: 330, seconds: 7 },
  { source: 'Gate field log', title: 'Gate approach', fact: 'The gate is 8 m from the trail.',
    visual_prompt: 'A smooth pan follows the trail toward a metal gate.', subtitle: 'GATE: 8 m', hz: 710, seconds: 5 },
]
export const sourceText = scene => 'Survey record. ' + scene.fact + ' Observation complete.'

export function runTool(tool, args) {
  const result = spawnSync(tool, args, { windowsHide: true, timeout: 90_000, maxBuffer: 16 * 1024 * 1024 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr?.toString('utf8'))
  return result.stdout
}

export async function movingFixtures(area) {
  const paths = ['first-take.mp4', 'approved-take.mp4', 'local-gate.mp4'].map(name => path.join(area, name))
  for (const [i, dest] of paths.entries()) {
    const seconds = i < 2 ? 6 : 5
    const tint = ['green', 'red', 'blue'][i]
    runTool('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=16:duration=' + seconds,
      '-f', 'lavfi', '-i', 'sine=frequency=120:sample_rate=24000:duration=' + seconds,
      '-vf', 'scroll=horizontal=0.008,drawbox=x=0:y=0:w=iw:h=ih:color=' + tint + '@0.5:t=fill',
      '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', '+faststart', dest])
  }
  const reference = path.join(area, 'trail-guide.png')
  const canvas = createCanvas(160, 90), g = canvas.getContext('2d')
  g.fillStyle = '#e9edf5'; g.fillRect(0, 0, 160, 90)
  g.fillStyle = '#837154'; g.fillRect(46, 40, 6, 42)
  g.fillStyle = '#367558'; g.beginPath(); g.ellipse(50, 36, 34, 25, 0, 0, Math.PI * 2); g.fill()
  const referenceBytes = await canvas.encode('png')
  await writeFile(reference, referenceBytes)
  return { imported: paths[2], reference, referenceBytes, takes: await Promise.all(paths.slice(0, 2).map(file => readFile(file))) }
}

export async function cinematicProvider(fixtures) {
  const scripts = [], generations = [], spoken = [], errors = []
  const server = createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (req.url === '/v1beta/interactions') {
        assert.equal(req.method, 'POST')
        assert.equal(req.headers['x-goog-api-key'], testKey)
        assert.equal(body.model, 'gemini-omni-1.2-flash')
        assert.deepEqual([body.background, body.stream, body.store], [false, false, false])
        assert.equal(body.response_format.type, 'video')
        assert.equal(body.response_format.resolution, '720p')
        assert.equal(body.response_format.duration, '6s')
        assert.equal(body.response_format.aspect_ratio, '16:9')
        const image = body.input.find(item => item.type === 'image')
        const text = body.input.find(item => item.type === 'text')
        assert.equal(image?.mime_type, 'image/png')
        assert.deepEqual(Buffer.from(image.data, 'base64'), fixtures.referenceBytes)
        assert.ok(text.text.includes(scenes[0].visual_prompt))
        const take = fixtures.takes[generations.length]
        assert.ok(take, 'only the initial generation and explicit retake should call Omni')
        generations.push(text.text)
        json(200, { status: 'completed', steps: [{ type: 'model_output', content: [
          { type: 'video', mime_type: 'video/mp4', data: take.toString('base64') },
        ] }] })
        return
      }
      if (req.url === '/v1/audio/speech') {
        const scene = scenes.find(item => item.fact === body.input)
        assert.ok(scene, 'unexpected spoken line: ' + body.input)
        spoken.push(body.input)
        res.writeHead(200, { 'content-type': 'audio/wav' })
        res.end(wav(scene.seconds * 24000, 24000, scene.hz))
        return
      }
      assert.equal(req.url, '/v1/chat/completions')
      assert.ok(body.messages[0].content.startsWith('Cinematic video storyboard.'))
      const prompt = JSON.parse(body.messages.at(-1).content)
      assert.equal(prompt.title, filmTitle)
      if (prompt.scene_count != null) assert.equal(prompt.scene_count, scenes.length)
      scripts.push(prompt)
      const storyboard = scenes.map(({ source, title, fact, visual_prompt, subtitle }) => {
        const item = prompt.evidence.find(ref => ref.title === source && ref.excerpt.includes(fact))
        assert.ok(item, 'missing source evidence for ' + title)
        return { title, visual_prompt, narration: fact, subtitle, citations: [{ ref: item.ref, quote: fact }] }
      })
      json(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify({ scenes: storyboard }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 80, completion_tokens: 50 } })
    } catch (error) { errors.push(error.stack || String(error)); json(400, { error: { message: error.message } }) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { base: 'http://127.0.0.1:' + server.address().port, scripts, generations, spoken, errors,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) } }
}
