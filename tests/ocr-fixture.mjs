import { createCanvas } from '@napi-rs/canvas'
import { pdfFromObjects } from './pdf-fixture.mjs'

const stream = text => `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`

export function scanFixtures() {
  const canvas = createCanvas(900, 420)
  const context = canvas.getContext('2d')
  context.fillStyle = 'white'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.fillStyle = 'black'
  context.font = 'bold 60px sans-serif'
  context.fillText('OFFLINE SCAN CHECK', 65, 158)
  context.font = '42px sans-serif'
  context.fillText('Local text recognition works.', 65, 252)
  const jpeg = canvas.toBuffer('image/jpeg')
  const pdf = pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 450 210] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    stream('BT /F1 16 Tf 24 160 Td (Native text stays on page one.) Tj ET'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 450 210] /Resources << /XObject << /Scan 8 0 R >> >> /Contents 6 0 R >>',
    stream('q 450 0 0 210 0 0 cm /Scan Do Q'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 900 /Height 420 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`), jpeg, Buffer.from('\nendstream')]),
  ])
  return { pdf, png: canvas.toBuffer('image/png') }
}
