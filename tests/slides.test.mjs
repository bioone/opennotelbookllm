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

test('unit edits are independent of other decks and of edited or deleted notes', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const other = await request('POST', '/api/notebooks', { name: '另一份报告' })
    await request('POST', `/api/sources/${sourceId}/notebooks`, { notebook_ids: [other.id] })
    const create = id => request('POST', `/api/notebooks/${id}/slides`, { source_id: sourceId })
    const first = await create(book.id)
    const second = await create(other.id)
    const firstUrl = `/api/slides/${first.id}`
    const secondUrl = `/api/slides/${second.id}`
    const editUnit = text => request('PATCH', `${firstUrl}/objects/${objectBy(first, 1, 'unit').id}`, { text })

    // Two default notes in the workspace. Editing the unit must affect neither.
    const edited = await editUnit('mmol/L')
    assert.equal(objectBy(edited, 1, 'unit').text, 'mmol/L')
    assert.deepEqual(edited.pages[1], first.pages[1])
    assert.deepEqual(await request('GET', secondUrl), second)

    // No default notes left. A custom note or a one-page deck is equally valid.
    const customized = await request('PATCH', `${firstUrl}/pages/${first.pages[1].id}`, { bullets: ['实验备注'] })
    const remaining = await request('DELETE', `${secondUrl}/pages/${second.pages[1].id}`)
    const updated = await editUnit('mM')
    assert.deepEqual(updated.pages[1], customized.pages[1])
    assert.equal(objectBy(updated, 1, 'unit').text, 'mM')
    await request('DELETE', `${firstUrl}/pages/${first.pages[1].id}`)
    const single = await editUnit('mmol/L')
    assert.equal(single.pages.length, 1)
    assert.equal(objectBy(await request('GET', firstUrl), 1, 'unit').text, 'mmol/L')
    assert.deepEqual(await request('GET', secondUrl), remaining)
  } finally { await app.cleanup() }
})

test('T14-C: the outline is stored, and editing or deleting one page leaves every other page untouched', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slides`, { source_id: sourceId })

    // Phase one: the reviewed outline names each page's number and the source
    // cell it came from, and every rendered page carries its own hash.
    assert.equal(deck.outline.version, 1)
    assert.deepEqual(deck.outline.pages.map(page => page.layout), ['metric', 'note'])
    assert.equal(deck.outline.pages[0].numbers[0].source_cell, '测量!B1')
    assert.equal(deck.outline.pages[0].evidence[0].coordinate, 'B1')
    const metric = deck.pages.find(page => page.position === 1)
    const note = deck.pages.find(page => page.position === 2)
    assert.ok(metric.content_hash && note.content_hash)
    assert.equal(metric.review_state, 'ready')
    assert.equal(metric.outline.page_id, metric.id, 'the stored outline names the page it rendered')

    // A single-page edit (title and bullets) moves only that page's hash;
    // the other page keeps its hash and even its object identities.
    const edited = await request('PATCH', `/api/slides/${deck.id}/pages/${note.id}`, {
      title: '备注与结论', bullets: ['第一点结论。', '第二点结论。'],
    })
    const editedNote = edited.pages.find(page => page.id === note.id)
    const editedMetric = edited.pages.find(page => page.id === metric.id)
    assert.notEqual(editedNote.content_hash, note.content_hash)
    assert.equal(editedMetric.content_hash, metric.content_hash, 'editing one page must not move another page hash')
    assert.deepEqual(editedMetric.objects.map(object => object.id), metric.objects.map(object => object.id))
    assert.deepEqual(editedNote.outline.bullets, ['第一点结论。', '第二点结论。'])
    assert.equal((await request('GET', `/api/slides/${deck.id}`)).pages.find(page => page.id === note.id).title, '备注与结论')

    // Deleting a page closes the position gap, drops its outline entry, and
    // still leaves the remaining page's hash alone.
    const removed = await request('DELETE', `/api/slides/${deck.id}/pages/${note.id}`)
    assert.deepEqual(removed.pages.map(page => [page.position, page.id]), [[1, metric.id]])
    assert.deepEqual(removed.outline.pages.map(page => [page.position, page.page_id]), [[1, metric.id]])
    assert.equal(removed.pages[0].content_hash, metric.content_hash)
  } finally { await app.cleanup() }
})

// R2-T18. A deck stays findable: the notebook lists its own decks, a card
// reopens the same stored deck, another notebook never shows it, and making a
// second deck does not replace the first.
test('R2-T18: a notebook lists its decks and a new deck never replaces an existing one', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const other = await request('POST', '/api/notebooks', { name: '另一本' })
    const deck = await request('POST', `/api/notebooks/${book.id}/slides`, { source_id: sourceId })

    const listed = await request('GET', `/api/notebooks/${book.id}/slides`)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, deck.id)
    assert.equal(listed[0].title, deck.title)
    assert.equal(listed[0].page_count, 2)
    assert.equal(listed[0].video_id, null)

    // The card opens the same stored deck, with both pages and their objects.
    const reopened = await request('GET', `/api/slides/${listed[0].id}`)
    assert.equal(reopened.id, deck.id)
    assert.deepEqual(reopened.pages.map(page => page.position), [1, 2])
    assert.equal(objectBy(reopened, 1, 'unit').text, 'mM')
    assert.equal(reopened.video_id, null)
    const pptx = await request('GET', `/api/slides/${reopened.id}/pptx`)
    assert.ok(pptx.base64.length > 0)

    // Another notebook's studio never shows it.
    assert.deepEqual(await request('GET', `/api/notebooks/${other.id}/slides`), [])

    // A second deck is a new deck; the first keeps its identity and pages.
    const second = await request('POST', `/api/notebooks/${book.id}/slides`, { source_id: sourceId })
    assert.notEqual(second.id, deck.id)
    const both = await request('GET', `/api/notebooks/${book.id}/slides`)
    assert.equal(both.length, 2)
    assert.deepEqual(both.map(entry => entry.id).sort(), [deck.id, second.id].sort())
    assert.equal((await request('GET', `/api/slides/${deck.id}`)).pages.length, 2)

    // The workspace carries the same card list.
    const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
    assert.deepEqual(workspace.slides.map(entry => entry.id).sort(), [deck.id, second.id].sort())
  } finally { await app.cleanup() }
})
