// Original, deterministic PDF drawing instructions. The expected rows below are
// specified separately, including the deliberately interleaved content stream.
import { pdfFromObjects } from '../../pdf-fixture.mjs'
import { scanFixtures } from '../../ocr-fixture.mjs'
import { startCore, waitForJob } from '../../fixtures.mjs'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'

function document(pages) {
  const font = 3 + 2 * pages.length
  const pageIds = pages.map((_, i) => 3 + 2 * i)
  const parts = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map(id => id + ' 0 R').join(' ')}] /Count ${pages.length} >>`,
  ]
  for (const [index, lines] of pages.entries()) {
    const body = lines.map(([x, y, text, size = 12]) =>
      `BT /F1 ${size} Tf ${x} ${y} Td <${Buffer.from(text, 'ascii').toString('hex')}> Tj ET`).join('\n')
    parts.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pageIds[index] + 1} 0 R >>`,
      `<< /Length ${body.length} >>\nstream\n${body}\nendstream`)
  }
  parts.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  return pdfFromObjects(parts)
}

export function multiPageTable() {
  const row = (y, cells) => cells.map((cell, i) => [[72, 228, 390][i], y, cell])
  const header = ['Sample', 'Delay', 'Voltage']
  return document([
    [[72, 164, 'Table 3. Sensor trials'], ...row(142, header),
      ...row(124, ['Alpha', '42 ms', '3.2 V']), ...row(106, ['Beta', '18 ms', '3.1 V'])],
    [...row(728, header), ...row(710, ['Gamma', '900 ms', '4.8 V']), ...row(692, ['Delta', '7 ms', '4.9 V']),
      [72, 620, 'Fig.3: Sampling window'], [72, 580, 'f(x) = x^2 + 1 (7)'], [72, 540, 'Figure 4 shows the next trial.']],
    [[72, 706, 'Left trial took 42 ms.'], [355, 706, 'Right trial took 90 ms.'],
      [72, 688, 'The next run took 11 ms.'], [355, 688, 'The next run took 13 ms.']],
  ])
}

export function registerLayoutGold(importFile) {
  test('R3-T14: a duplicate PDF import cannot move a saved parse to new extraction boxes', async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const book = await app.core.request('POST', '/api/notebooks', { name: '原件身份' })
    const bytes = multiPageTable()
    const { request, source } = await importFile(app, book, 'original.pdf', bytes)
    const initial = await request('GET', '/api/sources/' + source.id)
    const stage = path.join(app.dataDir, 'import-staging')
    await mkdir(stage, { recursive: true })
    const asset = randomUUID() + '.pdf'
    await writeFile(path.join(stage, asset), bytes)
    const [receipt] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'file', name: 'another-name.pdf', asset }], notebook_ids: [book.id], embed: false,
    })
    // Same original, simulated new parser. A duplicate is not an explicit
    // reparse request. It cannot move anchors belonging to the saved text.
    const queued = await request('POST', `/api/source-imports/${receipt.id}/file`, {
      pages: [{ page: 1, text: 'Different parse' }],
      geometry: { 1: { width: 612, height: 792, items: [{ text: 'Different parse', x: 10, y: 510, width: 64, height: 12 }] } },
    })
    const result = await waitForJob(request, queued)
    assert.equal(result.status, 'completed', result.error)
    assert.equal(result.source_id, source.id)
    const after = await request('GET', '/api/sources/' + source.id)
    assert.equal(after.source.version_id, initial.source.version_id)
    assert.equal(after.content, initial.content)
    assert.equal(after.blocks.length, initial.blocks.length, 'duplicate import must preserve existing locators')
    assert.deepEqual(after.blocks, initial.blocks)
    await importFile(app, book, 'original.pdf', bytes)
    assert.deepEqual((await request('GET', '/api/sources/' + source.id)).blocks, initial.blocks)
  })

  test('R3-T14: borderless rows continue across physical pages without interleaving prose columns', async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const book = await app.core.request('POST', '/api/notebooks', { name: '受控版式' })
    const { request, source, extracted } = await importFile(app, book, 'trial.pdf', multiPageTable())
    const detail = await request('GET', '/api/sources/' + source.id)
    const expected = [
      [1, 'caption', 'Table 3. Sensor trials'],
      [1, 'table_row', 'Sample Delay Voltage'],
      [1, 'table_row', 'Alpha 42 ms 3.2 V'],
      [1, 'table_row', 'Beta 18 ms 3.1 V'],
      [2, 'table_row', 'Sample Delay Voltage'],
      [2, 'table_row', 'Gamma 900 ms 4.8 V'],
      [2, 'table_row', 'Delta 7 ms 4.9 V'],
      [2, 'caption', 'Fig.3: Sampling window'],
      [2, 'equation', 'f(x) = x^2 + 1 (7)'],
      [2, 'paragraph', 'Figure 4 shows the next trial.'],
      [3, 'paragraph', 'Left trial took 42 ms. The next run took 11 ms.'],
      [3, 'paragraph', 'Right trial took 90 ms. The next run took 13 ms.'],
    ]
    assert.deepEqual(detail.blocks.map(b => [b.page, b.kind, b.text]), expected)
    const rows = detail.blocks.filter(block => block.kind === 'table_row')
    assert.deepEqual(rows.map(b => [b.table.start_page, b.table.continued, b.table.repeated_header]), [
      [1, false, false], [1, false, false], [1, false, false],
      [1, true, true], [1, true, false], [1, true, false],
    ])
    const version = await request('GET', '/api/source-versions/' + detail.source.version_id)
    for (const block of detail.blocks) {
      assert.equal(block.version_id, version.id)
      const text = version.pages.find(page => page.page === block.page).text
      assert.equal(text, extracted.pages[block.page - 1].text)
      const chars = Array.from(text)
      const actual = block.text_ranges.map(([start, end]) => {
        assert.ok(start >= 0 && end > start && end <= chars.length)
        return chars.slice(start, end).join('')
      }).join(' ').replace(/\s+/gu, ' ')
      assert.equal(actual, block.text, 'page-local source spans must recover the physical runs in reading order')
      assert.ok(block.x >= 0 && block.y >= 0 && block.width > 0 && block.height > 0 &&
        block.x + block.width <= 1 && block.y + block.height <= 1)
    }
    assert.deepEqual(detail.blocks.slice(-2).map(block => block.column_index), [0, 1])
    const anchor = await request('GET', `/api/sources/${source.id}/anchors?page=2&phrase=900%20ms&occurrence=0`)
    assert.ok(Math.abs(anchor.x - 228 / 612) < 0.001)
    assert.ok(Math.abs(anchor.y - (792 - 710 - 12) / 792) < 0.001)
    assert.ok(anchor.x >= rows[4].x && anchor.x + anchor.width <= rows[4].x + rows[4].width)
  })

  test('R3-T14: OCR supplements do not inherit the native running header locator', { timeout: 60_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const book = await app.core.request('POST', '/api/notebooks', { name: '扫描回归' })
    const heading = 'DIGITAL PAGE HEADER'
    const { request, source } = await importFile(app, book, 'mixed.pdf', scanFixtures({ heading }).pdf)
    const detail = await request('GET', '/api/sources/' + source.id)
    assert.match(detail.content, /OFFLINE SCAN CHECK/i)
    const blocks = detail.blocks.filter(b => b.page === 2)
    assert.deepEqual(blocks.map(b => b.text), [heading])
    assert.equal(blocks[0].includes_ocr, true)
    assert.equal(blocks[0].quality, 'text_layer')
    await assert.rejects(request('GET', `/api/sources/${source.id}/anchors?page=2&phrase=OFFLINE&occurrence=0`), e => e.status === 404)
  })
}
