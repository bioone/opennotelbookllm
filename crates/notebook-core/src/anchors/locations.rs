use super::PageGeometry;

/// PDF.js joins successive runs with spaces/newlines in *stream* order.
/// Associate them with Unicode scalar offsets before the layout pass reorders
/// columns. Never search ahead after a mismatch: a later duplicate may belong
/// to another column or to a scanned image on the same page.
pub(super) fn map_text(grid: &mut PageGeometry, text: &str) {
    let mut remaining = text;
    let mut cursor = 0;
    for item in &mut grid.items {
        let ink = item.text.trim();
        if ink.is_empty() {
            continue;
        }
        let rest = remaining.trim_start();
        let Some(after) = rest.strip_prefix(ink) else {
            return;
        };
        cursor += remaining[..remaining.len() - rest.len()].chars().count();
        let end = cursor + ink.chars().count();
        item.text_range = Some([cursor, end]);
        remaining = after;
        cursor = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn offsets_are_unicode_and_mismatch_does_not_borrow_a_later_duplicate() {
        let mut page = PageGeometry::from_json(
            1,
            &json!({
                "width": 600, "height": 800, "items": [
                    {"text":"实验🧪","x":20,"y":700,"width":32,"height":12},
                    {"text":"42 ms","x":20,"y":620,"width":32,"height":12},
                    {"text":"42 ms","x":20,"y":540,"width":32,"height":12}
                ]
            }),
        )
        .unwrap();
        map_text(&mut page, "实验🧪\n42 ms\nOCR 42 ms");
        assert_eq!(page.items[0].text_range, Some([0, 3]));
        assert_eq!(page.items[1].text_range, Some([4, 9]));
        assert_eq!(page.items[2].text_range, None);
    }
}
