import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { pdfFromObjects } from './pdf-fixture.mjs'

export const questions = {
  bars: 'Which colored bar is taller?', shape: 'Which single shape and color are visible?',
  crop: 'What shape and color are visible in this selection?',
}
export const answers = {
  first: 'The red bar is taller.', second: 'The blue bar is taller.',
  shape: 'Only one green triangle is visible.', crop: 'Only one magenta triangle is visible.',
}
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const visualKey = 'fixture-only-visual'

export function fixtureImages() {
  function png(draw) {
    const canvas = createCanvas(640, 400)
    const g = canvas.getContext('2d')
    g.fillStyle = 'white'; g.fillRect(0, 0, canvas.width, canvas.height)
    draw(g)
    return canvas.toBuffer('image/png')
  }
  function bars(reversed) {
    return png(g => {
      // Identical title and labels: only the heights encode the outcome.
      g.fillStyle = '#151515'; g.font = 'bold 34px Arial'; g.fillText('Field observations', 120, 55)
      g.fillRect(75, 330, 490, 3)
      for (const [x, height, color, label] of [[160, reversed ? 76 : 211, '#ce3339', 'A'], [399, reversed ? 211 : 76, '#3257ca', 'B']]) {
        g.fillStyle = color; g.fillRect(x, 330 - height, 83, height)
        g.fillStyle = '#151515'; g.font = '28px Arial'; g.fillText(label, x + 28, 369)
      }
    })
  }
  const shape = png(g => {
    g.fillStyle = '#239f49'
    g.beginPath(); g.moveTo(320, 70); g.lineTo(490, 310); g.lineTo(150, 310); g.closePath(); g.fill()
  })
  const stream = markup => `<< /Length ${Buffer.byteLength(markup)} >>\nstream\n${markup}\nendstream`
  const page = n => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 320] /Resources << /Font << /F1 7 0 R >> >> /Contents ${n} 0 R >>`
  const label = 'BT /F1 14 Tf 24 291 Td (Field observations) Tj ET\n'
  const pdf = pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    page(4), stream(label + '0.88 0.83 0.11 rg 130 72 180 140 re f'),
    page(6), stream(label + '0.92 0.52 0.12 rg 34 75 142 140 re f\n0.83 0.08 0.75 rg 284 68 m 436 68 l 360 236 l h f'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
  return { first: { name: 'pair-k.png', bytes: bars(false) }, second: { name: 'pair-m.png', bytes: bars(true) },
    shape: { name: 'shape-n.png', bytes: shape }, pdf: { name: 'plot-pages.pdf', bytes: pdf } }
}

// Decode the request image independently of the application's readers or OCR.
// Shape classification compares the widths of the upper and lower bands;
// a colored rectangle cannot be accepted merely because its color matches.
export async function measureVisualPixels(bytes) {
  const image = await loadImage(bytes)
  const canvas = createCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  const pixels = ctx.getImageData(0, 0, image.width, image.height).data
  const bands = Object.fromEntries(['red', 'blue', 'green', 'magenta', 'orange'].map(name => [name, new Uint32Array(image.height)]))
  for (let y = 0; y < image.height; y += 2) for (let x = 0; x < image.width; x += 2) {
    const offset = 4 * (y * image.width + x), r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2]
    const color = r > 145 && g < 95 && b < 105 ? 'red'
      : b > 140 && b > r + 75 && b > g + 55 ? 'blue'
      : g > 110 && g > r + 65 && g > b + 45 ? 'green'
      : r > 130 && b > 125 && g < 90 ? 'magenta'
      : r > 165 && g > 98 && g < 178 && b < 85 ? 'orange' : null
    if (color) bands[color][y]++
  }
  const stats = {}
  for (const [color, rows] of Object.entries(bands)) {
    const first = rows.findIndex(n => n >= 2), last = rows.findLastIndex(n => n >= 2)
    if (first < 0 || last - first < 10) continue
    const height = last - first + 2
    const near = fraction => {
      const row = Math.min(last, first + 2 * Math.round(height * fraction / 2))
      return rows[row]
    }
    stats[color] = { height, triangle: near(0.2) < near(0.8) * 0.55 && near(0.2) > 0 }
  }
  const colors = Object.keys(stats).sort()
  let answer
  if (colors.join() === 'blue,red' && Math.abs(stats.red.height - stats.blue.height) > 8) {
    answer = stats.red.height > stats.blue.height ? answers.first : answers.second
  } else if (colors.join() === 'green' && stats.green.triangle) answer = answers.shape
  else if (colors.join() === 'magenta' && stats.magenta.triangle) answer = answers.crop
  return { colors, stats, answer, width: image.width, height: image.height }
}

export async function localVisualProvider() {
  const calls = [], errors = []
  const server = createServer(async (req, res) => {
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      let imageBytes, mime, question, kind
      if (req.url === '/v1/chat/completions') {
        kind = 'openai'
        assert.equal(body.messages.length, 2)
        assert.ok(body.messages[0].content.startsWith('Visual source question.'))
        const parts = body.messages[1].content
        assert.deepEqual(parts.map(item => item.type).sort(), ['image_url', 'text'])
        question = parts.find(p => p.type === 'text').text
        const uri = parts.find(p => p.type === 'image_url').image_url.url
        const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(uri)
        assert.ok(match); mime = match[1]; imageBytes = Buffer.from(match[2], 'base64')
      } else {
        kind = 'gemini'
        assert.equal(req.url, '/v1beta/models/vision-fixture:generateContent')
        assert.equal(req.headers['x-goog-api-key'], visualKey)
        assert.ok(body.systemInstruction.parts[0].text.startsWith('Visual source question.'))
        assert.equal(body.contents.length, 1)
        const parts = body.contents[0].parts
        assert.equal(parts.length, 2)
        question = parts.find(p => p.text)?.text
        const image = parts.find(p => p.inlineData)?.inlineData
        assert.ok(image)
        mime = image.mimeType; imageBytes = Buffer.from(image.data, 'base64')
      }
      assert.ok(Object.values(questions).includes(question), 'only the chosen question is allowed as user text')
      const observation = await measureVisualPixels(imageBytes)
      calls.push({ kind, mime, question, sha256: sha256(imageBytes), ...observation })
      const reply = JSON.stringify(observation.answer ? { outcome: 'answered', answer: observation.answer }
        : { outcome: 'insufficient', answer: 'The visible shapes do not determine the requested answer.' })
      if (kind === 'openai') json(200, { choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 70, completion_tokens: 10 } })
      else json(200, { candidates: [{ content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP' }] })
    } catch (error) { errors.push(error.stack || String(error)); json(400, { error: { message: error.message } }) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { base: 'http://127.0.0.1:' + server.address().port, calls, errors,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) } }
}
