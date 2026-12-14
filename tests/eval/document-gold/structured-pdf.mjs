// A locally authored two-page text layer. Labels are asserted separately
// from the PDF drawing instructions, including a negative prose example.
import { pdfFromObjects } from '../../pdf-fixture.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { startCore } from '../../fixtures.mjs'

function fixture() {
  const page = id => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${id} 0 R >>`
  const stream = lines => {
    const data = lines.map((line, i) => `BT /F1 12 Tf 72 ${715 - i * 18} Td (${line}) Tj ET`).join('\n')
    return `<< /Length ${Buffer.byteLength(data)} >>\nstream\n${data}\nendstream`
  }
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    page(4), stream(['Table 1. Sensor response', 'Sample | Delay | Temperature', 'Alpha | 42 ms | 20 C']),
    page(6), stream(['Table 1. Sensor response continued', 'Beta | 900 ms | 35 C',
      'Figure 2: Sensor schematic', 'E = m c^2', 'Figure out the calibration before use.']),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
}

export function registerStructuredPdf(importFile) {
  test('R3-T14: table rows, captions and equations retain physical page positions and units', async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const book = await app.core.request('POST', '/api/notebooks', { name: '结构回归' })
    const { source, request } = await importFile(app, book, 'sensor-data.pdf', fixture())
    const { blocks } = await request('GET', '/api/sources/' + source.id)
    assert.deepEqual(blocks.map(b => [b.page, b.kind]), [
      [1, 'caption'], [1, 'table_row'], [1, 'table_row'],
      [2, 'caption'], [2, 'table_row'], [2, 'caption'], [2, 'equation'], [2, 'paragraph'],
    ])
    assert.equal(blocks[2].text, 'Alpha | 42 ms | 20 C')
    assert.equal(blocks[4].text, 'Beta | 900 ms | 35 C')
    for (const page of [1, 2]) {
      const onPage = blocks.filter(b => b.page === page)
      for (const [index, block] of onPage.entries()) {
        assert.ok(block.version_id)
        assert.equal(block.ordinal, index)
        assert.equal(block.inferred_role, block.kind !== 'paragraph')
        assert.ok(block.width > 0 && block.height > 0 && block.x + block.width <= 1 && block.y + block.height <= 1)
        if (index) assert.ok(onPage[index - 1].y < block.y)
      }
    }
  })
}
