//! Detect aligned, compact numeric rows before XY-cut can split their cells
//! into unrelated prose columns. Reject uncertain candidates and leave them to
//! the regular reading-order pass. No separators are added to the source.
use super::{Block, BlockKind, Leaf, PageGeometry, Placed, TablePart, line_cmp, reading_order};
use regex::Regex;
use std::sync::LazyLock;

struct Band {
    center: f64,
    items: Vec<usize>,
    columns: Vec<(f64, f64)>,
    numeric: usize,
    row: bool,
}

impl Band {
    fn measure(&mut self, grid: &PageGeometry, placed: &[Placed], body: f64) {
        if self.items.len() < 3 {
            return;
        }
        self.items.sort_by(|a, b| line_cmp(placed, a, b, false));
        for &index in &self.items {
            let glyph = placed[index];
            if let Some((_, right)) = self.columns.last_mut()
                && glyph.left - *right <= body * 1.4
            {
                *right = right.max(glyph.right);
                continue;
            }
            // A few short cells with repeated x positions are plausible.
            // Don't turn three aligned paragraphs or a dense plot into a table.
            let piece = grid.items[glyph.item].text.trim();
            if self.columns.len() >= 24 || piece.chars().take(49).count() > 48 {
                self.columns.clear();
                return;
            }
            let value =
                piece.trim_start_matches(['+', '-', '−', '<', '>', '≤', '≥', '±', '~', '.']);
            if value.trim_start().starts_with(|c: char| c.is_ascii_digit()) {
                self.numeric += 1;
            }
            self.columns.push((glyph.left, glyph.right));
        }
    }

    fn aligned(&self, next: &Band, body: f64) -> bool {
        self.columns.len() >= 3
            && self.columns.len() == next.columns.len()
            && (body * 0.65..=body * 3.0).contains(&(next.center - self.center))
            && self
                .columns
                .iter()
                .zip(&next.columns)
                .all(|((x, right), (y, other))| {
                    (x - y).abs().min((right - other).abs()) <= body * 0.9
                })
    }
}

fn prose(out: &mut Vec<Leaf>, placed: &[Placed], indices: &[usize], body: f64, width: f64) {
    if !indices.is_empty() {
        reading_order(placed, indices, body, width, 0, 0, -1, out);
    }
}

pub(super) fn layout(grid: &PageGeometry, placed: &[Placed], body: f64, width: f64) -> Vec<Leaf> {
    let mut order: Vec<_> = (0..placed.len()).collect();
    let mut leaves = Vec::new();
    // A table needs at least two bands of three cells. Cap this additional
    // inference pass on very dense pages; native boxes remain usable.
    if !(6..=32_768).contains(&order.len()) || grid.rotate != 0 {
        prose(&mut leaves, placed, &order, body, width);
        return leaves;
    }
    order.sort_by(|a, b| line_cmp(placed, a, b, true));
    let mut bands: Vec<Band> = Vec::new();
    for index in order {
        let glyph = placed[index];
        let center = (glyph.top + glyph.bottom) / 2.0;
        if let Some(last) = bands.last_mut()
            && (last.center - center).abs() <= body * 0.45
        {
            last.items.push(index);
        } else {
            bands.push(Band {
                center,
                items: vec![index],
                columns: vec![],
                numeric: 0,
                row: false,
            });
        }
    }
    for band in &mut bands {
        band.measure(grid, placed, body);
    }
    let mut first = 0;
    while first < bands.len() {
        let mut stop = first + 1;
        while stop < bands.len() && bands[stop - 1].aligned(&bands[stop], body) {
            stop += 1;
        }
        let group = &mut bands[first..stop];
        if group.len() >= 2
            && group[1..].iter().all(|row| row.numeric >= 1)
            && (group.iter().any(|row| row.numeric >= 2) || group.len() >= 3)
        {
            for row in group {
                row.row = true;
            }
        }
        first = stop;
    }
    let mut ordinary = Vec::new();
    for band in bands {
        if !band.row {
            ordinary.extend(band.items);
            continue;
        }
        prose(&mut leaves, placed, &ordinary, body, width);
        ordinary.clear();
        leaves.push(Leaf {
            items: band.items,
            column: 0,
            column_index: -1,
            table_row: true,
        });
    }
    prose(&mut leaves, placed, &ordinary, body, width);
    leaves
}

static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:table|tab\.?|附?表)\s*([a-z]?\d+(?:[.\-]\d+)*|[一二三四五六七八九十百]+)")
        .unwrap()
});

struct Tail {
    start_page: i64,
    page: i64,
    number: Option<String>,
    header: Option<String>,
    near_bottom: bool,
}

/// Link adjacent page edges or an explicitly numbered continuation. A matched
/// header stays visible at its physical location for citations and navigation.
pub(crate) fn link_continuations(pages: &mut [Vec<Block>]) {
    let mut tail: Option<Tail> = None;
    for blocks in pages {
        let previous = tail.take();
        let mut i = 0;
        while i < blocks.len() {
            if blocks[i].kind != BlockKind::TableRow {
                i += 1;
                continue;
            }
            let start = i;
            i += 1;
            while i < blocks.len()
                && blocks[i].kind == BlockKind::TableRow
                && blocks[i].y - blocks[i - 1].y <= blocks[i - 1].height * 3.2
            {
                i += 1;
            }
            let caption = start
                .checked_sub(1)
                .and_then(|n| blocks.get(n))
                .filter(|b| b.kind == BlockKind::Caption)
                .map(|b| b.text.to_lowercase())
                .unwrap_or_default();
            let number = NUMBER.captures(&caption).map(|m| m[1].to_owned());
            let first = &blocks[start];
            let page = first.page;
            let header = (!first.text.chars().any(|c| c.is_ascii_digit()))
                .then(|| first.text.to_lowercase());
            let matched = previous.as_ref().filter(|prior| {
                if prior.page.checked_add(1) != Some(page)
                    || (start > 0 && !(start == 1 && number.is_some()))
                {
                    return false;
                }
                let same_number = number.is_some() && number == prior.number;
                let repeated = header.is_some() && header == prior.header;
                (same_number && (caption.contains("continued") || caption.contains("续")))
                    || (repeated
                        && (number.is_none() || same_number)
                        && prior.near_bottom
                        && first.y < 0.25)
            });
            let start_page = matched.map_or(page, |prior| prior.start_page);
            let repeated = matched.is_some_and(|prior| header.is_some() && header == prior.header);
            for (index, row) in blocks[start..i].iter_mut().enumerate() {
                row.table = Some(TablePart {
                    start_page,
                    continued: matched.is_some(),
                    repeated_header: repeated && index == 0,
                });
            }
            if i == blocks.len() {
                let last = &blocks[i - 1];
                tail = Some(Tail {
                    start_page,
                    page,
                    number: number.or_else(|| matched.and_then(|p| p.number.clone())),
                    header: header.or_else(|| matched.and_then(|p| p.header.clone())),
                    near_bottom: last.y + last.height >= 0.75,
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(n: i64, y: f64, caption: &str) -> Vec<Block> {
        let mut items = vec![];
        for (i, text) in [caption, "Trial | Delay | Dose", "A | 42 ms | 5 mM"]
            .iter()
            .enumerate()
        {
            if !text.is_empty() {
                items.push(
                    json!({"text":text,"x":42,"y":y - (i as f64 * 18.0),"width":220,"height":12}),
                );
            }
        }
        PageGeometry::from_json(n, &json!({"width":612,"height":792,"items":items}))
            .unwrap()
            .blocks()
    }

    #[test]
    fn only_adjacent_compatible_tables_share_a_start_page() {
        let mut explicit = vec![
            page(1, 120.0, "Table 1. Delay"),
            page(2, 700.0, "Table 1. Delay continued"),
        ];
        link_continuations(&mut explicit);
        let header = explicit[1][1].table.as_ref().unwrap();
        assert_eq!(header.start_page, 1);
        assert!(header.repeated_header);
        for other in [
            page(2, 700.0, "Table 2. Dose"),
            page(3, 700.0, ""),
            page(2, 400.0, ""),
        ] {
            let mut unrelated = vec![page(1, 120.0, "Table 1. Delay"), other];
            link_continuations(&mut unrelated);
            assert!(
                unrelated[1]
                    .iter()
                    .filter_map(|row| row.table.as_ref())
                    .all(|part| !part.continued)
            );
        }
    }

    #[test]
    fn aligned_text_columns_without_measured_rows_are_not_tables() {
        let mut items = vec![];
        for y in [690, 672, 654] {
            for x in [40, 240, 440] {
                items.push(json!({"text":"Short prose.","x":x,"y":y,"width":90,"height":12}));
            }
        }
        let blocks = PageGeometry::from_json(1, &json!({"width":612,"height":792,"items":items}))
            .unwrap()
            .blocks();
        assert_eq!(blocks.len(), 3);
        assert!(
            blocks
                .iter()
                .all(|b| b.kind == BlockKind::Paragraph && b.line_count == 3)
        );
    }
}
