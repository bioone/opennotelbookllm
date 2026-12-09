import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'

export const microphoneHz = 643
export const question = '这一句记录的是哪个地点？'
export const lines = [
  { speaker_id: 'speaker-host', text: '首先核对河岸标尺的位置。', quote: '第一块标尺在东岸。', ms: 6000, tone: 240 },
  { speaker_id: 'speaker-researcher', text: '接下来核对山口观测牌的位置。', quote: '第二块标牌在西坡。', ms: 9000, tone: 360 },
]

export function toneWav(rate, ms, hz) {
  const count = Math.round(ms * rate / 1000)
  const wav = Buffer.alloc(44 + count * 2)
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36)
  wav.writeUInt32LE(count * 2, 40)
  for (let i = 0; i < count; i++) {
    wav.writeInt16LE(Math.round(10000 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + i * 2)
  }
  return wav
}

// Measure what the transcription endpoint actually received. A matching WAV
// header on silence (or on Chromium's own synthetic beep) is insufficient.
function measureMicrophone(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ')
  assert.equal(wav.readUInt32LE(4), wav.length - 8)
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt16LE(22), 1)
  const rate = wav.readUInt32LE(24)
  assert.equal(rate, 16000)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.toString('ascii', 36, 40), 'data')
  assert.equal(wav.readUInt32LE(40), wav.length - 44)
  const samples = (wav.length - 44) / 2
  const window = 400
  let signalWindows = 0
  for (let start = 0; start + window <= samples; start += window) {
    let energy = 0, sin = 0, cos = 0
    for (let i = 0; i < window; i++) {
      const value = wav.readInt16LE(44 + 2 * (start + i))
      const phase = (2 * Math.PI * microphoneHz * i) / rate
      energy += value * value
      sin += value * Math.sin(phase)
      cos += value * Math.cos(phase)
    }
    if (energy > window * 100 ** 2 && 2 * (sin * sin + cos * cos) > 0.35 * energy * window) signalWindows++
  }
  assert.ok(samples >= 1600, 'the recording must contain at least 100 ms of PCM')
  assert.ok(signalWindows >= 3, 'transcription must receive the frequency played by the fake microphone')
  return { samples, signalWindows }
}

export async function localVoiceProvider() {
  const stt = [], hosts = [], speech = [], errors = []
  let failTranscription = false
  const server = createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      if (req.url === '/v1/audio/transcriptions') {
        const form = await new Response(bytes, { headers: { 'content-type': req.headers['content-type'] } }).formData()
        assert.equal(form.get('model'), 'whisper-1')
        const file = form.get('file')
        assert.equal(file.type, 'audio/wav')
        stt.push(measureMicrophone(Buffer.from(await file.arrayBuffer())))
        if (failTranscription) return json(503, { error: { message: 'fixture transcription unavailable' } })
        return json(200, { text: question })
      }
      const body = JSON.parse(bytes)
      if (req.url === '/v1/audio/speech') {
        const line = lines.find(item => item.text === body.input)
        const answer = hosts.find(item => item.answer === body.input)
        assert.ok(line || answer, 'unexpected speech text: ' + body.input)
        speech.push({ text: body.input, voice: body.voice, isAnswer: !!answer })
        const ms = line ? line.ms : answer.ms
        res.writeHead(200, { 'content-type': 'audio/wav' })
        res.end(toneWav(16000, ms, line ? line.tone : 540))
        return
      }
      assert.equal(req.url, '/v1/chat/completions')
      const system = body.messages[0].content
      const user = body.messages.at(-1).content
      let content
      if (system.startsWith('Podcast voice interruption.')) {
        const input = JSON.parse(user)
        const line = lines.find(item => item.text === input.line && item.quote === input.evidence_excerpt)
        assert.ok(line, 'host must receive exactly one matching line and its evidence')
        assert.equal(input.question, question)
        const answer = '台词给出的记录是：' + line.quote
        hosts.push({ ...input, answer, ms: hosts.length ? 4400 : 2200 })
        content = JSON.stringify({ answer, evidence_excerpt: line.quote })
      } else if (system.startsWith('你是播客台词编辑')) {
        for (const line of lines) assert.ok(user.includes(line.quote))
        content = JSON.stringify({ lines: lines.map(line => ({
          speaker_id: line.speaker_id, text: line.text, evidence_excerpt: line.quote,
        })) })
      } else {
        assert.ok(user.includes(lines[0].quote) && user.includes(lines[1].quote))
        content = '## 核对提纲\n依次核对两块标牌的地点。'
      }
      json(200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 10 } })
    } catch (error) {
      errors.push(error.stack || String(error))
      json(400, { error: { message: error.message } })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1', stt, hosts, speech, errors,
    rejectTranscription: () => { failTranscription = true },
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) },
  }
}
