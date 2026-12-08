import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startCore } from './fixtures.mjs'

const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function boxes(buf) {
  const found = []
  let offset = 0
  while (offset + 8 <= buf.length) {
    const size = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    if (size < 8 || offset + size > buf.length) throw new Error(`损坏的封装盒 ${type}`)
    found.push({ type, payload: buf.subarray(offset + 8, offset + size) })
    offset += size
  }
  if (offset !== buf.length) throw new Error('封装末尾有无法读取的字节')
  return found
}

function decode(buf) {
  const top = boxes(buf)
  const ftyp = top.find(box => box.type === 'ftyp')
  const moov = top.find(box => box.type === 'moov')
  const mdat = top.find(box => box.type === 'mdat')
  const vttc = top.find(box => box.type === 'vttc')
  assert.equal(ftyp?.payload.subarray(0, 4).toString('ascii'), 'isom')
  const mvhd = boxes(moov.payload).find(box => box.type === 'mvhd')
  assert.equal(mvhd.payload.readUInt32BE(12), 1000)
  const duration = mvhd.payload.readUInt32BE(16)
  const cues = vttc.payload.toString('utf8').replace(/^WEBVTT/, '').trim().split('\n\n')
  const samples = []
  let cursor = 0
  while (cursor + 4 <= mdat.payload.length) {
    const size = mdat.payload.readUInt32BE(cursor)
    cursor += 4
    assert.ok(cursor + size <= mdat.payload.length)
    samples.push(mdat.payload.subarray(cursor, cursor + size).toString('utf8'))
    cursor += size
  }
  assert.equal(cursor, mdat.payload.length)
  assert.equal(samples.length, cues.length)
  assert.equal(duration, samples.length * 2000)
  samples.forEach((sample, index) => assert.ok(cues[index].includes(sample.split('\n').at(-1))))
  return { samples, cues, duration }
}

async function reviewedDeck(request, dataDir) {
  const book = await request('POST', '/api/notebooks', { name: '叙述视频' })
  const stage = path.join(dataDir, 'import-staging')
  const key = `${randomUUID()}.xlsx`
  await mkdir(stage)
  await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id],
    items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
    embed: false,
  })
  let done = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: '浓度比较\n42 mM' }],
    cells,
  })
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
    await delay(20)
    done = await request('GET', `/api/jobs/${done.id}`)
  }
  assert.equal(done.status, 'completed', done.error)
  return request('POST', `/api/notebooks/${book.id}/slides`, { source_id: done.source_id })
}

test('T15-A: replacing the second narration rebuilds only that scene and the final package', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const deck = await reviewedDeck(request, app.dataDir)
    assert.equal(deck.pages.length, 2)
    const scenes = [
      { narration: '第一场说明浓度是 42。', subtitle: '浓度 42 mM' },
      { narration: '第二场只保留备注。', subtitle: '备注页不随单位改变' },
    ]
    const video = await request('POST', `/api/slides/${deck.id}/video`, { scenes })
    assert.equal(video.scenes.length, 2)
    assert.equal(video.scenes[0].rebuilt, true)
    assert.equal(video.scenes[1].rebuilt, true)
    const directory = path.join(app.dataDir, 'assets', 'videos', video.id)
    const scene1 = await readFile(path.join(directory, 'scene-1.mp4'))
    const scene2 = await readFile(path.join(directory, 'scene-2.mp4'))
    const scene1Time = (await stat(path.join(directory, 'scene-1.mp4'))).mtimeMs
    assert.equal(sha256(scene1), video.scenes[0].segment_sha256)
    assert.equal(sha256(scene2), video.scenes[1].segment_sha256)
    assert.equal(scene1.subarray(4, 8).toString('ascii'), 'ftyp')
    const firstScene = decode(scene1)
    assert.equal(firstScene.duration, 2000)
    assert.match(firstScene.samples[0], /chart=42/)
    assert.match(firstScene.cues[0], /浓度 42 mM/)

    await delay(40)
    const replaced = await request('PATCH', `/api/videos/${video.id}/scenes/2`, {
      narration: '第二场改为强调实验条件。',
      subtitle: '条件改变后需要重测',
    })
    assert.equal(replaced.scenes[0].segment_sha256, video.scenes[0].segment_sha256)
    assert.equal(replaced.scenes[0].built_at, video.scenes[0].built_at)
    assert.equal(replaced.scenes[0].rebuilt, false)
    assert.notEqual(replaced.scenes[1].segment_sha256, video.scenes[1].segment_sha256)
    assert.equal(replaced.scenes[1].rebuilt, true)
    assert.notEqual(replaced.final_sha256, video.final_sha256)
    const scene1After = await readFile(path.join(directory, 'scene-1.mp4'))
    const scene2After = await readFile(path.join(directory, 'scene-2.mp4'))
    assert.deepEqual(scene1After, scene1)
    assert.equal((await stat(path.join(directory, 'scene-1.mp4'))).mtimeMs, scene1Time)
    assert.notDeepEqual(scene2After, scene2)
    assert.equal(sha256(scene2After), replaced.scenes[1].segment_sha256)
    assert.match(decode(scene2After).cues[0], /条件改变后需要重测/)

    const packaged = await request('GET', `/api/videos/${video.id}/package`)
    const finalBytes = Buffer.from(packaged.base64, 'base64')
    assert.equal(finalBytes.subarray(4, 8).toString('ascii'), 'ftyp')
    assert.equal(sha256(finalBytes), replaced.final_sha256)
    const decoded = decode(finalBytes)
    assert.equal(packaged.decodable, true)
    assert.equal(packaged.samples, 2)
    assert.equal(packaged.duration_ms, 4000)
    assert.equal(decoded.duration, 4000)
    assert.deepEqual(decoded.cues, ['浓度 42 mM', '条件改变后需要重测'])
    assert.match(decoded.samples[0], /42/)
    assert.match(decoded.samples[1], /第二场改为强调实验条件/)
    assert.doesNotMatch(decoded.samples[1], /第二场只保留备注/)
  } finally { await app.cleanup() }
})
