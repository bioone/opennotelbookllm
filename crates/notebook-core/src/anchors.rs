//! In-page anchors and block structure for a PDF page.
//!
//! A page number alone cannot say where on the page something was. The anchor
//! is stored in *normalized visible-page* space, so it survives zoom and device
//! pixel ratio, and it is converted with the page's own rotation, because a
//! rotated page swaps its visible width and height.
//!
//! The same glyph boxes are also all a layout engine can honestly claim: the
//! block structure below is a *heuristic* over those boxes (a recursive XY cut,
//! then line and paragraph grouping inside each leaf). It never guesses a box
//! for text the text layer does not place, and a page without a text layer has
//! no blocks at all.
use crate::{ApiError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::OnceLock;

/// All thresholds are multiples of the page's median glyph height ("body"), so
/// a page is measured against itself instead of an absolute point size.
const HEADING_RATIO: f64 = 1.15;
const LINE_BAND: f64 = 0.6;
const LINE_GAP: f64 = 2.0;
const WORD_GAP: f64 = 0.15;
const PARAGRAPH_GAP: f64 = 0.9;
const INDENT_TOLERANCE: f64 = 0.75;
/// How far a paragraph's first line may sit right of the rest of it.
const FIRST_LINE_INDENT: f64 = 3.0;
const MIN_ROW_GAP: f64 = 4.0;
const COLUMN_GAP: f64 = 1.5;
/// A gap in the x projection only counts as a gutter when the narrower side is
/// still a real column; this keeps a lone page number out of the column model.
const COLUMN_MIN_WIDTH: f64 = 0.02;
const COLUMN_MIN_EXTENT: f64 = 0.10;
/// Reading order recursion is bounded: a pathological page must not recurse
/// without limit, and beyond this the remaining order is top to bottom.
const CUT_DEPTH: u32 = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct TextItem {
    pub text: String,
    /// Bottom-left corner in PDF user space, where y grows upward.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    // Derived against the immutable parse, never accepted from the caller.
    #[serde(skip)]
    text_range: Option<[usize; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PageGeometry {
    pub page: i64,
    /// The page's `/Rotate` in degrees, normalised to 0, 90, 180 or 270.
    pub rotate: u16,
    /// The unrotated MediaBox size.
    pub width: f64,
    pub height: f64,
    pub items: Vec<TextItem>,
}

/// A box in normalized visible-page space: 0..1 from the top-left, y downward.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct AnchorBox {
    pub page: i64,
    pub occurrence: usize,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The smallest set of layout units a text layer can support.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BlockKind {
    /// A line that stands out from the body text by its glyph size.
    Title,
    Paragraph,
    ListItem,
    Caption,
    Equation,
    TableRow,
}

impl BlockKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::Paragraph => "paragraph",
            Self::ListItem => "list_item",
            Self::Caption => "caption",
            Self::Equation => "equation",
            Self::TableRow => "table_row",
        }
    }
}

/// One layout unit of a page, in the same normalized space as `AnchorBox`, with
/// the reading order the boxes imply.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Block {
    pub page: i64,
    /// Reading order inside the page, from 0.
    pub ordinal: usize,
    pub kind: BlockKind,
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub line_count: usize,
    /// How many column (vertical) cuts sit on the path from the page root to
    /// this block: 0 means the block is in a horizontally unsplit band, which
    /// is a single-column page, a full-width heading or a full-width summary.
    pub column: u32,
    /// Which side of the deepest column cut the block came from, or -1 when no
    /// column cut is above it.
    pub column_index: i64,
    #[serde(default)]
    pub text_ranges: Vec<[usize; 2]>,
    #[serde(default)]
    pub includes_ocr: bool,
    #[serde(default)]
    pub table: Option<TablePart>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct TablePart {
    start_page: i64,
    continued: bool,
    repeated_header: bool,
}

fn normalized_rotate(value: i64) -> u16 {
    let quarter = value.rem_euclid(360);
    match quarter {
        90 | 180 | 270 => quarter as u16,
        _ => 0,
    }
}

/// Maps a point from PDF user space onto the page as it is actually shown.
///
/// A 90 degree rotation is clockwise, so the visible page is `height` wide and
/// `width` tall, and a point that sat at the bottom-left ends up top-left.
fn to_visible(x: f64, y: f64, width: f64, height: f64, rotate: u16) -> (f64, f64) {
    match rotate {
        90 => (y, x),
        180 => (width - x, y),
        270 => (height - y, width - x),
        _ => (x, height - y),
    }
}

fn visible_size(width: f64, height: f64, rotate: u16) -> (f64, f64) {
    if matches!(rotate, 90 | 270) {
        (height, width)
    } else {
        (width, height)
    }
}

impl PageGeometry {
    pub(crate) fn from_json(page: i64, value: &Value) -> Result<Self> {
        let width = value["width"].as_f64().filter(|v| *v > 0.0)
            .ok_or_else(|| ApiError::validation("页内定位缺少页面宽度"))?;
        let height = value["height"].as_f64().filter(|v| *v > 0.0)
            .ok_or_else(|| ApiError::validation("页内定位缺少页面高度"))?;
        let items = value["items"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|item| {
                        Some(TextItem {
                            text: item["text"].as_str()?.to_owned(),
                            x: item["x"].as_f64()?,
                            y: item["y"].as_f64()?,
                            width: item["width"].as_f64()?,
                            height: item["height"].as_f64()?,
                            text_range: None,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(Self {
            page,
            rotate: normalized_rotate(value["rotate"].as_i64().unwrap_or(0)),
            width,
            height,
            items,
        })
    }

    /// The page text, plus which item each character came from.
    fn flattened(&self) -> (String, Vec<usize>) {
        let mut text = String::new();
        let mut owner = Vec::new();
        for (index, item) in self.items.iter().enumerate() {
            for _ in item.text.chars() {
                owner.push(index);
            }
            text.push_str(&item.text);
        }
        (text, owner)
    }

    /// Finds the `occurrence`-th appearance of `phrase` and returns its box.
    ///
    /// Occurrence is counted over the whole page in reading order, so a page
    /// holding the same word twice can still be anchored precisely.
    pub(crate) fn locate(&self, phrase: &str, occurrence: usize) -> Result<AnchorBox> {
        let needle = phrase.trim();
        if needle.is_empty() || phrase.chars().count() > 200 {
            return Err(ApiError::validation("定位短语须为 1 至 200 个字符"));
        }
        let (text, owner) = self.flattened();
        let mut found = 0usize;
        let mut search_from = 0usize;
        let start = loop {
            let Some(at) = text[search_from..].find(needle) else {
                return Err(ApiError::missing("该页没有这个短语的指定出现位置"));
            };
            let at = search_from + at;
            if found == occurrence {
                break at;
            }
            found += 1;
            // Overlapping matches must not be skipped, or the second copy of a
            // repeated word could be missed.
            search_from = at + needle.chars().next().map_or(1, char::len_utf8);
        };
        let first_char = text[..start].chars().count();
        let last_char = first_char + needle.chars().count() - 1;
        let first = owner.get(first_char).copied();
        let last = owner.get(last_char).copied();
        let (Some(first), Some(last)) = (first, last) else {
            return Err(ApiError::missing("该页没有这个短语的指定出现位置"));
        };

        let (visible_width, visible_height) = visible_size(self.width, self.height, self.rotate);
        let mut left = f64::MAX;
        let mut top = f64::MAX;
        let mut right = f64::MIN;
        let mut bottom = f64::MIN;
        for item in &self.items[first..=last] {
            // Convert both corners, because a rotation can swap which is which.
            for (cx, cy) in [
                (item.x, item.y),
                (item.x + item.width, item.y),
                (item.x, item.y + item.height),
                (item.x + item.width, item.y + item.height),
            ] {
                let (sx, sy) = to_visible(cx, cy, self.width, self.height, self.rotate);
                left = left.min(sx);
                right = right.max(sx);
                top = top.min(sy);
                bottom = bottom.max(sy);
            }
        }
        Ok(AnchorBox {
            page: self.page,
            occurrence,
            x: left / visible_width,
            y: top / visible_height,
            width: (right - left) / visible_width,
            height: (bottom - top) / visible_height,
        })
    }
}

/// A glyph box placed in visible-page space, and the text item it came from.
#[derive(Debug, Clone, Copy)]
struct Placed {
    item: usize,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    /// Glyph height, used only as a relative font size probe.
    size: f64,
}

/// A region the XY cut can no longer split, and where that region came from.
struct Leaf {
    items: Vec<usize>,
    column: u32,
    column_index: i64,
    table_row: bool,
}

/// One visual line.
struct Line {
    text: String,
    text_ranges: Option<Vec<[usize; 2]>>,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    size: f64,
}

/// Lines that belong together, before the block kind is decided.
struct Draft {
    lines: Vec<Line>,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    size: f64,
    kind: BlockKind,
}

impl Draft {
    fn new(line: Line, kind: BlockKind) -> Self {
        Self {
            left: line.left,
            top: line.top,
            right: line.right,
            bottom: line.bottom,
            size: line.size,
            kind,
            lines: vec![line],
        }
    }

    fn push(&mut self, line: Line) {
        self.left = self.left.min(line.left);
        self.top = self.top.min(line.top);
        self.right = self.right.max(line.right);
        self.bottom = self.bottom.max(line.bottom);
        self.size = line.size;
        self.lines.push(line);
    }
}

/// Two lines belong to one paragraph when they are close, similarly indented,
/// horizontally overlapping and set in the same size.
fn can_merge(last: &Draft, line: &Line, body: f64) -> bool {
    let gap = line.top - last.bottom;
    let indent = (line.left - last.left).abs();
    // The first line of a paragraph is often indented by an em or two while the
    // rest of it is flush with the margin. That is not a paragraph break, so a
    // draft that still has one line allows a hanging first line.
    let hanging = last.lines.len() == 1
        && line.left < last.left
        && last.left - line.left <= body * FIRST_LINE_INDENT;
    let width = (last.right - last.left).max(line.right - line.left);
    let overlap = (last.right.min(line.right) - last.left.max(line.left)).max(0.0);
    gap <= body * PARAGRAPH_GAP
        && (indent <= body * INDENT_TOLERANCE || hanging)
        && overlap >= width * 0.4
        && (line.size - last.size).abs() <= body * 0.25
}

fn line_cmp(placed: &[Placed], a: &usize, b: &usize, vertical: bool) -> std::cmp::Ordering {
    let (first, second) = if vertical {
        (placed[*a].top, placed[*b].top)
    } else {
        (placed[*a].left, placed[*b].left)
    };
    first
        .partial_cmp(&second)
        .unwrap_or(std::cmp::Ordering::Equal)
        .then(
            placed[*a]
                .left
                .partial_cmp(&placed[*b].left)
                .unwrap_or(std::cmp::Ordering::Equal),
        )
}

fn median(values: &mut [f64]) -> f64 {
    let values = values
        .iter()
        .copied()
        .filter(|value| value.is_finite())
        .collect::<Vec<_>>();
    if values.is_empty() {
        return 0.0;
    }
    let mut values = values;
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    values[values.len() / 2]
}

/// A bullet, a number or a letter followed by a separator. Deliberately narrow:
/// a false positive turns a paragraph into a list item.
fn list_marker() -> &'static regex::Regex {
    static MARKER: OnceLock<regex::Regex> = OnceLock::new();
    MARKER.get_or_init(|| {
        regex::Regex::new(r"^(?:[-*•·◦▪‣–—]\s|\(?\d{1,3}[.)]\s|\d{1,3}、|[（(]\d{1,3}[)）]|[A-Za-z][.)]\s)")
            .expect("list marker pattern")
    })
}

/// The widest vertical white gap that separates the items into two groups, as a
/// position in the left-to-right order. A gap only counts when both sides are
/// real columns: a page number alone on the right is not a column.
fn column_cut(placed: &[Placed], items: &[usize], body: f64, visible_width: f64) -> Option<usize> {
    let mut order = items.to_vec();
    order.sort_by(|a, b| line_cmp(placed, a, b, false));
    let mut running = placed[order[0]].right;
    let mut best: Option<(f64, usize)> = None;
    for position in 1..order.len() {
        let gap = placed[order[position]].left - running;
        if best.is_none_or(|(width, _)| gap > width) {
            best = Some((gap, position));
        }
        running = running.max(placed[order[position]].right);
    }
    let (width, position) = best?;
    if position < 2 || order.len() - position < 2 {
        return None;
    }
    if width < COLUMN_GAP * body || width < COLUMN_MIN_WIDTH * visible_width {
        return None;
    }
    let extent = |side: &[usize]| {
        let left = side.iter().map(|index| placed[*index].left).fold(f64::MAX, f64::min);
        let right = side.iter().map(|index| placed[*index].right).fold(f64::MIN, f64::max);
        right - left
    };
    if extent(&order[..position]) < COLUMN_MIN_EXTENT * visible_width
        || extent(&order[position..]) < COLUMN_MIN_EXTENT * visible_width
    {
        return None;
    }
    Some(position)
}

/// The widest horizontal white gap, as a position in the top-to-bottom order.
fn row_cut(placed: &[Placed], items: &[usize], body: f64) -> Option<usize> {
    let mut order = items.to_vec();
    order.sort_by(|a, b| line_cmp(placed, a, b, true));
    let mut running = placed[order[0]].bottom;
    let mut best: Option<(f64, usize)> = None;
    for position in 1..order.len() {
        let gap = placed[order[position]].top - running;
        if best.is_none_or(|(width, _)| gap > width) {
            best = Some((gap, position));
        }
        running = running.max(placed[order[position]].bottom);
    }
    let (width, position) = best?;
    if width < (PARAGRAPH_GAP * body).max(MIN_ROW_GAP) {
        return None;
    }
    Some(position)
}

/// A band of a page: no column cut first, then no row cut. A full-width title
/// or summary crosses the gutter, which is why the row cut has to come first.
fn reading_order(
    placed: &[Placed],
    items: &[usize],
    body: f64,
    visible_width: f64,
    depth: u32,
    column: u32,
    column_index: i64,
    out: &mut Vec<Leaf>,
) {
    if items.len() >= 2 && depth < CUT_DEPTH {
        if let Some(position) = column_cut(placed, items, body, visible_width) {
            let mut order = items.to_vec();
            order.sort_by(|a, b| line_cmp(placed, a, b, false));
            let (left, right) = order.split_at(position);
            reading_order(placed, left, body, visible_width, depth + 1, column + 1, 0, out);
            reading_order(placed, right, body, visible_width, depth + 1, column + 1, 1, out);
            return;
        }
        if let Some(position) = row_cut(placed, items, body) {
            let mut order = items.to_vec();
            order.sort_by(|a, b| line_cmp(placed, a, b, true));
            let (top, bottom) = order.split_at(position);
            reading_order(placed, top, body, visible_width, depth + 1, column, column_index, out);
            reading_order(placed, bottom, body, visible_width, depth + 1, column, column_index, out);
            return;
        }
    }
    out.push(Leaf {
        items: items.to_vec(),
        column,
        column_index,
        table_row: false,
    });
}

impl PageGeometry {
    /// Glyph boxes in visible-page space. Whitespace-only runs carry no ink and
    /// no information, so they are dropped instead of becoming empty blocks.
    fn place(&self) -> Vec<Placed> {
        let mut placed = Vec::new();
        for (item, text) in self.items.iter().enumerate() {
            if text.text.trim().is_empty() {
                continue;
            }
            let mut left = f64::MAX;
            let mut top = f64::MAX;
            let mut right = f64::MIN;
            let mut bottom = f64::MIN;
            for (corner_x, corner_y) in [
                (text.x, text.y),
                (text.x + text.width, text.y),
                (text.x, text.y + text.height),
                (text.x + text.width, text.y + text.height),
            ] {
                let (screen_x, screen_y) =
                    to_visible(corner_x, corner_y, self.width, self.height, self.rotate);
                if !screen_x.is_finite() || !screen_y.is_finite() {
                    continue;
                }
                left = left.min(screen_x);
                right = right.max(screen_x);
                top = top.min(screen_y);
                bottom = bottom.max(screen_y);
            }
            if !(left.is_finite() && right >= left && bottom > top) {
                continue;
            }
            let size = if text.height > 0.0 && text.height.is_finite() {
                text.height
            } else {
                bottom - top
            };
            placed.push(Placed {
                item,
                left,
                top,
                right,
                bottom,
                size,
            });
        }
        placed
    }

    /// Visual lines of one leaf, top to bottom, each left to right.
    fn leaf_lines(&self, placed: &[Placed], items: &[usize], body: f64) -> Vec<Line> {
        let mut order = items.to_vec();
        order.sort_by(|a, b| line_cmp(placed, a, b, true));
        let mut groups: Vec<Vec<usize>> = Vec::new();
        let mut bounds: Vec<(f64, f64, f64, f64)> = Vec::new();
        for index in order {
            let box_ = placed[index];
            let center = (box_.top + box_.bottom) * 0.5;
            let attached = match bounds.last_mut() {
                Some(bound) => {
                    let line_center = (bound.0 + bound.1) * 0.5;
                    if (center - line_center).abs() <= body * LINE_BAND
                        && box_.left - bound.3 <= body * LINE_GAP
                    {
                        bound.0 = bound.0.min(box_.top);
                        bound.1 = bound.1.max(box_.bottom);
                        bound.2 = bound.2.min(box_.left);
                        bound.3 = bound.3.max(box_.right);
                        true
                    } else {
                        false
                    }
                }
                None => false,
            };
            if attached {
                groups.last_mut().expect("group exists").push(index);
            } else {
                groups.push(vec![index]);
                bounds.push((box_.top, box_.bottom, box_.left, box_.right));
            }
        }
        groups
            .into_iter()
            .filter_map(|group| self.line_text(placed, group))
            .collect()
    }

    fn line_text(&self, placed: &[Placed], mut group: Vec<usize>) -> Option<Line> {
        group.sort_by(|a, b| line_cmp(placed, a, b, false));
        let mut text = String::new();
        let mut sizes = Vec::new();
        let mut bounds = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        let mut previous_right = f64::NAN;
        let mut text_ranges = Some(Vec::new());
        for index in group {
            let box_ = placed[index];
            let piece = self.items[box_.item]
                .text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if piece.is_empty() {
                continue;
            }
            match self.items[box_.item].text_range {
                Some(range) => {
                    if let Some(ranges) = &mut text_ranges {
                        ranges.push(range);
                    }
                }
                None => text_ranges = None,
            }
            // A text item boundary is usually a word boundary, but a run split
            // by kerning has no gap and must not gain a space.
            if !text.is_empty() && box_.left - previous_right > box_.size * WORD_GAP {
                text.push(' ');
            }
            text.push_str(&piece);
            previous_right = box_.right;
            sizes.push(box_.size);
            bounds.0 = bounds.0.min(box_.left);
            bounds.1 = bounds.1.min(box_.top);
            bounds.2 = bounds.2.max(box_.right);
            bounds.3 = bounds.3.max(box_.bottom);
        }
        if text.is_empty() {
            return None;
        }
        Some(Line {
            text,
            text_ranges,
            left: bounds.0,
            top: bounds.1,
            right: bounds.2,
            bottom: bounds.3,
            size: median(&mut sizes),
        })
    }

    /// One leaf's lines, grouped into paragraphs, list items and headings.
    fn leaf_drafts(&self, placed: &[Placed], items: &[usize], body: f64) -> Vec<Draft> {
        let mut drafts: Vec<Draft> = Vec::new();
        for line in self.leaf_lines(placed, items, body) {
            let kind = roles::isolated(&line.text).unwrap_or_else(|| {
                if line.size >= body * HEADING_RATIO {
                    BlockKind::Title
                } else if list_marker().is_match(&line.text) {
                    BlockKind::ListItem
                } else {
                    BlockKind::Paragraph
                }
            });
            let merge = kind == BlockKind::Paragraph && drafts.last().is_some_and(|last| {
                matches!(last.kind, BlockKind::Paragraph | BlockKind::ListItem)
                    && can_merge(last, &line, body)
            });
            if merge {
                drafts.last_mut().expect("checked above").push(line);
            } else {
                drafts.push(Draft::new(line, kind));
            }
        }
        drafts
    }

    /// Block level structure of the page, in reading order.
    ///
    /// Blocks are derived from the text layer's glyph boxes only: whatever the
    /// boxes do not place is not claimed. A page with no boxes yields no blocks
    /// rather than an invented one.
    pub(crate) fn blocks(&self) -> Vec<Block> {
        let (visible_width, visible_height) = visible_size(self.width, self.height, self.rotate);
        if !(visible_width > 0.0) || !(visible_height > 0.0) {
            return Vec::new();
        }
        let placed = self.place();
        if placed.is_empty() {
            return Vec::new();
        }
        let measured = median(&mut placed.iter().map(|box_| box_.size).collect::<Vec<_>>());
        let body = if measured > 0.0 {
            measured
        } else {
            visible_height * 0.02
        };
        let leaves = tables::layout(self, &placed, body, visible_width);

        let mut blocks: Vec<Block> = Vec::new();
        for leaf in leaves {
            let drafts = if leaf.table_row {
                self.line_text(&placed, leaf.items)
                    .map(|line| Draft::new(line, BlockKind::TableRow))
                    .into_iter()
                    .collect()
            } else {
                self.leaf_drafts(&placed, &leaf.items, body)
            };
            for draft in drafts {
                let kind = draft.kind;
                blocks.push(Block {
                    page: self.page,
                    ordinal: blocks.len(),
                    kind,
                    text: draft
                        .lines
                        .iter()
                        .map(|line| line.text.as_str())
                        .collect::<Vec<_>>()
                        .join(" "),
                    x: draft.left / visible_width,
                    y: draft.top / visible_height,
                    width: (draft.right - draft.left) / visible_width,
                    height: (draft.bottom - draft.top) / visible_height,
                    line_count: draft.lines.len(),
                    column: leaf.column,
                    column_index: leaf.column_index,
                    text_ranges: if draft.lines.iter().all(|line| line.text_ranges.is_some()) {
                        draft.lines.into_iter().flat_map(|line| line.text_ranges.unwrap_or_default()).collect()
                    } else {
                        Vec::new()
                    },
                    includes_ocr: false,
                    table: None,
                });
            }
        }
        blocks
    }
}

/// The block structure of one page as it was stored, or an empty list when the
/// page has no readable glyph boxes.
pub(crate) fn page_blocks(page: i64, geometry: &Value, page_text: Option<&str>) -> Result<Vec<Block>> {
    let mut grid = PageGeometry::from_json(page, geometry)?;
    if let Some(text) = page_text {
        locations::map_text(&mut grid, text);
    }
    let mut blocks = grid.blocks();
    if geometry["includes_ocr"] == true {
        for block in &mut blocks {
            block.includes_ocr = true;
        }
    }
    Ok(blocks)
}

mod locations;
mod roles;
mod tables;
pub(crate) mod figures;
pub(crate) use tables::link_continuations;

#[cfg(test)]
mod tests;
