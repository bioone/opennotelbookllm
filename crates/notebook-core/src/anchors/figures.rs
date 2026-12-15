//! Figure and table references resolved against one page's text layer.
//!
//! A number alone is not a locator: two files can both say "图 2", one file can
//! describe a group ("图 2a/2b") whose panels share a single caption, and a
//! reference can name a panel that no block places. This module only reads the
//! blocks the layout pass already derived, so it can place a caption, the union
//! of a group's caption parts, or the whole page — and nothing else. A missing
//! number is reported as missing, never borrowed from another source.
use super::{Block, BlockKind};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FigureKind {
    Figure,
    Table,
}

impl FigureKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Figure => "figure",
            Self::Table => "table",
        }
    }

    fn label_prefix(self) -> &'static str {
        match self {
            Self::Figure => "图",
            Self::Table => "表",
        }
    }
}

/// One figure or table reference found in text.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Reference {
    pub(crate) kind: FigureKind,
    pub(crate) number: String,
    pub(crate) panel: Option<String>,
}

impl Reference {
    pub(crate) fn label(&self) -> String {
        match &self.panel {
            Some(panel) => format!("{}{}{}", self.kind.label_prefix(), self.number, panel),
            None => format!("{}{}", self.kind.label_prefix(), self.number),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Status {
    Caption,
    Panel,
    Group,
    WholePage,
    NotFound,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Caption => "caption",
            Self::Panel => "panel",
            Self::Group => "group",
            Self::WholePage => "whole_page",
            Self::NotFound => "not_found",
        }
    }

    fn scope(self) -> Option<&'static str> {
        match self {
            Self::Caption => Some("caption"),
            Self::Panel => Some("panel"),
            Self::Group => Some("group"),
            Self::WholePage => Some("whole_page"),
            Self::NotFound => None,
        }
    }
}

/// A box in normalized visible-page space, the same space `Block` uses.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Region {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[derive(Debug, Clone)]
pub(crate) struct Resolution {
    pub(crate) reference: Reference,
    pub(crate) status: Status,
    pub(crate) page: Option<i64>,
    pub(crate) region: Option<Region>,
    pub(crate) label: String,
    pub(crate) reason: Option<String>,
    pub(crate) unit: Option<String>,
    pub(crate) footnotes: Vec<String>,
}

/// The shared head of a caption and of a reference in running text: a figure or
/// table word, a number, and an optional trailing panel letter.
fn head_pattern() -> &'static str {
    r"((?:fig(?:ure)?|table|tab)(?:\.\s*|\s+)|(?:附图|附表|图|表)\s*)([A-Z]?\d+(?:[.\-]\d+)*|[一二三四五六七八九十百]+)([a-z])?"
}

/// A whole line that introduces a numbered figure or table. The trailing
/// delimiter is what keeps "Figure out the difference." out.
static CAPTION_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)^{}(?:[.:：、．\s\-]|$)", head_pattern())).expect("caption head")
});

/// The same head anywhere in running text, for "如图 2 所示".
static REFERENCE_SCAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?i){}", head_pattern())).expect("figure reference"));

/// The tail of a line that makes a numbered head a reference, not a caption:
/// "Figure 4 shows the calibration." is prose, not a caption.
static REFERENCE_TAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:(?:shows?|lists?|illustrates?|describes?|depicts?|presents?|contains?|is|was|provides?|summarizes?)\b|显示|展示|表明|给出|列出|说明|为|中|所示)",
    )
    .expect("reference tail")
});

fn kind_of(prefix: &str) -> FigureKind {
    let lower = prefix.to_lowercase();
    if lower.contains("tab") || prefix.contains('表') {
        FigureKind::Table
    } else {
        FigureKind::Figure
    }
}

/// A panel word that stands on its own after the number: "图 2 左：…". It has to
/// be followed by a delimiter, or "图 2 上下两组" would read "上" as a panel.
fn chinese_panel(rest: &str) -> Option<String> {
    for word in ["左上", "右上", "左下", "右下", "左半", "右半", "左", "右", "上", "下"] {
        if let Some(after) = rest.strip_prefix(word)
            && (after.is_empty()
                || after.starts_with([
                    '：', ':', '、', '，', ',', '。', '.', '；', ';', '（', '(', '）', ')', ' ', '\n', '\t', '/',
                ]))
        {
            return Some(word.to_owned());
        }
    }
    None
}

/// The key of a caption line: which kind, which number and, when the line names
/// one panel, which panel. A group caption ("图 2a、2b：…") carries a letter too,
/// so callers have to check [`group_caption`] before treating it as one panel.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct CaptionHead {
    pub(super) kind: FigureKind,
    pub(super) number: String,
    pub(super) panel: Option<String>,
}

pub(super) fn caption_head(text: &str) -> Option<CaptionHead> {
    let text = text.trim();
    let matched = CAPTION_KEY.captures(text)?;
    let whole = matched.get(0)?;
    // The rest of the line decides whether this is a caption at all.
    if REFERENCE_TAIL.is_match(text[whole.end()..].trim_start()) {
        return None;
    }
    let number = matched.get(2)?.as_str().to_owned();
    let panel = matched
        .get(3)
        .map(|letter| letter.as_str().to_lowercase())
        .or_else(|| chinese_panel(text[whole.end()..].trim_start()));
    Some(CaptionHead { kind: kind_of(matched.get(1)?.as_str()), number, panel })
}

/// The figure or table named by running text. A bare "图 2" is the whole figure,
/// so it is preferred over a panel mention when the text names both; otherwise
/// the first mention is used.
pub(crate) fn parse_reference(text: &str) -> Option<Reference> {
    let mut first: Option<Reference> = None;
    let mut bare: Option<Reference> = None;
    for matched in REFERENCE_SCAN.captures_iter(text) {
        let Some(whole) = matched.get(0) else { continue };
        let Some(number) = matched.get(2) else { continue };
        let panel = matched
            .get(3)
            .map(|letter| letter.as_str().to_lowercase())
            .or_else(|| chinese_panel(text[whole.end()..].trim_start()));
        let reference = Reference { kind: kind_of(matched.get(1)?.as_str()), number: number.as_str().to_owned(), panel };
        if reference.panel.is_none() {
            bare = Some(reference);
            break;
        }
        first.get_or_insert(reference);
    }
    bare.or(first)
}

/// Every panel token a caption's own text mentions for that number. A trailing
/// letter is the panel; Chinese orientation words count only when no letter is
/// present, because "图 2a 左" says panel a sits on the left rather than naming
/// two panels.
fn mentioned_panels(text: &str, number: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut panels = Vec::new();
    for letter in b'a'..=b'z' {
        let letter = char::from(letter);
        let tight = format!("{number}{letter}");
        let paren = [format!("({letter})"), format!("（{letter}）")];
        if lower.contains(&tight) || paren.iter().any(|form| lower.contains(form)) {
            panels.push(letter.to_string());
        }
    }
    if panels.is_empty() {
        for word in ["左上", "右上", "左下", "右下", "左半", "右半", "左", "右", "上", "下"] {
            if text.contains(word) {
                panels.push(word.to_owned());
            }
        }
    }
    panels
}

fn mentions_panel(text: &str, number: &str, panel: &str) -> bool {
    mentioned_panels(text, number).iter().any(|found| found == panel)
}

fn group_caption(text: &str, number: &str) -> bool {
    mentioned_panels(text, number).len() >= 2
}

fn region_of(block: &Block) -> Region {
    Region { x: block.x, y: block.y, width: block.width, height: block.height }
}

fn covering(regions: &[Region]) -> Region {
    let mut left = f64::MAX;
    let mut top = f64::MAX;
    let mut right = f64::MIN;
    let mut bottom = f64::MIN;
    for region in regions {
        left = left.min(region.x);
        top = top.min(region.y);
        right = right.max(region.x + region.width);
        bottom = bottom.max(region.y + region.height);
    }
    Region { x: left, y: top, width: right - left, height: bottom - top }
}

fn not_found(reference: &Reference, page: Option<i64>, reason: &str) -> Resolution {
    Resolution {
        reference: reference.clone(),
        status: Status::NotFound,
        page,
        region: None,
        label: reference.label(),
        reason: Some(reason.to_owned()),
        unit: None,
        footnotes: Vec::new(),
    }
}

/// One caption block, plus the table's own context when it is a table.
fn exact(blocks: &[Block], reference: &Reference, index: usize, status: Status, page: i64) -> Resolution {
    let mut region = region_of(&blocks[index]);
    let mut unit = None;
    let mut footnotes = Vec::new();
    if reference.kind == FigureKind::Table {
        let context = table_context(blocks, index);
        unit = context.unit;
        footnotes = context.footnotes;
        // The table's own region is its caption plus the rows that follow it,
        // continuously and in reading order.
        for next in index + 1..blocks.len() {
            if blocks[next].page != page
                || blocks[next].kind != BlockKind::TableRow
                || blocks[next].ordinal != blocks[next - 1].ordinal + 1
            {
                break;
            }
            region = covering(&[region, region_of(&blocks[next])]);
        }
    }
    Resolution {
        reference: reference.clone(),
        status,
        page: Some(page),
        region: Some(region),
        label: reference.label(),
        reason: None,
        unit,
        footnotes,
    }
}

/// A table's header unit and the footnotes that qualify it. The unit is read
/// from the caption's own declaration; a footnote is a following block that
/// starts with a footnote marker, so nothing is invented when there is none.
pub(crate) struct TableContext {
    pub(crate) unit: Option<String>,
    pub(crate) footnotes: Vec<String>,
}

static UNIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:单位|unit)\s*[:：]?\s*([^\s，,。;；：:()（）\[\]【】]+)").expect("unit declaration")
});

pub(super) fn table_context(blocks: &[Block], caption: usize) -> TableContext {
    let text = &blocks[caption].text;
    let unit = UNIT.captures(text).map(|found| found[1].to_owned());
    let page = blocks[caption].page;
    let mut footnotes = Vec::new();
    for block in blocks.iter().skip(caption + 1).take(8) {
        if block.page != page {
            break;
        }
        let body = block.text.trim();
        if body.starts_with(['*', '†', '‡'])
            || body.starts_with("注：")
            || body.starts_with("注:")
            || body.starts_with("说明：")
            || body.starts_with("Note:")
        {
            footnotes.push(body.to_owned());
        } else if block.kind == BlockKind::TableRow {
            continue;
        } else {
            break;
        }
    }
    TableContext { unit, footnotes }
}

/// Place one reference on its own page. The block list is the one the pinned
/// parse produced, so a number that is not there cannot borrow a caption from
/// anywhere else.
pub(crate) fn resolve(blocks: &[Block], reference: &Reference) -> Resolution {
    let candidates: Vec<(usize, CaptionHead)> = blocks
        .iter()
        .enumerate()
        .filter_map(|(index, block)| {
            if block.kind != BlockKind::Caption {
                return None;
            }
            caption_head(&block.text).map(|head| (index, head))
        })
        .filter(|(_, head)| head.kind == reference.kind && head.number == reference.number)
        .collect();
    if candidates.is_empty() {
        return not_found(reference, blocks.first().map(|block| block.page), "当前解析版本没有找到这个编号的图/表");
    }
    let page = blocks[candidates[0].0].page;
    if let Some(panel) = &reference.panel {
        // A caption that really names this one panel, and is not a group
        // caption, owns this panel's box.
        if let Some((index, _)) = candidates.iter().find(|(index, head)| {
            head.panel.as_deref() == Some(panel.as_str())
                && !group_caption(&blocks[*index].text, &reference.number)
        }) {
            return exact(blocks, reference, *index, Status::Panel, page);
        }
        // The number exists and something really mentions the panel, but only
        // inside a group caption: there is no box for the sub-panel, so the
        // whole page is returned with a label instead of a guessed sub-box.
        let in_group = candidates.iter().any(|(index, head)| {
            mentions_panel(&blocks[*index].text, &reference.number, panel)
                && (head.panel.is_none() || group_caption(&blocks[*index].text, &reference.number))
        });
        if in_group {
            return Resolution {
                reference: reference.clone(),
                status: Status::WholePage,
                page: Some(page),
                region: Some(Region { x: 0.0, y: 0.0, width: 1.0, height: 1.0 }),
                label: format!("{}（该版本只有整组说明，无法给出子图框，显示整页）", reference.label()),
                reason: Some("子图框无法从现有字形唯一定位".to_owned()),
                unit: None,
                footnotes: Vec::new(),
            };
        }
        return not_found(reference, Some(page), "当前解析版本没有这个子图");
    }
    if candidates.len() == 1 {
        return exact(blocks, reference, candidates[0].0, Status::Caption, page);
    }
    // Several captions share the number: the group's own region is the union of
    // the parts on the page the reference was read against.
    let on_page: Vec<Region> = candidates
        .iter()
        .filter(|(index, _)| blocks[*index].page == page)
        .map(|(index, _)| region_of(&blocks[*index]))
        .collect();
    let panels: Vec<String> = candidates.iter().filter_map(|(_, head)| head.panel.as_deref()).map(str::to_owned).collect();
    let label = if panels.is_empty() {
        format!("{}（图组）", reference.label())
    } else {
        let named = panels.iter().map(|panel| format!("{}{panel}", reference.number)).collect::<Vec<_>>().join("、");
        format!("{}（图组：{named}）", reference.label())
    };
    Resolution {
        reference: reference.clone(),
        status: Status::Group,
        page: Some(page),
        region: Some(covering(&on_page)),
        label,
        reason: Some("该引用是一个图组，返回的是整组区域".to_owned()),
        unit: None,
        footnotes: Vec::new(),
    }
}

pub(crate) fn json(resolution: &Resolution) -> Value {
    json!({
        "kind": resolution.reference.kind.as_str(),
        "number": resolution.reference.number,
        "panel": resolution.reference.panel,
        "status": resolution.status.as_str(),
        "scope": resolution.status.scope(),
        "page": resolution.page,
        "box": resolution.region.map(|region| json!({
            "x": region.x, "y": region.y, "width": region.width, "height": region.height,
        })),
        "label": resolution.label,
        "unit": resolution.unit,
        "footnotes": resolution.footnotes,
        "reason": resolution.reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::anchors::PageGeometry;
    use serde_json::json;

    fn blocks(items: &[(&str, f64, f64)]) -> Vec<Block> {
        let geometry = json!({
            "rotate": 0, "width": 300.0, "height": 300.0,
            "items": items.iter().map(|(text, x, y)| json!({
                "text": text, "x": x, "y": y, "width": 120.0, "height": 10.0,
            })).collect::<Vec<_>>(),
        });
        PageGeometry::from_json(1, &geometry).unwrap().blocks()
    }

    #[test]
    fn a_bare_number_is_preferred_over_a_panel_mention() {
        let reference = parse_reference("如图 2 所示，图 2b 是局部放大。").unwrap();
        assert_eq!(reference.kind, FigureKind::Figure);
        assert_eq!(reference.number, "2");
        assert_eq!(reference.panel, None);
        let panel = parse_reference("见图 2b、图 2c 的对照。").unwrap();
        assert_eq!(panel.panel.as_deref(), Some("b"));
    }

    #[test]
    fn prose_that_mentions_a_figure_is_not_a_caption() {
        assert!(caption_head("Figure 4 shows the calibration.").is_none());
        assert!(caption_head("图 4 显示测量结果。").is_none());
        assert!(caption_head("图 2.1：校验").is_some());
        assert!(caption_head("Table 2: Results").is_some());
        assert!(caption_head("表三 测量结果").is_some());
    }

    #[test]
    fn a_group_caption_resolves_to_its_own_union_and_a_panel_inside_it_to_the_whole_page() {
        let page = blocks(&[
            ("图 2：左右两组对照。", 20.0, 260.0),
            ("图 2a 左：样本 A。", 20.0, 200.0),
            ("图 2b 右：样本 B。", 20.0, 140.0),
        ]);
        let group = resolve(&page, &parse_reference("图 2 的结果").unwrap());
        assert_eq!(group.status, Status::Group);
        let expected = covering(&[region_of(&page[0]), region_of(&page[1]), region_of(&page[2])]);
        assert_eq!(group.region, Some(expected));

        let panel = resolve(&page, &parse_reference("图 2a 左组").unwrap());
        assert_eq!(panel.status, Status::Panel);
        assert_eq!(panel.region, Some(region_of(&page[1])));

        let single = blocks(&[("图 2a、2b：左右两组对照。", 20.0, 200.0)]);
        let whole = resolve(&single, &parse_reference("图 2a 左组").unwrap());
        assert_eq!(whole.status, Status::WholePage);
        assert_eq!(whole.region, Some(Region { x: 0.0, y: 0.0, width: 1.0, height: 1.0 }));
        assert!(whole.label.contains("2a") && whole.label.contains("整页"));
    }

    #[test]
    fn a_missing_number_is_missing_and_a_table_carries_its_unit_and_footnote() {
        let page = blocks(&[
            ("表 2 干燥组测量值（单位：ms）", 20.0, 260.0),
            ("A | 干燥 | 42", 20.0, 200.0),
            ("B | 干燥 | 9", 20.0, 180.0),
            ("* 干燥条件：25 °C，n=3。", 20.0, 120.0),
        ]);
        let table = resolve(&page, &parse_reference("表 2 的结果").unwrap());
        assert_eq!(table.status, Status::Caption);
        assert_eq!(table.unit.as_deref(), Some("ms"));
        assert_eq!(table.footnotes, vec!["* 干燥条件：25 °C，n=3。".to_owned()]);
        assert!(table.region.unwrap().height > 10.0 / 300.0, "the table region includes its rows");

        let missing = resolve(&page, &parse_reference("图 7 与表 7").unwrap());
        assert_eq!(missing.status, Status::NotFound);
        assert_eq!(missing.region, None);
    }
}
