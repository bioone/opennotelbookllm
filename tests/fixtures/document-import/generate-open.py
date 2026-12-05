"""Generate the redistributable OpenDocument, EPUB and blank HTML fixtures."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

ROOT = Path(__file__).resolve().parent
ODF = ROOT / 'open'
ODF.mkdir(exist_ok=True)
NS = {
    'office': 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
    'text': 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
    'table': 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
    'draw': 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
    'svg': 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',
    'style': 'urn:oasis:names:tc:opendocument:xmlns:style:1.0',
    'of': 'urn:oasis:names:tc:opendocument:xmlns:of:1.2',
}
DECL = ' '.join(f'xmlns:{key}="{value}"' for key, value in NS.items())


def odf(filename, kind, body):
    mime = f'application/vnd.oasis.opendocument.{kind}'
    content = f'''<?xml version="1.0" encoding="UTF-8"?>
      <office:document-content {DECL} office:version="1.2"><office:body>
      <office:{kind}>{body}</office:{kind}></office:body></office:document-content>'''
    manifest = f'''<manifest:manifest manifest:version="1.2"
      xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
      <manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="{mime}"/>
      <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
      <manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
      </manifest:manifest>'''
    styles = f'''<office:document-styles {DECL} office:version="1.2">
      <office:automatic-styles><style:page-layout style:name="standard"/></office:automatic-styles>
      <office:master-styles><style:master-page style:name="Standard" style:page-layout-name="standard"/>
      </office:master-styles></office:document-styles>'''
    with ZipFile(ODF / filename, 'w', ZIP_DEFLATED) as archive:
        archive.writestr('mimetype', mime, ZIP_STORED)
        archive.writestr('content.xml', content)
        archive.writestr('styles.xml', styles)
        archive.writestr('META-INF/manifest.xml', manifest)


odf('report.odt', 'text', '<text:h text:outline-level="1">Orchard field report</text:h>'
    '<text:p>采摘日记</text:p><table:table table:name="Report"><table:table-row>'
    '<table:table-cell office:value-type="string"><text:p>品种</text:p></table:table-cell>'
    '<table:table-cell office:value-type="string"><text:p>数量</text:p></table:table-cell>'
    '</table:table-row></table:table>')

odf('inventory.ods', 'spreadsheet', '''
    <table:table table:name="Inventory"><table:table-row>
      <table:table-cell office:value-type="string"><text:p>果篮</text:p></table:table-cell>
      <table:table-cell/>
      <table:table-cell office:value-type="float" office:value="7" table:formula="of:=3+4"/>
    </table:table-row><table:table-row table:number-rows-repeated="2">
      <table:table-cell office:value-type="string" table:number-columns-repeated="2"><text:p>Pear</text:p></table:table-cell>
    </table:table-row></table:table>
    <table:table table:name="End"><table:table-row>
      <table:table-cell office:value-type="string"><text:p>Ledger end</text:p></table:table-cell>
    </table:table-row></table:table>''')

odf('briefing.odp', 'presentation', '''
    <draw:page draw:name="Intro" draw:master-page-name="Standard">
      <draw:frame draw:layer="layout" svg:x="1cm" svg:y="1cm" svg:width="10cm" svg:height="2cm">
        <draw:text-box><text:p>Orchard slide</text:p></draw:text-box>
      </draw:frame>
    </draw:page>
    <draw:page draw:name="Results" draw:master-page-name="Standard">
      <draw:frame draw:layer="layout" svg:x="1cm" svg:y="1cm" svg:width="10cm" svg:height="2cm">
        <draw:text-box><text:p>结果幻灯片</text:p></draw:text-box>
      </draw:frame>
      <draw:frame svg:x="1cm" svg:y="3cm" svg:width="10cm" svg:height="2cm"><table:table table:name="Harvest">
        <table:table-column table:number-columns-repeated="2"/>
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>Apples</text:p></table:table-cell>
          <table:table-cell office:value-type="float" office:value="5"><text:p>5</text:p></table:table-cell>
        </table:table-row>
      </table:table></draw:frame>
      <presentation:notes xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"/>
    </draw:page>''')

XHTML = 'http://www.w3.org/1999/xhtml'
with ZipFile(ODF / 'chapters.epub', 'w', ZIP_DEFLATED) as archive:
    archive.writestr('mimetype', 'application/epub+zip', ZIP_STORED)
    archive.writestr('META-INF/container.xml', '''<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="book/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>''')
    archive.writestr('book/content.opf', '''<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:identifier id="id">urn:example:orchard</dc:identifier><dc:title>Orchard</dc:title><dc:language>en</dc:language>
        <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
      <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="first" href="b.xhtml" media-type="application/xhtml+xml"/>
        <item id="second" href="a.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="first"/><itemref idref="second"/></spine></package>''')
    archive.writestr('book/nav.xhtml', f'''<html xmlns="{XHTML}" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
      <body><nav epub:type="toc"><ol><li><a href="b.xhtml">First</a></li><li><a href="a.xhtml">Second</a></li></ol></nav></body></html>''')
    for file, title, text in [('a.xhtml', 'Two', '最后一章：仓库'), ('b.xhtml', 'One', 'Orchard first chapter')]:
        archive.writestr('book/' + file, f'<html xmlns="{XHTML}"><head><title>{title}</title></head><body><p>{text}</p></body></html>')

(ODF / 'empty.htm').write_text('<!doctype html><html lang="en"><head><title>Front matter only</title></head><body><hr></body></html>\n', encoding='utf-8', newline='\n')
