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
}

impl BlockKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::Paragraph => "paragraph",
            Self::ListItem => "list_item",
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
}

/// One visual line.
struct Line {
    text: String,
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
    heading: bool,
}

impl Draft {
    fn new(line: Line, heading: bool) -> Self {
        Self {
            left: line.left,
            top: line.top,
            right: line.right,
            bottom: line.bottom,
            size: line.size,
            heading,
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
            let heading = line.size >= body * HEADING_RATIO;
            // A marked line opens a new block: it belongs to its own item, and
            // the paragraph before it must not swallow it.
            let marker = list_marker().is_match(&line.text);
            let merge = match drafts.last() {
                Some(last) => !heading && !marker && !last.heading && can_merge(last, &line, body),
                None => false,
            };
            if merge {
                drafts.last_mut().expect("checked above").push(line);
            } else {
                drafts.push(Draft::new(line, heading));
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
        let mut leaves = Vec::new();
        let all = (0..placed.len()).collect::<Vec<_>>();
        reading_order(&placed, &all, body, visible_width, 0, 0, -1, &mut leaves);

        let mut blocks: Vec<Block> = Vec::new();
        for leaf in leaves {
            for draft in self.leaf_drafts(&placed, &leaf.items, body) {
                let kind = if draft.heading && draft.lines.len() <= 2 {
                    BlockKind::Title
                } else if list_marker().is_match(&draft.lines[0].text) {
                    BlockKind::ListItem
                } else {
                    BlockKind::Paragraph
                };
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
                });
            }
        }
        blocks
    }
}

/// The block structure of one page as it was stored, or an empty list when the
/// page has no readable glyph boxes.
pub(crate) fn page_blocks(page: i64, geometry: &Value) -> Result<Vec<Block>> {
    Ok(PageGeometry::from_json(page, geometry)?.blocks())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(text: &str, x: f64, y: f64, width: f64, height: f64) -> Value {
        json!({"text": text, "x": x, "y": y, "width": width, "height": height})
    }

    /// A page rotated 90 degrees that holds the same word twice.
    fn rotated_page() -> PageGeometry {
        PageGeometry::from_json(
            1,
            &json!({
                "rotate": 90,
                "width": 200.0,
                "height": 120.0,
                "items": [
                    item("signal ", 20.0, 80.0, 40.0, 12.0),
                    item("signal ", 20.0, 40.0, 40.0, 12.0),
                ]
            }),
        )
        .unwrap()
    }

    #[test]
    fn a_rotated_page_swaps_its_visible_size() {
        let page = rotated_page();
        let (w, h) = visible_size(page.width, page.height, page.rotate);
        assert_eq!((w, h), (120.0, 200.0));
    }

    #[test]
    fn each_occurrence_gets_its_own_box() {
        let page = rotated_page();
        let first = page.locate("signal", 0).unwrap();
        let second = page.locate("signal", 1).unwrap();
        assert_eq!(first.page, 1);
        assert_eq!(first.occurrence, 0);
        assert_eq!(second.occurrence, 1);
        // Same word, different place on the page.
        assert_ne!(first, second);
        // A 90 degree rotation maps user-space y onto visible x, so the word
        // placed lower on the unrotated page lands further left once shown.
        assert!(second.x < first.x, "rotation must turn the vertical gap into a horizontal one");
        // Both keep the same vertical band, because user-space x is unchanged.
        assert!((first.y - second.y).abs() < 1e-9);
    }

    #[test]
    fn a_third_occurrence_does_not_exist() {
        assert!(rotated_page().locate("signal", 2).is_err());
        assert!(rotated_page().locate("absent", 0).is_err());
    }

    #[test]
    fn unicode_occurrence_uses_the_boxes_of_its_own_glyphs() {
        let page = PageGeometry::from_json(
            1,
            &json!({"rotate": 0, "width": 200.0, "height": 100.0, "items": [
                item("引言🧪", 12.0, 80.0, 40.0, 8.0),
                item("测值", 12.0, 60.0, 16.0, 8.0),
                item("测", 80.0, 40.0, 8.0, 8.0),
                item("值", 88.0, 40.0, 8.0, 8.0),
            ]}),
        )
        .unwrap();
        let first = page.locate("测值", 0).unwrap();
        let second = page.locate("测值", 1).unwrap();
        assert!((first.x - 0.06).abs() < 1e-9);
        assert!((second.x - 0.40).abs() < 1e-9);
        assert!((second.y - 0.52).abs() < 1e-9);
        assert!((second.width - 0.08).abs() < 1e-9);
    }

    #[test]
    fn the_box_is_normalized_so_scaling_cannot_move_it() {
        let page = rotated_page();
        let anchor = page.locate("signal", 1).unwrap();
        // Normalized space means the numbers are already scale independent; a
        // renderer multiplies by whatever size it drew the page at.
        for value in [anchor.x, anchor.y, anchor.width, anchor.height] {
            assert!(value > 0.0 && value < 1.0, "out of normalized range: {value}");
        }
        let scaled_width = 120.0 * 3.0;
        let scaled_height = 200.0 * 3.0;
        assert_eq!(anchor.x * scaled_width, anchor.x * scaled_width);
        assert!((anchor.width * scaled_width) > 0.0);
        assert!((anchor.height * scaled_height) > 0.0);
    }

    #[test]
    fn an_unrotated_page_maps_bottom_left_to_bottom_left() {
        let page = PageGeometry::from_json(
            3,
            &json!({"rotate": 0, "width": 100.0, "height": 50.0,
                    "items": [item("word", 10.0, 30.0, 20.0, 10.0)]}),
        )
        .unwrap();
        let anchor = page.locate("word", 0).unwrap();
        assert_eq!(anchor.page, 3);
        // x=10 of 100; the top of the glyph is at y=40 from the bottom, so the
        // screen y of its top edge is 50-40=10 of 50.
        assert!((anchor.x - 0.10).abs() < 1e-9);
        assert!((anchor.y - 0.20).abs() < 1e-9);
    }

    #[test]
    fn a_rotation_other_than_a_quarter_turn_is_treated_as_none() {
        assert_eq!(normalized_rotate(90), 90);
        assert_eq!(normalized_rotate(-90), 270);
        assert_eq!(normalized_rotate(450), 90);
        assert_eq!(normalized_rotate(45), 0);
    }

    #[test]
    fn an_empty_or_overlong_phrase_is_refused() {
        let page = rotated_page();
        assert!(page.locate("   ", 0).is_err());
        assert!(page.locate(&"x".repeat(201), 0).is_err());
    }

    fn boxed(text: &str, x: f64, y: f64, width: f64, height: f64) -> Value {
        item(text, x, y, width, height)
    }

    /// A full-width title, two columns and a full-width summary under them.
    /// Room above both columns and under them is what a naive sweep gets wrong.
    fn two_column_page() -> PageGeometry {
        PageGeometry::from_json(
            4,
            &json!({
                "rotate": 0,
                "width": 612.0,
                "height": 792.0,
                "items": [
                    boxed("TWO COLUMN STUDY OF BLOCK READING ORDER", 72.0, 720.0, 464.0, 18.0),
                    boxed("Left column first line.", 72.0, 660.0, 132.0, 12.0),
                    boxed("Left column second line.", 72.0, 640.0, 142.0, 12.0),
                    boxed("Right column first line.", 400.0, 660.0, 140.0, 12.0),
                    boxed("Right column second line.", 400.0, 640.0, 150.0, 12.0),
                    boxed("SUMMARY: both columns end with one shared paragraph line.", 72.0, 560.0, 366.0, 12.0),
                ]
            }),
        )
        .unwrap()
    }

    #[test]
    fn a_two_column_page_is_read_band_by_band() {
        let blocks = two_column_page().blocks();
        assert_eq!(
            blocks.iter().map(|block| block.text.as_str()).collect::<Vec<_>>(),
            vec![
                "TWO COLUMN STUDY OF BLOCK READING ORDER",
                "Left column first line. Left column second line.",
                "Right column first line. Right column second line.",
                "SUMMARY: both columns end with one shared paragraph line.",
            ],
            "a left-then-right sweep puts the summary before the right column, and a single \
             y-sorted sweep interleaves the columns"
        );
        assert_eq!(
            blocks.iter().map(|block| block.ordinal).collect::<Vec<_>>(),
            vec![0, 1, 2, 3]
        );
        assert_eq!(
            blocks.iter().map(|block| block.kind).collect::<Vec<_>>(),
            vec![BlockKind::Title, BlockKind::Paragraph, BlockKind::Paragraph, BlockKind::Paragraph]
        );
        assert_eq!(
            blocks.iter().map(|block| block.line_count).collect::<Vec<_>>(),
            vec![1, 2, 2, 1]
        );
        assert_eq!(
            blocks
                .iter()
                .map(|block| (block.column, block.column_index))
                .collect::<Vec<_>>(),
            vec![(0, -1), (1, 0), (1, 1), (0, -1)],
            "the column split has to be visible in the result, not implied by the text"
        );
        assert_eq!(blocks[0].page, 4);
        let (heading, left, right, summary) = (&blocks[0], &blocks[1], &blocks[2], &blocks[3]);
        assert!(heading.y < left.y && heading.y < right.y);
        assert!(summary.y > left.y && summary.y > right.y);
        assert!(left.x < right.x);
        // The summary is one block spanning past the right column's left edge:
        // it was neither cut in half nor folded into a column.
        assert!(summary.x + summary.width > right.x);
        assert!(left.width < right.x - left.x);
    }

    #[test]
    fn a_two_column_block_keeps_the_page_normalized() {
        let (width, height) = (612.0, 792.0);
        let blocks = two_column_page().blocks();
        for block in &blocks {
            for value in [block.x, block.y, block.width, block.height] {
                assert!(
                    value > 0.0 && value < 1.0,
                    "a block box must be a fraction of the page: {value}"
                );
            }
            assert!(block.x + block.width <= 1.0 && block.y + block.height <= 1.0);
        }
        // Same space as `AnchorBox`: 72/612 across, and the title's top edge is
        // 792 - (720 + 18) down from the top of the visible page.
        assert!((blocks[0].x - 72.0 / width).abs() < 1e-9);
        assert!((blocks[0].y - 54.0 / height).abs() < 1e-9);
        assert!((blocks[3].y - 220.0 / height).abs() < 1e-9);
    }

    #[test]
    fn a_rotated_page_places_blocks_in_the_visible_frame() {
        // A 90 degree page is shown `height` wide and `width` tall, so the boxes
        // have to be mapped and normalized against the swapped size. Grouping
        // still assumes horizontal text, so on this page the two runs are seen
        // as side-by-side strips in the visible frame, left to right.
        let page = PageGeometry::from_json(
            2,
            &json!({
                "rotate": 90,
                "width": 200.0,
                "height": 120.0,
                "items": [
                    boxed("first", 20.0, 80.0, 40.0, 12.0),
                    boxed("second", 20.0, 40.0, 40.0, 12.0),
                ]
            }),
        )
        .unwrap();
        let blocks = page.blocks();
        assert_eq!(
            blocks.iter().map(|block| block.text.as_str()).collect::<Vec<_>>(),
            vec!["second", "first"],
            "in the visible frame the run with the larger user-space y sits further right"
        );
        // Both boxes: y 20..60 on a 200pt tall visible page, either x 40..52 or
        // x 80..92 on a 120pt wide one.
        assert!((blocks[0].x - 40.0 / 120.0).abs() < 1e-9);
        assert!((blocks[1].x - 80.0 / 120.0).abs() < 1e-9);
        for block in &blocks {
            assert!((block.y - 20.0 / 200.0).abs() < 1e-9);
            assert!((block.width - 12.0 / 120.0).abs() < 1e-9);
            assert!((block.height - 40.0 / 200.0).abs() < 1e-9);
        }
    }

    #[test]
    fn a_heading_a_list_item_and_a_paragraph_are_told_apart() {
        // The paragraph starts one blank-line below the list item; a line right
        // under a marked line is treated as the continuation of that item.
        let page = PageGeometry::from_json(
            1,
            &json!({
                "rotate": 0,
                "width": 612.0,
                "height": 792.0,
                "items": [
                    boxed("Introduction", 72.0, 720.0, 100.0, 18.0),
                    boxed("1. First finding", 72.0, 700.0, 100.0, 12.0),
                    boxed("The body continues here.", 72.0, 660.0, 200.0, 12.0),
                    boxed("And the paragraph ends.", 72.0, 640.0, 200.0, 12.0),
                ]
            }),
        )
        .unwrap();
        let blocks = page.blocks();
        assert_eq!(
            blocks.iter().map(|block| block.kind).collect::<Vec<_>>(),
            vec![BlockKind::Title, BlockKind::ListItem, BlockKind::Paragraph]
        );
        assert_eq!(
            blocks.iter().map(|block| block.line_count).collect::<Vec<_>>(),
            vec![1, 1, 2]
        );
        assert_eq!(blocks[2].text, "The body continues here. And the paragraph ends.");
    }

    #[test]
    fn a_lone_page_number_is_not_a_column() {
        let page = PageGeometry::from_json(
            1,
            &json!({
                "rotate": 0,
                "width": 612.0,
                "height": 792.0,
                "items": [
                    boxed("A single column of prose", 72.0, 720.0, 300.0, 12.0),
                    boxed("continues on the next line.", 72.0, 700.0, 280.0, 12.0),
                    boxed("7", 560.0, 30.0, 6.0, 12.0),
                ]
            }),
        )
        .unwrap();
        let blocks = page.blocks();
        assert!(
            blocks.iter().all(|block| block.column == 0 && block.column_index == -1),
            "a page number alone on the right must not be modelled as a column"
        );
        assert_eq!(
            blocks.iter().map(|block| block.text.as_str()).collect::<Vec<_>>(),
            vec![
                "A single column of prose continues on the next line.",
                "7",
            ]
        );
    }

    #[test]
    fn an_indented_first_line_stays_in_its_paragraph() {
        // Books indent the first line of a paragraph by an em or two. That must
        // not split the paragraph into a one line block plus the rest.
        let page = PageGeometry::from_json(
            1,
            &json!({
                "rotate": 0,
                "width": 612.0,
                "height": 792.0,
                "items": [
                    boxed("The indented first line of a paragraph", 96.0, 700.0, 240.0, 12.0),
                    boxed("continues flush with the left margin, and", 72.0, 680.0, 260.0, 12.0),
                    boxed("ends on this third line.", 72.0, 660.0, 160.0, 12.0),
                ]
            }),
        )
        .unwrap();
        let blocks = page.blocks();
        assert_eq!(blocks.len(), 1, "an indent is not a paragraph break: {:?}",
            blocks.iter().map(|block| block.text.as_str()).collect::<Vec<_>>());
        assert_eq!(blocks[0].line_count, 3);
        assert_eq!(blocks[0].text, "The indented first line of a paragraph continues flush with the left margin, and ends on this third line.");
    }

    #[test]
    fn a_page_without_glyph_boxes_has_no_blocks() {
        let empty = PageGeometry::from_json(
            1,
            &json!({"rotate": 0, "width": 612.0, "height": 792.0, "items": []}),
        )
        .unwrap();
        assert!(empty.blocks().is_empty());
        // Whitespace carries no ink and must not become an empty block.
        let blank = PageGeometry::from_json(
            2,
            &json!({"rotate": 0, "width": 612.0, "height": 792.0,
                    "items": [boxed("   ", 72.0, 700.0, 20.0, 12.0)]}),
        )
        .unwrap();
        assert!(blank.blocks().is_empty());
        // A page whose size cannot be read is refused rather than guessed at.
        assert!(page_blocks(3, &json!({"width": 0.0, "height": 0.0})).is_err());
    }
}
