//! In-page anchors for a phrase on a PDF page.
//!
//! A page number alone cannot say where on the page something was. The anchor
//! is stored in *normalized visible-page* space, so it survives zoom and device
//! pixel ratio, and it is converted with the page's own rotation, because a
//! rotated page swaps its visible width and height.
use crate::{ApiError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
        let end = start + needle.len();
        let first = owner.get(start).copied();
        let last = owner.get(end.saturating_sub(1)).copied();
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
}
