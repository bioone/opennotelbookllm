import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'

const a = 'The Valley gauge recorded 42 mM.'
const b = 'The Ridge gauge recorded 68 mM.'
const context = 'Both gauges were read with the same method.'
const base = book => `/api/notebooks/${book.id}/infographics`
const detailPath = (book, graphic) => `${base(book)}/${graphic.id}`

function reply(body, metricValue = '42') {
  assert(body.messages[0].content.startsWith('Infographic generation.'))
  const input = JSON.parse(body.messages.at(-1).content)
  assert(!JSON.stringify(input).includes('DO_NOT_OFFER_INFOGRAPHIC'))
  function cite(quote) {
    const entry = input.evidence.find(item => item.excerpt.includes(quote))
    assert(entry, 'the provider receives the selected excerpt')
    return [{ ref: entry.ref, quote }]
  }
  return JSON.stringify({ cards: [
    { heading: 'Valley gauge', body: a, citations: cite(a), metric: { label: 'Valley', value: metricValue, unit: 'mM' } },
    { heading: 'Ridge gauge', body: b, citations: cite(b), metric: { label: 'Ridge', value: '68', unit: 'mM' } },
    { heading: 'Sampling method', body: context, citations: cite(context) },
  ] })
}

async function setup(t, options = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: options.reply ?? reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '信息图样本' })
  const other = await request('POST', '/api/notebooks', { name: '另一笔记本' })
  const asset = `${randomUUID()}.xlsx`
  const staging = path.join(app.dataDir, 'import-staging')
  await mkdir(staging, { recursive: true })
  await writeFile(path.join(staging, asset), 'staged worksheet snapshot')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id], embed: false,
    items: [{ kind: 'file', name: 'Gauge log.xlsx', title: 'Gauge log', asset }],
  })
  await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: `${a}\n${b}` }],
    cells: [
      { sheet: 'Readings', coordinate: 'B2', raw: '42 mM', unit: 'mM', missing: false },
      { sheet: 'Readings', coordinate: 'B3', raw: '68 mM', unit: 'mM', missing: false },
    ],
  })
  const sheet = await waitForJob(request, job)
  assert.equal(sheet.status, 'completed', sheet.error)
  const note = await request('POST', '/api/sources', {
    notebook_id: book.id, title: 'Test protocol', kind: 'text', content: context,
  })
  const foreign = await request('POST', '/api/sources', {
    notebook_id: other.id, title: 'Private experiment', kind: 'text', content: 'DO_NOT_OFFER_INFOGRAPHIC_FOREIGN',
  })
  await request('POST', '/api/providers', {
    name: 'Infographic fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-graphic', is_default: true,
  })
  const parameters = {
    title: 'Gauge comparison', source_ids: [sheet.source_id, note.id],
    orientation: 'square', detail: 'standard', style: 'technical', language: 'en',
    prompt: 'Show the two readings and their sampling method.',
  }
  return { app, provider, request, book, other, sheet, foreign, parameters }
}

test('R3-T13/T29: infographic generation publishes a versioned task result', async t => {
  const { request, book, parameters, provider } = await setup(t)
  const graphic = await publishedStudioJob(request, base(book), parameters, 'infographic', 1)
  assert.equal(graphic.cards.length, 3)
  assert.equal(provider.calls.length, 1)
})

function edit(graphic, display_value) {
  return {
    revision: graphic.revision, title: graphic.title, orientation: 'landscape', style: 'warm',
    cards: graphic.cards.map((item, i) => ({
      id: item.id, heading: item.heading, body: item.body,
      ...(i === 0 ? { display_value } : {}),
    })),
  }
}

test('infographic revision keeps original cell evidence beside an edited chart value and restores it from v14', { timeout: 35_000 }, async t => {
  const { app, provider, request, book, other, sheet, foreign, parameters } = await setup(t)
  await assert.rejects(request('POST', base(book), { ...parameters, source_ids: [foreign.id] }), error => [400, 404].includes(error.status))
  assert.equal(provider.calls.length, 0, 'a foreign source is blocked before the model call')
  const graphic = await request('POST', base(book), parameters)
  assert.equal(graphic.cards.length, 3)
  assert.deepEqual([graphic.orientation, graphic.detail, graphic.style], ['square', 'standard', 'technical'])
  const path = detailPath(book, graphic)
  await assert.rejects(request('GET', detailPath(other, graphic)), error => error.status === 404)
  const workspace = await request('GET', `/api/notebooks/${book.id}/workspace`)
  assert.equal(workspace.infographics[0].id, graphic.id)
  const valley = graphic.cards[0]
  assert.equal(valley.metric.value, '42')
  assert.equal(valley.metric.unit, 'mM')
  assert.equal(valley.metric.cell.source_id, sheet.source_id)
  assert.equal(valley.metric.cell.coordinate, 'B2')
  assert.equal(valley.metric.cell.raw, '42 mM')
  const locate = (nb, pic, card) => `${detailPath(nb, pic)}/cards/${card.id}/citations/1/resolve`
  const resolved = await request('GET', locate(book, graphic, valley))
  assert.equal(resolved.open_current, true)
  assert.equal(resolved.citation.content, a)

  const patch = edit(graphic, '142')
  const edited = await request('PATCH', path, patch)
  assert.equal(edited.revision, graphic.revision + 1)
  const changed = edited.cards[0]
  assert.equal(changed.metric.display_value, '142')
  assert.equal(changed.metric.value, '42')
  assert.equal(changed.metric.unit, 'mM')
  assert.deepEqual(changed.metric.cell, valley.metric.cell)
  assert.deepEqual(changed.citations, valley.citations)
  await assert.rejects(request('PATCH', path, patch), error => error.status === 409)
  assert.equal((await request('GET', path)).orientation, 'landscape')

  const bundle = await request('GET', `/api/notebooks/${book.id}/export`)
  assert.equal(bundle.version, 14)
  assert.equal(bundle.infographics[0].revisions.length, 2)
  assert.equal(bundle.infographics[0].revisions[0].cards[0].metric.value, '42')
  assert.equal(bundle.infographics[0].revisions.at(-1).cards[0].metric.display_value, '142')

  const restored = await startCore()
  t.after(restored.cleanup)
  const restore = restored.core.request.bind(restored.core)
  const newBook = await restore('POST', '/api/import', { bundle })
  const [record] = await restore('GET', base(newBook))
  const newGraphic = await restore('GET', detailPath(newBook, record))
  const metric = newGraphic.cards[0].metric
  assert.equal(metric.display_value, '142')
  assert.equal(metric.cell.coordinate, 'B2')
  assert.notEqual(metric.cell.source_id, sheet.source_id)
  assert.equal((await restore('GET', locate(newBook, newGraphic, newGraphic.cards[0]))).open_current, true)
  const reset = await restore('PATCH', detailPath(newBook, newGraphic), edit(newGraphic, null))
  assert.equal(reset.cards[0].metric.display_value ?? null, null)
  assert.equal(reset.cards[0].metric.value, '42')

  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const persisted = await read('GET', path)
    assert.equal(persisted.cards[0].metric.display_value, '142')
    assert.equal(persisted.cards[0].metric.cell.raw, '42 mM')
  } finally { await reopened.cleanup() }
})

test('a model metric cannot introduce a value outside its cited source', async t => {
  const { request, book, parameters } = await setup(t, { reply: body => reply(body, '4200') })
  await assert.rejects(request('POST', base(book), parameters), error => [400, 422, 502].includes(error.status))
  assert.deepEqual(await request('GET', base(book)), [])
})

test('a changed source association prevents publishing an in-flight infographic', { timeout: 25_000 }, async t => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { request, book, sheet, parameters } = await setup(t, {
    reply: async body => {
      const answer = reply(body)
      arrived.resolve()
      await release.promise
      return answer
    },
  })
  const pending = request('POST', base(book), parameters).then(result => ({ result }), error => ({ error }))
  try {
    await Promise.race([arrived.promise, delay(5000, undefined, { ref: false })
      .then(() => assert.fail('the model did not receive the selected evidence'))])
    await request('DELETE', `/api/notebooks/${book.id}/sources/${sheet.source_id}`)
    await request('POST', `/api/notebooks/${book.id}/sources/${sheet.source_id}`, {})
  } finally { release.resolve() }
  const result = await pending
  assert([400, 409].includes(result.error?.status), JSON.stringify(result))
  assert.deepEqual(await request('GET', base(book)), [])
})
