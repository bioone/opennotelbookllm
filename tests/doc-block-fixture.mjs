// A page whose reading order is not "sweep the left half, then the right half":
// a full-width title, two columns, and a full-width summary under them. Helvetica
// 18 at x=72 is wider than the right column's left edge (400), so the title
// crosses the gutter, and so does the 12pt summary.
import { pdfFromObjects } from './pdf-fixture.mjs'

export function twoColumnPdf() {
  const lines = [
    [18, 72, 720, 'TWO COLUMN STUDY OF BLOCK READING ORDER'],
    [12, 72, 660, 'Left column first line.'],
    [12, 72, 640, 'Left column second line.'],
    [12, 400, 660, 'Right column first line.'],
    [12, 400, 640, 'Right column second line.'],
    [12, 72, 560, 'SUMMARY: both columns end with one shared paragraph line.'],
  ]
  const stream = lines
    .map(([size, x, y, text]) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`)
    .join('\n')
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
}

// What the four blocks of that page must read as, in order.
export const TWO_COLUMN_BLOCKS = [
  'TWO COLUMN STUDY OF BLOCK READING ORDER',
  'Left column first line. Left column second line.',
  'Right column first line. Right column second line.',
  'SUMMARY: both columns end with one shared paragraph line.',
]
