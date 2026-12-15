//! Registered unit rules and the narrow original-text scanner for R3-T15.
//!
//! The comparison entry may only report conversions it can compute itself, so
//! exactly two pairs are registered — millimolar↔micromolar and
//! seconds↔milliseconds, both ×1000 — each with one canonical unit. The
//! scanner reads an explicit number followed by an ASCII unit token; a bare
//! number, a label, a date or a list index never becomes a measurement.
use regex::Regex;
use std::sync::LazyLock;

/// One measurement read from a source page or cell: the value, its unit and
/// its character span inside the text it came from.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Measurement {
    pub(crate) value: f64,
    pub(crate) unit: String,
    pub(crate) start: usize,
    pub(crate) end: usize,
}

/// A registered unit and the conversion into its pair's canonical unit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct UnitRule {
    pub(crate) dimension: &'static str,
    pub(crate) canonical: &'static str,
    /// Multiplier from this unit to `canonical`.
    pub(crate) factor: f64,
}

/// The only conversions this entry trusts: two controlled pairs, both ×1000.
pub(crate) fn registered(unit: &str) -> Option<UnitRule> {
    let rule = |dimension, canonical, factor| UnitRule { dimension, canonical, factor };
    Some(match unit {
        "ms" | "msec" => rule("time", "ms", 1.0),
        "s" | "sec" => rule("time", "ms", 1000.0),
        "mM" => rule("molarity", "µM", 1000.0),
        "µM" | "μM" | "uM" => rule("molarity", "µM", 1.0),
        _ => return None,
    })
}

static MEASURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?P<n>[+±−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+))[\x20\t\u{00a0}\u{202f}]*(?P<u>[A-Za-zµμ]+)",
    )
    .expect("explicit number and ascii unit")
});

static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[+±−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)")
        .expect("leading number")
});

fn number(raw: &str) -> Option<f64> {
    let cleaned: String = raw
        .chars()
        .filter_map(|c| match c {
            ',' | '±' | '+' => None,
            '−' => Some('-'),
            other => Some(other),
        })
        .collect();
    cleaned.parse().ok()
}

/// The numeric value at the start of a table cell's saved text, ignoring a
/// trailing unit that the cell may have embedded in the same string.
pub(crate) fn number_prefix(raw: &str) -> Option<f64> {
    number_prefix_span(raw).map(|(value, _, _)| value)
}

/// The value and character span of the leading number in a table cell's text.
pub(crate) fn number_prefix_span(raw: &str) -> Option<(f64, usize, usize)> {
    let trimmed = raw.trim_start();
    let leading = raw.chars().count() - trimmed.chars().count();
    let matched = NUMBER.find(trimmed)?;
    let value = number(matched.as_str())?;
    let start = leading + trimmed[..matched.start()].chars().count();
    let end = leading + trimmed[..matched.end()].chars().count();
    Some((value, start, end))
}

/// A non-point numeric structure the scanner recognizes around a measurement.
/// The comparison entry must never read one of these as a single observed
/// value: the structure is reported whole so the reader can confirm it against
/// the original.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum StructureKind {
    /// `mean ± error` or the ASCII `+/-` spelling.
    Uncertainty,
    /// `low–high` (en dash, em dash, minus, tilde or `至`).
    Range,
    /// `<`, `>`, `≤`, `≥`, `≈` or a bare `~` approximation.
    Inequality,
    /// An exponent such as `10^3`.
    Exponent,
    /// A compound unit such as `ms/s` or `mg·kg`; the scanner may only consume
    /// the registered prefix, so a claim about the whole rate must not be read
    /// as the leading unit alone.
    CompoundUnit,
}

/// One whole structure found in the original text, with the character span it
/// occupies and its exact wording.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Structure {
    pub(crate) kind: StructureKind,
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) text: String,
}

fn space_like(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\u{00a0}' | '\u{202f}')
}

fn unit_char(c: char) -> bool {
    c.is_ascii_alphabetic() || c == 'µ' || c == 'μ'
}

fn significant_before(cs: &[char], index: usize) -> Option<(char, usize)> {
    let mut i = index;
    while i > 0 {
        i -= 1;
        if !space_like(cs[i]) {
            return Some((cs[i], i));
        }
    }
    None
}

fn significant_after(cs: &[char], index: usize) -> Option<(char, usize)> {
    let mut i = index;
    while i < cs.len() {
        if !space_like(cs[i]) {
            return Some((cs[i], i));
        }
        i += 1;
    }
    None
}

fn number_body(c: char) -> bool {
    c.is_ascii_digit() || c == '.' || c == ','
}

/// The start of the nearest number that ends at or before `index`, allowing one
/// unit token (`180 ms` before `±`) in between.
fn center_number_start(cs: &[char], index: usize) -> Option<usize> {
    let mut i = index;
    while i > 0 && space_like(cs[i - 1]) {
        i -= 1;
    }
    if i > 0 && unit_char(cs[i - 1]) {
        while i > 0 && unit_char(cs[i - 1]) {
            i -= 1;
        }
        while i > 0 && space_like(cs[i - 1]) {
            i -= 1;
        }
    }
    let end = i;
    while i > 0 && number_body(cs[i - 1]) {
        i -= 1;
    }
    (i < end).then_some(i)
}

/// The end (exclusive) of a number plus its optional following unit, starting
/// at the first number at or after `index`.
fn number_unit_end_after(cs: &[char], index: usize) -> Option<usize> {
    let mut i = index;
    while i < cs.len() && space_like(cs[i]) {
        i += 1;
    }
    let start = i;
    while i < cs.len() && number_body(cs[i]) {
        i += 1;
    }
    if i == start {
        return None;
    }
    let number_end = i;
    while i < cs.len() && space_like(cs[i]) {
        i += 1;
    }
    let unit_start = i;
    while i < cs.len() && unit_char(cs[i]) {
        i += 1;
    }
    Some(if i > unit_start { i } else { number_end })
}

/// A separator that can join two numbers into a range.
fn range_separator(c: char) -> bool {
    matches!(c, '–' | '—' | '−' | '~' | '～' | '至' | '-')
}

/// One of `≤` `≥` `≦` `≧` `≈` `<` `>`, or the second character of the ASCII
/// `<=` / `>=` spelling. Returns the operator's own index so the whole structure
/// can be reported from the operator.
fn inequality_operator(cs: &[char], index: usize) -> Option<usize> {
    let is_operator = |c: char| matches!(c, '<' | '>' | '≤' | '≥' | '≦' | '≧' | '≈');
    if is_operator(cs[index]) {
        return Some(index);
    }
    if cs[index] == '='
        && let Some((prev, at)) = significant_before(cs, index)
        && matches!(prev, '<' | '>')
    {
        return Some(at);
    }
    None
}

/// A separator that composes two unit tokens into a compound unit.
fn composition_separator(c: char) -> bool {
    matches!(c, '/' | '·' | '⋅' | '×' | '*')
}

/// The end of a compound unit (`ms/s`, `mg·kg`) starting at `at` when a unit
/// token follows a composition separator; `None` otherwise.
fn unit_after_separator(cs: &[char], at: usize) -> Option<usize> {
    if at >= cs.len() || !composition_separator(cs[at]) {
        return None;
    }
    let mut i = at + 1;
    while i < cs.len() && space_like(cs[i]) {
        i += 1;
    }
    let start = i;
    while i < cs.len() && unit_char(cs[i]) {
        i += 1;
    }
    (i > start).then_some(i)
}

/// The whole compound unit that begins at `from`, covering both the spelling
/// where the measurement already swallowed the first unit (`42 ms/s`) and the
/// spelling where only the number was measured and the unit follows (`42 ms/s`
/// read from a cell). `None` when no composition follows.
fn compound_unit_end(cs: &[char], from: usize) -> Option<usize> {
    if let Some(end) = unit_after_separator(cs, from) {
        return Some(end);
    }
    let mut i = from;
    while i < cs.len() && space_like(cs[i]) {
        i += 1;
    }
    let start = i;
    while i < cs.len() && unit_char(cs[i]) {
        i += 1;
    }
    if i > start {
        return unit_after_separator(cs, i);
    }
    None
}

/// `±`, `∓` or the ASCII `+/-` spelling.
fn uncertainty_sign(cs: &[char], index: usize) -> bool {
    match cs[index] {
        '±' | '∓' => true,
        '-' => {
            let Some((slash, slash_index)) = significant_before(cs, index) else {
                return false;
            };
            slash == '/'
                && significant_before(cs, slash_index).is_some_and(|(plus, _)| plus == '+')
        }
        _ => false,
    }
}

/// The whole non-point structure a point measurement belongs to, if any. The
/// point itself is still a valid number; the caller decides that a claim of a
/// single value cannot be verified against such a structure.
pub(crate) fn structure_at(text: &str, measurement: &Measurement) -> Option<Structure> {
    let cs: Vec<char> = text.chars().collect();
    if measurement.start >= measurement.end || measurement.end > cs.len() {
        return None;
    }
    let render = |start: usize, end: usize| cs[start..end].iter().collect::<String>();
    if let Some((_prev, at)) = significant_before(&cs, measurement.start)
        && let Some(operator) = inequality_operator(&cs, at)
    {
        return Some(Structure {
            kind: StructureKind::Inequality,
            start: operator,
            end: measurement.end,
            text: render(operator, measurement.end),
        });
    }
    if let Some((prev, at)) = significant_before(&cs, measurement.start) {
        if prev == '^' {
            let start = center_number_start(&cs, at).unwrap_or(at);
            return Some(Structure {
                kind: StructureKind::Exponent,
                start,
                end: measurement.end,
                text: render(start, measurement.end),
            });
        }
        if prev == '~' && center_number_start(&cs, at).is_none() {
            return Some(Structure {
                kind: StructureKind::Inequality,
                start: at,
                end: measurement.end,
                text: render(at, measurement.end),
            });
        }
        if uncertainty_sign(&cs, at) {
            let start = center_number_start(&cs, at).unwrap_or(at);
            return Some(Structure {
                kind: StructureKind::Uncertainty,
                start,
                end: measurement.end,
                text: render(start, measurement.end),
            });
        }
        if range_separator(prev)
            && let Some(start) = center_number_start(&cs, at)
        {
            return Some(Structure {
                kind: StructureKind::Range,
                start,
                end: measurement.end,
                text: render(start, measurement.end),
            });
        }
    }
    if let Some(end) = compound_unit_end(&cs, measurement.end) {
        return Some(Structure {
            kind: StructureKind::CompoundUnit,
            start: measurement.start,
            end,
            text: render(measurement.start, end),
        });
    }
    if let Some((next, at)) = significant_after(&cs, measurement.end) {
        if next == '±' || next == '∓' || (next == '+' && cs.get(at + 1) == Some(&'/')) {
            let end = number_unit_end_after(&cs, at + 1).unwrap_or(measurement.end);
            return Some(Structure {
                kind: StructureKind::Uncertainty,
                start: measurement.start,
                end,
                text: render(measurement.start, end),
            });
        }
        if range_separator(next)
            && let Some(end) = number_unit_end_after(&cs, at + 1)
        {
            return Some(Structure {
                kind: StructureKind::Range,
                start: measurement.start,
                end,
                text: render(measurement.start, end),
            });
        }
    }
    None
}

fn script_digit(c: char) -> bool {
    matches!(
        c,
        '⁰' | '¹' | '²' | '³' | '⁴' | '⁵' | '⁶' | '⁷' | '⁸' | '⁹' | '₀' | '₁' | '₂' | '₃' | '₄'
            | '₅' | '₆' | '₇' | '₈' | '₉'
    ) || ('\u{2070}'..='\u{209f}').contains(&c)
}

fn boundary_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == 'µ' || c == 'μ' || script_digit(c)
}

/// Whether `c` may continue a number/unit token. A character locator that cuts
/// a token leaves such a character on either side.
pub(crate) fn number_context_char(c: char) -> bool {
    // A sign that a locator leaves just outside its span belongs to the same
    // numeric token: a slice `[1,6)` of `-42 ms` must not read as `+42 ms`.
    c.is_ascii_digit()
        || matches!(c, '.' | ',' | '+' | '-' | '±' | '−')
        || boundary_char(c)
}

/// Every explicit number+unit pair whose span lies inside `within`, in text
/// order. `within` and the returned spans are character offsets.
pub(crate) fn find_all(text: &str, within: std::ops::Range<usize>) -> Vec<Measurement> {
    let mut found = Vec::new();
    for cap in MEASURE.captures_iter(text) {
        let span = cap.get(0).expect("entire measurement");
        let start = text[..span.start()].chars().count();
        let end = text[..span.end()].chars().count();
        if start < within.start || end > within.end {
            continue;
        }
        if text[..span.start()].chars().next_back().is_some_and(boundary_char)
            || text[span.end()..].chars().next().is_some_and(boundary_char)
        {
            continue;
        }
        let Some(value) = number(&cap["n"]) else { continue };
        found.push(Measurement {
            value,
            unit: cap["u"].to_owned(),
            start,
            end,
        });
    }
    found
}

/// The first explicit measurement inside `within`.
pub(crate) fn find(text: &str, within: std::ops::Range<usize>) -> Option<Measurement> {
    find_all(text, within).into_iter().next()
}

/// Slice a character range out of a text, refusing an out-of-bounds range.
pub(crate) fn slice_chars(text: &str, start: usize, end: usize) -> Option<&str> {
    if start > end || end > text.chars().count() {
        return None;
    }
    let byte = |char_index: usize| {
        if char_index == text.chars().count() {
            Some(text.len())
        } else {
            text.char_indices().nth(char_index).map(|(byte, _)| byte)
        }
    };
    Some(&text[byte(start)?..byte(end)?])
}

/// Decimal-safe equality for values that went through a registered rule.
pub(crate) fn close(a: f64, b: f64) -> bool {
    if a == b {
        return true;
    }
    let scale = a.abs().max(b.abs());
    (a - b).abs() <= scale * 1e-9
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_controlled_pairs_are_registered() {
        assert_eq!(registered("mM").map(|r| (r.canonical, r.factor)), Some(("µM", 1000.0)));
        assert_eq!(registered("µM").map(|r| (r.canonical, r.factor)), Some(("µM", 1.0)));
        assert_eq!(registered("s").map(|r| (r.canonical, r.factor)), Some(("ms", 1000.0)));
        assert_eq!(registered("ms").map(|r| (r.canonical, r.factor)), Some(("ms", 1.0)));
        for unregistered in ["M", "ns", "rpm", "Hz", "", "m"] {
            assert!(registered(unregistered).is_none(), "{unregistered} must stay unregistered");
        }
    }

    #[test]
    fn the_scanner_reads_an_explicit_number_and_ascii_unit() {
        let text = "常温条件，浓度为 42 mM。";
        let found = find(text, 0..text.chars().count()).expect("42 mM");
        assert_eq!(found.value, 42.0);
        assert_eq!(found.unit, "mM");
        assert_eq!(text.chars().nth(found.start), Some('4'));
        assert_eq!((found.start, found.end), (9, 14));

        let grouped = find("样本 42,000 µM", 0.."样本 42,000 µM".chars().count()).expect("grouped number");
        assert_eq!(grouped.value, 42000.0);
        assert_eq!(grouped.unit, "µM");
        assert!(find("浓度未测", 0.."浓度未测".chars().count()).is_none());
        assert!(find("编号 A42 mM", 0.."编号 A42 mM".chars().count()).is_none(), "an id suffix is not a measurement");
    }

    #[test]
    fn registered_rules_normalize_and_compare_their_pair() {
        let rule = registered("mM").expect("mM");
        let expected = 42.0 * rule.factor;
        assert_eq!(expected, 42000.0);
        assert!(close(expected, 42000.0));
        assert!(close(0.042 * 1000.0, 42.0), "floating point must not hide the same measurement");
        assert!(!close(9.0, expected), "9 µM is not 42,000 µM");
    }

    #[test]
    fn cell_text_numbers_ignore_a_trailing_unit() {
        assert_eq!(number_prefix("42"), Some(42.0));
        assert_eq!(number_prefix(" 42000 mM"), Some(42000.0));
        assert_eq!(number_prefix("未测"), None);
    }

    #[test]
    fn structures_are_read_whole_and_typed() {
        let text = "常温延时 180 ± 42 ms";
        let point = find(text, 0..text.chars().count()).expect("42 ms");
        let structure = structure_at(text, &point).expect("an uncertainty");
        assert_eq!(structure.kind, StructureKind::Uncertainty);
        assert_eq!(structure.text, "180 ± 42 ms");
        assert_eq!((structure.start, structure.end), (5, 16));

        let range_text = "常温延时 30–42 ms";
        let upper = find(range_text, 0..range_text.chars().count()).expect("42 ms");
        let structure = structure_at(range_text, &upper).expect("a range");
        assert_eq!(structure.kind, StructureKind::Range);
        assert_eq!(structure.text, "30–42 ms");

        let ascii_range = "延时 30 - 42 ms";
        let upper = find(ascii_range, 0..ascii_range.chars().count()).expect("42 ms");
        assert_eq!(structure_at(ascii_range, &upper).map(|s| s.kind), Some(StructureKind::Range));

        let unit_range = "延时 30 ms–42 ms";
        let lower = find(unit_range, 0..unit_range.chars().count()).expect("30 ms");
        let structure = structure_at(unit_range, &lower).expect("a range");
        assert_eq!(structure.kind, StructureKind::Range);
        assert_eq!(structure.text, "30 ms–42 ms");

        let uncertainty = "均值 180 ms ± 5 ms";
        let center = find(uncertainty, 0..uncertainty.chars().count()).expect("180 ms");
        let structure = structure_at(uncertainty, &center).expect("an uncertainty");
        assert_eq!(structure.kind, StructureKind::Uncertainty);
        assert_eq!(structure.text, "180 ms ± 5 ms");

        let less = "耗时 <42 ms";
        let point = find(less, 0..less.chars().count()).expect("42 ms");
        assert_eq!(structure_at(less, &point).map(|s| s.kind), Some(StructureKind::Inequality));

        let approx = "耗时 ~42 ms";
        let point = find(approx, 0..approx.chars().count()).expect("42 ms");
        assert_eq!(structure_at(approx, &point).map(|s| s.kind), Some(StructureKind::Inequality));

        let exponent = "通量 1.2×10^3 ms";
        let point = find(exponent, 0..exponent.chars().count()).expect("3 ms");
        assert_eq!(structure_at(exponent, &point).map(|s| s.kind), Some(StructureKind::Exponent));

        for (text, expected) in [
            ("变化速率 42 ms/s", "42 ms/s"),
            ("通量 42 mg·kg", "42 mg·kg"),
        ] {
            let point = find(text, 0..text.chars().count()).unwrap_or_else(|| panic!("a point in {text}"));
            let structure = structure_at(text, &point).expect("a compound unit");
            assert_eq!(structure.kind, StructureKind::CompoundUnit);
            assert_eq!(structure.text, expected);
        }
    }

    #[test]
    fn ascii_and_unicode_inequalities_are_the_same_structure() {
        for (text, expected) in [
            ("常温延时 ≤42 ms", "≤42 ms"),
            ("常温延时 <=42 ms", "<=42 ms"),
            ("常温延时 <= 42 ms", "<= 42 ms"),
            ("常温延时 ≥42 ms", "≥42 ms"),
            ("常温延时 >=42 ms", ">=42 ms"),
        ] {
            let point = find(text, 0..text.chars().count()).unwrap_or_else(|| panic!("a point in {text}"));
            let structure = structure_at(text, &point).unwrap_or_else(|| panic!("an inequality in {text}"));
            assert_eq!(structure.kind, StructureKind::Inequality, "{text}");
            assert_eq!(structure.text, expected);
        }
    }

    #[test]
    fn a_locator_that_leaves_the_sign_behind_is_a_cut_token() {
        // `[1,6)` of `-42 ms` starts after the minus; the scanner keeps the
        // minus in the number, so the caller must refuse the partial slice.
        assert!(number_context_char('-'));
        assert!(number_context_char('+'));
        assert!(number_context_char('±'));
        assert!(number_context_char('−'));
    }

    #[test]
    fn plain_points_are_not_structures() {
        for text in ["延时 42 ms", "延时 -42 ms", "延时 .5 ms", "延时 1,234.5 ms", "延时 0.042 s"] {
            let point = find(text, 0..text.chars().count()).unwrap_or_else(|| panic!("a point in {text}"));
            assert!(structure_at(text, &point).is_none(), "{text} is a point, not a structure");
        }
        let label = "图 2";
        assert!(find(label, 0..label.chars().count()).is_none(), "a figure label is not a measurement");
    }

    #[test]
    fn subscripted_units_do_not_become_plain_units() {
        let text = "读数 42 ms₂";
        assert!(
            find(text, 0..text.chars().count()).is_none(),
            "a trailing unit subscript must not read as a plain ms point"
        );
        let labelled = "样本₁延时 42 ms";
        let point = find(labelled, 0..labelled.chars().count()).expect("42 ms after a subscripted label");
        assert_eq!(point.value, 42.0);
        assert_eq!(point.unit, "ms");
    }

    #[test]
    fn char_slices_refuse_an_out_of_bounds_range() {
        let text = "浓度为 42 mM。";
        assert_eq!(slice_chars(text, 4, 9), Some("42 mM"));
        assert_eq!(slice_chars(text, 4, 100), None);
        assert_eq!(slice_chars(text, 9, 4), None);
    }
}
