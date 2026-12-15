// R3-T16: the exported PPTX has to survive being unpacked and checked, not just
// look like a zip. Shapes must stay inside the 16:9 canvas and never overlap,
// including a long Chinese title, twelve bullets and a ten-digit number. The
// file is written with Stored entries, so the XML parts are readable directly
// from the bytes — the same way slides.test.mjs reads them.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startCore } from './fixtures.mjs'

const SLIDE_WIDTH = 12192000
const SLIDE_HEIGHT = 6858000

const bigCells = [
  { sheet: '测量', coordinate: 'B1', raw: '1234567890 µmol/L', unit: 'µmol/L', missing: false },
]

async function importedBigSheet(request, dataDir) {
  const book = await request('POST', '/api/notebooks', { name: '版式检查' })
  const stage = path.join(dataDir, 'import-staging')
  const key = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id],
    items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
    embed: false,
  })
  let done = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{
      page: null,
      text: '浓度比较\n1234567890 µmol/L\n这是一段中文引句，用来确认证据对象也能进入导出。\n引用三\n引用四\n引用五',
    }],
    cells: bigCells,
  })
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
    await delay(20)
    done = await request('GET', `/api/jobs/${done.id}`)
  }
  assert.equal(done.status, 'completed', done.error)
  return { book, sourceId: done.source_id }
}

const longTitle = '长标题压力测试：'.repeat(8) // 64 CJK characters and a colon markup
const bullets = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 条要点，保持简洁但足够真实。`)

function stressPlan(sourceId) {
  const pages = [
    {
      title: '大数字指标页',
      layout: 'metric',
      bullets: ['一个十位数与单位必须完整保留'],
      numbers: [{ label: '浓度', value: '0', unit: '', source_cell: '测量!B1' }],
    },
    {
      title: longTitle,
      layout: 'note',
      bullets,
      facts: [{ text: '长标题页的事实', source_id: sourceId, quote: '这是一段中文引句，用来确认证据对象也能进入导出。' }],
    },
    { title: '第三页', layout: 'note', bullets: ['第三页要点'], facts: [{ text: '事实三', source_id: sourceId, quote: '引用三' }] },
    { title: '第四页', layout: 'note', bullets: ['第四页要点'], facts: [{ text: '事实四', source_id: sourceId, quote: '引用四' }] },
    { title: '第五页', layout: 'note', bullets: ['第五页要点'], facts: [{ text: '事实五', source_id: sourceId, quote: '引用五' }] },
  ]
  return { goal: '检查导出版式', purpose: 'slides', source_ids: [sourceId], pages }
}

function slidesOf(pptxText) {
  return [...pptxText.matchAll(/<p:sld [^>]*>[\s\S]*?<\/p:sld>/g)].map(match => match[0])
}

function shapesOf(slideXml) {
  return [...slideXml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)].map(match => {
    const shape = match[0]
    const offset = shape.match(/<a:off x="(\d+)" y="(\d+)"\/>/)
    const extent = shape.match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/)
    const text = shape.match(/<a:t>([\s\S]*?)<\/a:t>/)
    assert.ok(offset && extent, `shape is missing a placement: ${shape.slice(0, 120)}`)
    return { x: Number(offset[1]), y: Number(offset[2]), cx: Number(extent[1]), cy: Number(extent[2]), text: text?.[1] ?? '' }
  })
}

function assertInsideSlide(shapes, label) {
  for (const shape of shapes) {
    assert.ok(shape.cx > 0 && shape.cy > 0, `${label}: non-positive extent ${JSON.stringify(shape)}`)
    assert.ok(shape.x >= 0 && shape.y >= 0, `${label}: shape starts outside the slide ${JSON.stringify(shape)}`)
    assert.ok(shape.x + shape.cx <= SLIDE_WIDTH, `${label}: shape exceeds the right edge ${JSON.stringify(shape)}`)
    assert.ok(shape.y + shape.cy <= SLIDE_HEIGHT, `${label}: shape exceeds the bottom edge ${JSON.stringify(shape)}`)
  }
  for (let a = 0; a < shapes.length; a++) {
    for (let b = a + 1; b < shapes.length; b++) {
      const one = shapes[a], two = shapes[b]
      const overlapX = Math.min(one.x + one.cx, two.x + two.cx) - Math.max(one.x, two.x)
      const overlapY = Math.min(one.y + one.cy, two.y + two.cy) - Math.max(one.y, two.y)
      assert.ok(overlapX <= 0 || overlapY <= 0, `${label}: shapes ${a} and ${b} overlap`)
    }
  }
}

test('R3-T16: unpacked PPTX keeps every shape inside the canvas for long titles, 12 bullets and big numbers', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedBigSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, stressPlan(sourceId))
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    const generated = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(generated.pages.length, 5)

    const exported = await request('GET', `/api/slides/${deck.id}/pptx`)
    const pptx = Buffer.from(exported.base64, 'base64')
    assert.equal(pptx.subarray(0, 2).toString(), 'PK')
    const text = pptx.toString('utf8')
    assert.match(text, /<p:sldSz cx="12192000" cy="6858000"\/>/)

    const slides = slidesOf(text)
    assert.equal(slides.length, 5, 'one XML part per generated page')
    for (const [index, page] of generated.pages.entries()) {
      const shapes = shapesOf(slides[index])
      assert.equal(shapes.length, page.objects.length, `slide ${index + 1} shape count must match its objects`)
      assertInsideSlide(shapes, `slide ${index + 1}`)
    }

    // The stress page: the full long title, all twelve bullets, the ten-digit
    // number and its unit reached the file as text.
    const stress = shapesOf(slides[1]).map(shape => shape.text)
    assert.ok(stress.includes(longTitle), 'the long title is exported verbatim')
    for (const bullet of bullets) assert.ok(stress.includes(bullet), `missing bullet: ${bullet}`)
    const number = shapesOf(slides[0]).map(shape => shape.text)
    assert.ok(number.includes('1234567890'))
    assert.ok(number.includes('µmol/L'))
    assert.ok(shapesOf(slides[1]).some(shape => shape.text.includes('证据对象也能进入导出')))
  } finally { await app.cleanup() }
})

test('R3-T16: the legacy two-page demo deck also exports inside the canvas', { timeout: 20_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedBigSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slides`, { source_id: sourceId })
    const pptx = Buffer.from((await request('GET', `/api/slides/${deck.id}/pptx`)).base64, 'base64')
    const slides = slidesOf(pptx.toString('utf8'))
    assert.equal(slides.length, 2)
    for (const [index, slide] of slides.entries()) assertInsideSlide(shapesOf(slide), `legacy slide ${index + 1}`)
  } finally { await app.cleanup() }
})
