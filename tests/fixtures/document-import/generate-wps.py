"""Optional fixture authoring on Windows with WPS Office and pywin32.

Only creates new synthetic files in the given empty output directory. No Office
installation is required to run the tests; they use the checked-in files.
"""
import io
import os
import re
import sys
from pathlib import Path
from zipfile import ZipFile
from win32com.client import DispatchEx

out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
if any(out.iterdir()):
    raise SystemExit('Output directory must be empty')

word = DispatchEx('KWPS.Application')
doc = word.Documents.Add()
try:
    doc.SaveAs(str(out / 'empty-paper.docx'), 12)
    doc.Content.Text = 'Orchard legacy report\r第二段：秋天\r'
    doc.SaveAs(str(out / 'legacy-paper.doc'), 0)
    doc.Content.Text = 'Orchard modern report\r第二段：春天\r'
    doc.SaveAs(str(out / 'modern-paper.docx'), 12)
finally:
    doc.Close(False)

slides = DispatchEx('KWPP.Application')
deck = slides.Presentations.Add(0)
try:
    for index, text in enumerate(('Orchard legacy first', '第二张幻灯片'), 1):
        slide = deck.Slides.Add(index, 12)
        slide.Shapes.AddTextbox(1, 20, 20, 300, 40).TextFrame.TextRange.Text = text
        if index == 2:
            cells = slide.Shapes.AddTable(2, 2, 20, 100, 250, 80).Table
            for row, values in enumerate((('Harvest', 'Count'), ('Pear', '3')), 1):
                for col, value in enumerate(values, 1):
                    cells.Cell(row, col).Shape.TextFrame.TextRange.Text = value
    deck.SaveAs(str(out / 'legacy-slides.ppt'), 1)
    deck.Slides(1).Shapes(1).TextFrame.TextRange.Text = 'Orchard modern first'
    deck.SaveAs(str(out / 'modern-slides.pptx'), 24)
finally:
    deck.Close()

excel = DispatchEx('KET.Application')
book = excel.Workbooks.Add()
try:
    sheet = book.Worksheets(1)
    sheet.Name = 'Orchard'
    sheet.Range('A1:C2').Value = (('Variety', '', 'Count'), ('秋梨', '', 3))
    second = book.Worksheets.Add(None, sheet)
    second.Name = 'Second'
    second.Range('A1').Value = 'Warehouse notes'
    book.SaveAs(str(out / 'legacy-ledger.xls'), 56)
    second.Range('A1').Value = 'Modern warehouse notes'
    book.SaveAs(str(out / 'modern-ledger.xlsx'), 51)
finally:
    book.Close(False)

# Strip settings inherited by new Office files from the fixture author's PC.
# Keep binary string widths unchanged to preserve compound-file offsets.
identities = {os.environ.get(name, '') for name in ('USERNAME', 'COMPUTERNAME', 'USERDOMAIN')}
for file in out.iterdir():
    data = file.read_bytes()
    if file.suffix in {'.docx', '.pptx', '.xlsx'}:
        rebuilt = io.BytesIO()
        with ZipFile(io.BytesIO(data)) as source, ZipFile(rebuilt, 'w') as dest:
            for part in source.infolist():
                value = source.read(part)
                if part.filename in {'docProps/core.xml', 'docProps/app.xml'}:
                    value = re.sub(rb'(<(?:dc:creator|cp:lastModifiedBy|Company|Manager)>)[^<]*(</[^>]+>)', rb'\g<1>Fixture\g<2>', value)
                dest.writestr(part, value)
        data = rebuilt.getvalue()
    else:
        for name in sorted(identities, key=lambda value: (-len(value), value)):
            if len(name) < 4:
                continue
            for encoding in ('utf-8', 'utf-16le'):
                original = name.encode(encoding)
                width = 2 if encoding == 'utf-16le' else 1
                alias = ('F' * (len(original) // width)).encode(encoding)
                data = re.sub(re.escape(original), alias, data, flags=re.IGNORECASE)
    file.write_bytes(data)
