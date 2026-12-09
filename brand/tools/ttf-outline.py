#!/usr/bin/env python3
"""Extract glyph outlines from a static TrueType font into SVG path data.

Used to build the Open Notebook wordmark as real vector outlines taken from the
same typeface the desktop app already falls back to on Windows (Segoe UI), so the
logo does not depend on a font being installed at render time.

Dependency-free: parses sfnt/head/maxp/hhea/cmap/loca/glyf/hmtx directly.
Emits one SVG path per glyph, positioned on a shared baseline, y-flipped for SVG.
"""

import struct
import sys


class Font:
    def __init__(self, path):
        with open(path, "rb") as handle:
            self.data = handle.read()
        self.tables = {}
        num_tables = struct.unpack(">H", self.data[4:6])[0]
        for index in range(num_tables):
            base = 12 + index * 16
            tag = self.data[base:base + 4].decode("latin-1")
            offset, length = struct.unpack(">II", self.data[base + 8:base + 16])
            self.tables[tag] = (offset, length)
        self.units_per_em = struct.unpack(">H", self._table("head")[18:20])[0]
        self.index_to_loc_format = struct.unpack(">h", self._table("head")[50:52])[0]
        self.num_glyphs = struct.unpack(">H", self._table("maxp")[4:6])[0]
        self.num_h_metrics = struct.unpack(">H", self._table("hhea")[34:36])[0]
        self._read_cmap()
        self._read_loca()
        self._read_hmtx()

    def _table(self, tag):
        offset, length = self.tables[tag]
        return self.data[offset:offset + length]

    def _read_cmap(self):
        cmap = self._table("cmap")
        count = struct.unpack(">H", cmap[2:4])[0]
        chosen = None
        for index in range(count):
            base = 4 + index * 8
            platform, encoding = struct.unpack(">HH", cmap[base:base + 4])
            offset = struct.unpack(">I", cmap[base + 4:base + 8])[0]
            if platform == 3 and encoding == 1:
                chosen = offset
                break
            if chosen is None and platform == 3 and encoding == 10:
                chosen = offset
        if chosen is None:
            raise SystemExit("no unicode cmap subtable (3,1) found")
        self.cmap = {}
        fmt = struct.unpack(">H", cmap[chosen:chosen + 2])[0]
        if fmt != 4:
            raise SystemExit(f"unsupported cmap format {fmt}")
        seg_count = struct.unpack(">H", cmap[chosen + 6:chosen + 8])[0] // 2
        end_base = chosen + 14
        ends = struct.unpack(f">{seg_count}H", cmap[end_base:end_base + seg_count * 2])
        start_base = end_base + seg_count * 2 + 2
        starts = struct.unpack(f">{seg_count}H", cmap[start_base:start_base + seg_count * 2])
        delta_base = start_base + seg_count * 2
        deltas = struct.unpack(f">{seg_count}h", cmap[delta_base:delta_base + seg_count * 2])
        range_base = delta_base + seg_count * 2
        ranges = struct.unpack(f">{seg_count}H", cmap[range_base:range_base + seg_count * 2])
        for index in range(seg_count):
            if starts[index] == 0xFFFF:
                continue
            for code in range(starts[index], ends[index] + 1):
                if ranges[index] == 0:
                    glyph = (code + deltas[index]) & 0xFFFF
                else:
                    address = range_base + index * 2 + ranges[index] + (code - starts[index]) * 2
                    glyph = struct.unpack(">H", cmap[address:address + 2])[0]
                    if glyph:
                        glyph = (glyph + deltas[index]) & 0xFFFF
                if code <= 0xFFFF:
                    self.cmap[code] = glyph

    def _read_loca(self):
        loca = self._table("loca")
        if self.index_to_loc_format == 0:
            self.loca = [value * 2 for value in struct.unpack(f">{self.num_glyphs + 1}H", loca[: (self.num_glyphs + 1) * 2])]
        else:
            self.loca = list(struct.unpack(f">{self.num_glyphs + 1}I", loca[: (self.num_glyphs + 1) * 4]))

    def _read_hmtx(self):
        hmtx = self._table("hmtx")
        self.advances = []
        for index in range(self.num_glyphs):
            if index < self.num_h_metrics:
                self.advances.append(struct.unpack(">H", hmtx[index * 4:index * 4 + 2])[0])
            else:
                self.advances.append(self.advances[-1])

    def glyph_name(self, char):
        return self.cmap.get(ord(char))

    def outline(self, glyph_index):
        """Return a list of contours; each contour is a list of (x, y, on_curve)."""
        glyf_offset = self.tables["glyf"][0]
        start = glyf_offset + self.loca[glyph_index]
        end = glyf_offset + self.loca[glyph_index + 1]
        if end <= start:
            return []
        data = self.data[start:end]
        num_contours = struct.unpack(">h", data[0:2])[0]
        if num_contours < 0:
            raise SystemExit(f"composite glyph {glyph_index} not supported")
        cursor = 10
        ends = struct.unpack(f">{num_contours}H", data[cursor:cursor + num_contours * 2])
        cursor += num_contours * 2
        instruction_length = struct.unpack(">H", data[cursor:cursor + 2])[0]
        cursor += 2 + instruction_length
        point_count = ends[-1] + 1 if num_contours else 0

        flags = []
        while len(flags) < point_count:
            flag = data[cursor]
            cursor += 1
            flags.append(flag)
            if flag & 0x08:
                repeat = data[cursor]
                cursor += 1
                flags.extend([flag] * repeat)

        xs = []
        value = 0
        for flag in flags:
            if flag & 0x02:
                delta = data[cursor]
                cursor += 1
                value += delta if flag & 0x10 else -delta
            elif not flag & 0x10:
                value += struct.unpack(">h", data[cursor:cursor + 2])[0]
                cursor += 2
            xs.append(value)

        ys = []
        value = 0
        for flag in flags:
            if flag & 0x04:
                delta = data[cursor]
                cursor += 1
                value += delta if flag & 0x20 else -delta
            elif not flag & 0x20:
                value += struct.unpack(">h", data[cursor:cursor + 2])[0]
                cursor += 2
            ys.append(value)

        contours = []
        first = 0
        for last in ends:
            contour = [(xs[i], ys[i], bool(flags[i] & 0x01)) for i in range(first, last + 1)]
            contours.append(contour)
            first = last + 1
        return contours


def fmt(value):
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def contour_to_path(contour):
    """TrueType contour -> SVG path commands (quadratic), y flipped."""
    if not contour:
        return ""
    points = list(contour)
    # Rotate so the contour starts on an on-curve point when one exists.
    if not points[0][2]:
        for index, point in enumerate(points):
            if point[2]:
                points = points[index:] + points[:index]
                break
    if not points[0][2]:
        # All off-curve: start at the implied midpoint of the last and first points.
        last, first = points[-1], points[0]
        start = ((last[0] + first[0]) / 2, (last[1] + first[1]) / 2)
        points = [(start[0], start[1], True)] + points
    commands = [f"M{fmt(points[0][0])} {fmt(-points[0][1])}"]
    index = 1
    total = len(points)
    pending = None
    while index <= total:
        point = points[index % total] if index < total else points[0]
        if point[2]:
            if pending is None:
                commands.append(f"L{fmt(point[0])} {fmt(-point[1])}")
            else:
                commands.append(
                    f"Q{fmt(pending[0])} {fmt(-pending[1])} {fmt(point[0])} {fmt(-point[1])}"
                )
                pending = None
        else:
            if pending is None:
                pending = point
            else:
                mid = ((pending[0] + point[0]) / 2, (pending[1] + point[1]) / 2)
                commands.append(f"Q{fmt(pending[0])} {fmt(-pending[1])} {fmt(mid[0])} {fmt(-mid[1])}")
                pending = point
        index += 1
    commands.append("Z")
    return "".join(commands)


def main():
    font_path = sys.argv[1]
    text = sys.argv[2]
    tracking = float(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] != "-" else 0.0
    out_path = sys.argv[4] if len(sys.argv) > 4 else None
    font = Font(font_path)
    pen = 0.0
    paths = []
    for char in text:
        if char == " ":
            pen += font.advances[font.glyph_name(" ")]
            continue
        index = font.glyph_name(char)
        if index is None:
            raise SystemExit(f"font has no glyph for {char!r}")
        glyph_path = "".join(contour_to_path(c) for c in font.outline(index))
        if glyph_path:
            paths.append(f'<path transform="translate({fmt(pen)} 0)" d="{glyph_path}"/>')
        pen += font.advances[index] + tracking
    body = "".join(paths)
    units = font.units_per_em
    if out_path:
        # Written as UTF-8 explicitly: shell redirection on Windows can emit UTF-16,
        # which downstream SVG parsers then reject.
        with open(out_path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(f"<!-- advance: {fmt(pen - tracking)} (units: {units}/em) -->\n")
            handle.write(f"{body}\n")
    else:
        print(f"<!-- advance: {fmt(pen - tracking)} (units: {units}/em) -->")
        print(body)


if __name__ == "__main__":
    main()
