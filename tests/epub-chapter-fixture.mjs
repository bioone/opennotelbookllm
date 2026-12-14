import { crc32 } from 'node:zlib'

export const chapterTitles = ['Harbor approach', 'Eastern gate', 'Upper ridge']
export const chapterFacts = ['The harbor gauge measured 12 m.', 'The east gate marker measured 28 m.', 'The ridge marker measured 37 m.']
export const chapterRefs = ['text/z.xhtml#harbor', 'text/a.xhtml#gate', 'text/a.xhtml#ridge']
export const sharedPhrase = 'The gate was checked at noon.'
const leads = ['Harbor 🌊 log.', 'East gate 🧭 log.', 'Ridge 🪶 log.']
export const chapterTexts = chapterFacts.map((fact, i) => leads[i] + ' ' + sharedPhrase + ' ' + fact)

// A small, stored ZIP is enough for EPUB. The required first uncompressed
// mimetype member and all headers are deterministic on every platform.
export function storedArchive(parts) {
  const entries = [], directory = []
  let offset = 0
  for (const [name, text] of parts) {
    const filename = Buffer.from(name), data = Buffer.from(text), crc = crc32(data)
    const entry = Buffer.alloc(30)
    entry.writeUInt32LE(0x04034b50); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(0x0800, 6)
    entry.writeUInt16LE(0x21, 12); entry.writeUInt32LE(crc, 14)
    entry.writeUInt32LE(data.length, 18); entry.writeUInt32LE(data.length, 22); entry.writeUInt16LE(filename.length, 26)
    entries.push(entry, filename, data)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6)
    record.writeUInt16LE(0x0800, 8); record.writeUInt16LE(0x21, 14); record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(data.length, 20); record.writeUInt32LE(data.length, 24)
    record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42)
    directory.push(record, filename)
    offset += entry.length + filename.length + data.length
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(parts.length, 8); end.writeUInt16LE(parts.length, 10)
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...entries, central, end])
}

const xhtml = (title, body) => `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`
const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// Changing only secondLabel leaves the spine XHTML bytes and flat source text
// untouched. The OPF explicitly places z before a; the last two navigation
// entries address two distinct fragments in the same physical XHTML file.
export function makeEpub({ secondLabel = chapterTitles[1] } = {}) {
  const titles = [chapterTitles[0], secondLabel, chapterTitles[2]]
  const nav = chapterRefs.map((href, i) => `<li><a href="${href}">${escapeXml(titles[i])}</a></li>`).join('')
  const section = (index, id) => `<section><h1 id="${id}">${chapterTitles[index]}</h1><p>${chapterTexts[index]}</p></section>`
  return storedArchive([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['EPUB/content.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book">urn:example:field-notebook</dc:identifier><dc:title>Survey log</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="a" href="text/a.xhtml" media-type="application/xhtml+xml"/><item id="z" href="text/z.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="z"/><itemref idref="a"/></spine></package>'],
    ['EPUB/nav.xhtml', xhtml('Directory', '<nav epub:type="toc"><ol>' + nav + '</ol></nav>')],
    ['EPUB/text/a.xhtml', xhtml('Two trail entries', section(1, 'gate') + section(2, 'ridge'))],
    ['EPUB/text/z.xhtml', xhtml('Harbor entry', section(0, 'harbor'))],
  ])
}
