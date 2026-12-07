"""Rebuild binary-identical synthetic PDF fixtures with Python's standard library."""
from pathlib import Path

CAPTION = "Figure 1. Same extracted caption."
OUTPUT = Path(__file__).resolve().parent

def pdf_bytes(bar_width: int) -> bytes:
    stream = (
        f"q 0.18 0.42 0.62 rg 30 42 {bar_width} 30 re f Q\n"
        f"BT /F1 12 Tf 30 100 Td ({CAPTION}) Tj ET\n"
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 140] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"endstream",
    ]
    data = bytearray(b"%PDF-1.4\n%\xc2\xa5\xc2\xb1\n")
    offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{i} 0 obj\n".encode("ascii") + obj + b"\nendobj\n")
    xref = len(data)
    data.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode("ascii"))
    for offset in offsets[1:]:
        data.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    data.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode("ascii"))
    return bytes(data)

if __name__ == "__main__":
    for name, width in [("a", 64), ("b", 224)]:
        (OUTPUT / f"same-text-bars-{name}.pdf").write_bytes(pdf_bytes(width))
