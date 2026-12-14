import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
function chunk(name, data) {
  const label = Buffer.from(name, 'ascii')
  let crc = 0xffffffff
  for (const value of Buffer.concat([label, data])) {
    crc ^= value
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([length, label, data, checksum])
}
function chart(redHeight, blueHeight) {
  const width = 160, height = 120, row = width * 3 + 1
  const pixels = Buffer.alloc(row * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const red = y >= 104 - redHeight && y < 104 && x >= 32 && x < 60
      const blue = y >= 104 - blueHeight && y < 104 && x >= 88 && x < 116
      pixels.set(red ? [229, 55, 66] : blue ? [35, 102, 210] : [255, 255, 255], y * row + 1 + x * 3)
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}
const A = chart(76, 29), B = chart(29, 76), C = chart(50, 50)
const askPath = (book, source) => `/api/notebooks/${book.id}/sources/${source}/visual-answers`
const savedPath = (book, answer) => `/api/notebooks/${book.id}/visual-answers/${answer.id}`
const question = 'Which colored bar is higher?'

async function createImage(app, request, notebookId, label, bytes, text) {
  const asset = `${randomUUID()}.png`
  const staging = path.join(app.dataDir, 'import-staging')
  await mkdir(staging, { recursive: true })
  await writeFile(path.join(staging, asset), bytes)
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [notebookId], embed: false,
    items: [{ kind: 'file', name: `${label}.png`, title: label, asset }],
  })
  await request('POST', `/api/source-imports/${job.id}/file`, {
    image_digest: sha(bytes), pages: [{ page: null, text }],
  })
  const accepted = await waitForJob(request, job)
  assert.equal(accepted.status, 'completed', accepted.error)
  return accepted.source_id
}

function visualReply(body) {
  assert(body.messages[0].content.startsWith('Visual source question.'))
  const parts = body.messages.at(-1).content
  assert(Array.isArray(parts))
  const images = parts.filter(part => part.type === 'image_url')
  assert.equal(images.length, 1)
  const item = images[0].image_url.url
  assert(item.startsWith('data:image/png;base64,'))
  const digest = sha(Buffer.from(item.split(',').at(-1), 'base64'))
  if (digest === sha(A)) return JSON.stringify({ outcome: 'answered', answer: 'The red bar is higher.' })
  if (digest === sha(B)) return JSON.stringify({ outcome: 'answered', answer: 'The blue bar is higher.' })
  assert.equal(digest, sha(C))
  return JSON.stringify({ outcome: 'insufficient', answer: 'No absolute reading can be inferred.' })
}

async function setup(t, reply = visualReply) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '图表比较' })
  const other = await request('POST', '/api/notebooks', { name: '独立笔记本' })
  await request('POST', '/api/providers', {
    name: 'Visual fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-vision', is_default: true,
  })
  const aa = await createImage(app, request, book.id, 'Gauge A', A, 'Gauge reading; red and blue')
  const bb = await createImage(app, request, book.id, 'Gauge B', B, 'Gauge reading; red and blue')
  const cc = await createImage(app, request, book.id, 'Untitled chart', C, '')
  return { app, provider, request, book, other, aa, bb, cc }
}

test('visual source keeps same-OCR images distinct, queries actual bytes and reopens detached evidence', { timeout: 45_000 }, async t => {
  const { app, request, provider, book, other, aa, bb, cc } = await setup(t)
  assert.equal(new Set([aa, bb, cc]).size, 3, 'the original image bytes govern identity even when OCR text is the same')
  const noWords = await request('GET', `/api/sources/${cc}`)
  assert.equal(noWords.source.image_mime, 'image/png')
  assert.equal(noWords.chunks.length, 0, 'blank OCR is preserved without fabricated text')
  const original = await request('GET', `/api/notebooks/${book.id}/sources/${aa}/visual-original`)
  assert.equal(original.sha256, sha(A))
  assert.deepEqual(Buffer.from(original.data_base64, 'base64'), A)
  await assert.rejects(request('POST', askPath(other, aa), { question }), error => [400,404].includes(error.status))
  await assert.rejects(request('POST', askPath(book, aa), { question, image_base64: B.toString('base64') }),
    error => error.status === 400)
  assert.equal(provider.calls.length, 0)
  const a = await request('POST', askPath(book, aa), { question })
  const b = await request('POST', askPath(book, bb), { question })
  const c = await request('POST', askPath(book, cc), { question })
  assert.match(a.answer, /red bar/)
  assert.match(b.answer, /blue bar/)
  assert.equal(c.outcome, 'insufficient')
  assert.equal(provider.calls.length, 3)
  const usage = await request('GET', `/api/notebooks/${book.id}/usage`)
  assert.deepEqual([usage.vision_requests, usage.request_count, usage.chat_requests], [3, 3, 0])
  assert.deepEqual([usage.input_tokens, usage.output_tokens, usage.estimated], [300, 90, false])
  assert.equal((await request('GET', `/api/notebooks/${other.id}/usage`)).request_count, 0)
  const reference = await request('GET', `${savedPath(book, b)}/evidence`)
  assert.equal(reference.open_current, true)
  assert.equal(reference.sha256, sha(B))
  await assert.rejects(request('GET', `${savedPath(other, b)}/evidence`), error => error.status === 404)
  await request('DELETE', `/api/notebooks/${book.id}/sources/${bb}`)
  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    assert.equal((await read('GET', savedPath(book, b))).answer, b.answer)
    const archived = await read('GET', `${savedPath(book, b)}/evidence`)
    assert.equal(archived.open_current, false)
    assert.deepEqual(Buffer.from(archived.data_base64, 'base64'), B)
  } finally { await reopened.cleanup() }
})

test('a visual answer cannot publish after its original source is detached and linked again', { timeout: 30_000 }, async t => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, book, aa } = await setup(t, async body => {
    const reply = visualReply(body)
    arrived.resolve()
    await release.promise
    return reply
  })
  const pending = request('POST', askPath(book, aa), { question }).then(result => ({ result }), error => ({ error }))
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false })
      .then(() => assert.fail('selected visual input did not reach the provider'))])
    const link = `/api/notebooks/${book.id}/sources/${aa}`
    await request('DELETE', link)
    await request('POST', link, {})
  } finally { release.resolve() }
  const result = await pending
  assert([400, 409].includes(result.error?.status), JSON.stringify(result))
  assert.deepEqual(await request('GET', askPath(book, aa)), [])
})

test('local-only policy refuses a configured remote vision connection before dispatch', { timeout: 20_000 }, async t => {
  const { request, provider, book, aa } = await setup(t)
  const remote = await request('POST', '/api/providers', {
    name: 'Remote vision test', kind: 'openai', base_url: 'https://vision.invalid/v1',
    chat_model: 'fixture-vision', api_key: 'fixture-only-key', is_default: false,
  })
  await assert.rejects(request('POST', askPath(book, aa), { question, provider_id: remote.id }),
    error => error.code === 'egress_blocked')
  assert.equal(provider.calls.length, 0)
  assert.deepEqual(await request('GET', askPath(book, aa)), [])
  assert.equal((await request('GET', `/api/notebooks/${book.id}/usage`)).request_count, 0)
})

test('T29 Studio rejects incompatible vision adapters and exhausted budgets before dispatch', async t => {
  const { request, provider, book, aa } = await setup(t)
  const path = `/api/notebooks/${book.id}/usage`
  const unsupported = await request('POST', '/api/providers', {
    name: 'Text adapter', kind: 'ollama', base_url: provider.base_url, chat_model: 'text', is_default: false,
  })
  await assert.rejects(request('POST', askPath(book, aa), { question, provider_id: unsupported.id }),
    error => error.code === 'validation')
  assert.equal((await request('GET', path)).request_count, 0)
  await request('PATCH', path, { request_limit: 0 })
  await assert.rejects(request('POST', askPath(book, aa), { question }),
    error => error.code === 'usage_budget_exhausted')
  assert.equal((await request('GET', path)).request_count, 0)
  assert.equal(provider.calls.length, 0)
  assert.deepEqual(await request('GET', askPath(book, aa)), [])
})
