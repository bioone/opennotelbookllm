"""Rebuild the rotated-anchor PDF fixture with Python's standard library.

One page rotated 90 degrees that holds the same word twice, so an anchor has to
pick the right occurrence as well as convert coordinates for the rotation.
"""
from pathlib import Path

OUTPUT = Path(__file__).resolve().parent
MEDIABOX = (0, 0, 200, 120)


def pdf_bytes() -> bytes:
    stream = (
        "q 0.18 0.42 0.62 rg 20 78 40 14 re f Q\n"
        "BT /F1 12 Tf 20 80 Td (signal ) Tj ET\n"
        "BT /F1 12 Tf 20 40 Td (signal ) Tj ET\n"
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] /Rotate 90 "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" % MEDIABOX[2:],
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"endstream",
    ]
    data = bytearray(b"%PDF-1.4\n%\xc2\xa5\xc2\xb1\n")
    offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(b"%d 0 obj\n" % i + obj + b"\nendobj\n")
    xref = len(data)
    data.extend(b"xref\n0 %d\n0000000000 65535 f \n" % len(offsets))
    for offset in offsets[1:]:
        data.extend(b"%010d 00000 n \n" % offset)
    data.extend(b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(offsets), xref))
    return bytes(data)


if __name__ == "__main__":
    (OUTPUT / "rotated-two-words.pdf").write_bytes(pdf_bytes())
    print("wrote rotated-two-words.pdf")
