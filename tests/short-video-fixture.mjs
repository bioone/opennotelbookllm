import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { wav } from './audio-fixtures.mjs'

export const movieTitle = '两处雨量记录'
export const scenes = [
  { source: 'Valley log', title: 'Valley gauge', fact: 'The valley gauge recorded 42 mm of rain.',
    narration: 'The valley gauge recorded 42 mm of rain.', subtitle: 'Valley: 42 mm', seconds: 24, hz: 330 },
  { source: 'Ridge log', title: 'Ridge gauge', fact: 'The ridge gauge recorded 17 mm of rain.',
    narration: 'The ridge gauge recorded 17 mm of rain.', subtitle: 'RIDGE LOG 17 mm', seconds: 33, hz: 710 },
]
export const editedCaption = 'FIELD LOG 42 mm'
export const editedNarration = 'At the valley gauge, the reading was 42 mm of rain.'
export const originalText = (scene, index) => 'Station observation. ' + scene.fact + (index === 0 ? ' End of valley log.' : ' End of ridge log.')

export async function localShortVideoProvider() {
  const scripts = [], spoken = [], errors = []
  const server = createServer(async (req, res) => {
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (req.url === '/v1/audio/speech') {
        const index = [editedNarration, scenes[1].narration].indexOf(body.input)
        assert.notEqual(index, -1, 'TTS must speak the approved narration: ' + body.input)
        const scene = scenes[index]
        spoken.push(body.input)
        res.writeHead(200, { 'content-type': 'audio/wav' })
        res.end(wav(scene.seconds * 16000, 16000, scene.hz))
        return
      }
      assert.equal(req.url, '/v1/chat/completions')
      assert.ok(body.messages[0].content.startsWith('Short video storyboard.'))
      const prompt = JSON.parse(body.messages.at(-1).content)
      assert.equal(prompt.title, movieTitle)
      assert.equal(prompt.scene_count, 2)
      assert.deepEqual(prompt.evidence.map(item => item.title).sort(), scenes.map(item => item.source).sort())
      scripts.push(prompt)
      const content = { scenes: scenes.map(({ source, title, fact, narration, subtitle }) => {
        const ref = prompt.evidence.find(item => item.title === source && item.excerpt.includes(fact))
        assert.ok(ref, 'missing reference for ' + source)
        return { title, fact, narration, subtitle, citations: [{ ref: ref.ref, quote: fact }] }
      }) }
      json(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 80 } })
    } catch (error) {
      errors.push(error.stack || String(error))
      json(400, { error: { message: error.message } })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1', scripts, spoken, errors,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) } }
}
