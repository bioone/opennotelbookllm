// Text-layer PDF with a predefined GBK CMap (no embedded ToUnicode) on page two.
export function pdfFixture() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    null,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 6 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H /DescendantFonts [9 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 10 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -143 600 857] /ItalicAngle 0 /Ascent 857 /Descent -143 /CapHeight 857 /StemV 91 >>',
  ]
  for (const [index, text] of [[3, 'Research evidence on page one.'], [5, 'Experimental validation on page two.']]) {
    // D1D0 BEBF B1B8 CDFC is the GBK byte sequence for 研究备忘.
    const gbk = index === 5 ? '\nBT /F2 12 Tf 72 695 Td <D1D0BEBFB1B8CDFC> Tj ET' : ''
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET${gbk}`
    objects[index] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  }
  return pdfFromObjects(objects)
}

export function pdfFromObjects(objects) {
  const buffers = [Buffer.from('%PDF-1.4\n')]
  let offset = buffers[0].length
  const offsets = [0]
  objects.forEach((object, index) => {
    offsets.push(offset)
    const header = Buffer.from(`${index + 1} 0 obj\n`)
    const body = Buffer.isBuffer(object) ? object : Buffer.from(object)
    const footer = Buffer.from('\nendobj\n')
    buffers.push(header, body, footer)
    offset += header.length + body.length + footer.length
  })
  const xref = offsets.slice(1).map(position => `${String(position).padStart(10, '0')} 00000 n \n`).join('')
  buffers.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`))
  return Buffer.concat(buffers)
}
