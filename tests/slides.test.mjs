import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startCore } from './fixtures.mjs'

const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]

async function importedSheet(request, dataDir) {
  const book = await request('POST', '/api/notebooks', { name: '幻灯片' })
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
  return { book, sourceId: done.source_id }
}

function objectBy(deck, page, kind) {
  return deck.pages.find(item => item.position === page).objects.find(item => item.kind === kind)
}

test('T14-A: editing the unit keeps the value, citation and the other page, including in the PPTX', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slides`, { source_id: sourceId })
    assert.equal(objectBy(deck, 1, 'chart').text, '42')
    assert.equal(objectBy(deck, 1, 'chart').value, '42')
    assert.equal(objectBy(deck, 1, 'unit').text, 'mM')
    assert.equal(objectBy(deck, 1, 'citation').text, '测量!B1')
    const note = objectBy(deck, 2, 'note').text
    await assert.rejects(request('PATCH', `/api/slides/${deck.id}/objects/${objectBy(deck, 1, 'chart').id}`, { text: '99' }), /只能修改单位/)
    await assert.rejects(request('PATCH', `/api/slides/${deck.id}/objects/${objectBy(deck, 1, 'unit').id}`, { text: '这是一段明显超出文本框宽度的单位说明' }), /超出文本框/)
    const edited = await request('PATCH', `/api/slides/${deck.id}/objects/${objectBy(deck, 1, 'unit').id}`, { text: 'mmol/L' })
    assert.equal(objectBy(edited, 1, 'unit').text, 'mmol/L')
    assert.equal(objectBy(edited, 1, 'chart').text, '42')
    assert.equal(objectBy(edited, 1, 'citation').text, '测量!B1')
    assert.equal(objectBy(edited, 2, 'note').text, note)
    const reopened = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(objectBy(reopened, 1, 'unit').text, 'mmol/L')
    assert.equal(objectBy(reopened, 1, 'chart').value, '42')
    const exported = await request('GET', `/api/slides/${deck.id}/pptx`)
    const pptx = Buffer.from(exported.base64, 'base64')
    assert.equal(pptx.subarray(0, 2).toString(), 'PK')
    const xml = pptx.toString('utf8')
    assert.match(xml, /unit:.*mmol\/L/)
    assert.match(xml, /chart:.*<a:t>42<\/a:t>/)
    assert.match(xml, /citation:.*测量!B1/)
    assert.match(xml, /note:.*这页只保留备注，不随单位修改。/)
  } finally { await app.cleanup() }
})
