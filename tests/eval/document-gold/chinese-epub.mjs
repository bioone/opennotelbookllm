// Self-authored XHTML and Chinese directory. The child section contains an
// astral character and shares one XHTML file with its parent.
import { storedArchive } from '../../epub-chapter-fixture.mjs'

export function chineseBook() {
  const html = body => `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh"><head><title>现场记录</title></head><body>${body}</body></html>`
  return storedArchive([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['book.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:example:calibration</dc:identifier>
      <dc:title>现场记录</dc:title><dc:language>zh</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
      <manifest><item id="nav" properties="nav" media-type="application/xhtml+xml" href="nav.xhtml"/>
      <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="z" href="z.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="z"/><itemref idref="a"/></spine></package>`],
    ['nav.xhtml', html(`<nav epub:type="toc"><ol>
      <li><a href="z.xhtml#first">开机检查</a><ol><li><a href="z.xhtml#child">校准流程</a></li></ol></li>
      <li><a href="a.xhtml#second">现场复核</a></li></ol></nav>`)],
    ['a.xhtml', html('<h1 id="second">第二章</h1><p>复核为 900 ms。</p>')],
    ['z.xhtml', html('<h1 id="first">第一章🧪</h1><p>预热。</p><h2 id="child">校准</h2><p>样本🌊为 42 ms。</p>')],
  ])
}
