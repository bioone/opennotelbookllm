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
    assert!(page_blocks(3, &json!({"width": 0.0, "height": 0.0}), None).is_err());
}
