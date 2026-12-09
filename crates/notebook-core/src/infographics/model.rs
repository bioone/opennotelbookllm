use crate::{ApiError, Result, note_origins, studio_evidence};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, sync::LazyLock};

pub(super) const MIN_CARDS: usize = 2;
pub(super) const MAX_CARDS: usize = 6;
pub(super) const MAX_CITATIONS: usize = 4;
pub(super) const MAX_LANGUAGE_CHARS: usize = 80;
const MAX_QUOTE_CHARS: usize = 500;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Orientation {
    #[default]
    Portrait,
    Landscape,
    Square,
}
impl Orientation {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Portrait => "portrait",
            Self::Landscape => "landscape",
            Self::Square => "square",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Detail {
    Concise,
    #[default]
    Standard,
    Detailed,
}
impl Detail {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Concise => "concise",
            Self::Standard => "standard",
            Self::Detailed => "detailed",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Style {
    #[default]
    Editorial,
    Technical,
    Warm,
}
impl Style {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Editorial => "editorial",
            Self::Technical => "technical",
            Self::Warm => "warm",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    pub(super) orientation: Orientation,
    pub(super) detail: Detail,
    pub(super) style: Style,
    pub(super) language: Option<String>,
    pub(super) prompt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct CellRef {
    pub(super) source_id: Option<String>,
    pub(super) sheet: String,
    pub(super) coordinate: String,
    pub(super) raw: String,
    pub(super) unit: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Metric {
    pub(super) label: String,
    pub(super) value: String,
    pub(super) unit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) display_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cell: Option<CellRef>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Card {
    pub(super) id: String,
    pub(super) heading: String,
    pub(super) body: String,
    #[serde(default)]
    pub(super) edited: bool,
    pub(super) citations: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) metric: Option<Metric>,
}

fn text_ok(text: &str, max: usize, multiline: bool) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= max
        && !text
            .chars()
            .any(|c| c.is_control() && !(multiline && matches!(c, '\r' | '\n' | '\t')))
}

pub(super) fn validate_settings(settings: &Settings) -> Result<()> {
    if settings
        .language
        .as_ref()
        .is_some_and(|s| !text_ok(s, MAX_LANGUAGE_CHARS, false))
        || settings
            .prompt
            .as_ref()
            .is_some_and(|s| s.chars().count() > 2000 || s.contains('\0'))
    {
        return Err(ApiError::validation("信息图语言或生成要求无效"));
    }
    Ok(())
}

#[cfg(test)]
mod metric_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_quote_cannot_cut_a_digit_an_operator_or_a_unit_from_the_actual_chunk() {
        let metric = Metric {
            label: "读数".into(),
            value: "42".into(),
            unit: "mM".into(),
            display_value: None,
            cell: None,
        };
        for (record, quote, allowed) in [
            ("🧪 42 mM，已确认", "42 mM", true),
            ("🧪 142 mM，已确认", "42 mM", false),
            ("低于 < 42 mM", "42 mM", false),
            ("范围 -42 mM", "42 mM", false),
            ("实际为 42 mM/L", "42 mM", false),
            ("实际为 42.00 mM", "42.00 mM", false),
            ("另一张表是 42 mm", "42 mm", false),
            ("两列 42\tmM", "42\tmM", false),
        ] {
            let byte = record.find(quote).unwrap();
            let cite = json!({"content":quote,"excerpt_anchor":{"start_char":record[..byte].chars().count()}});
            assert_eq!(
                metric.supported_in_record(&cite, record),
                allowed,
                "{record}"
            );
        }
    }
}

static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?:(?:<=|>=|[<>≤≥≈~])[ \u{00a0}\u{202f}]*)?(?:[+±−-][ \u{00a0}\u{202f}]*)?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
).expect("infographic number pattern")
});

fn valid_number(value: &str) -> bool {
    value.len() <= 64 && NUMBER.find(value).is_some_and(|m| m.as_str() == value)
}

fn between_value_and_unit(c: char) -> bool {
    c.is_whitespace() && !matches!(c, '\t' | '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

impl Metric {
    pub(super) fn matches_raw(&self, raw: &str) -> bool {
        raw.trim()
            .strip_prefix(&self.value)
            .is_some_and(|tail| tail.trim_start_matches(between_value_and_unit) == self.unit)
    }

    /// The cited number must be a full token and the unit immediately follow
    /// it. Whitespace may separate them; table columns and rows may not.
    pub(super) fn supported_by(&self, citation: &Value) -> bool {
        let Some(quote) = citation["content"].as_str() else {
            return false;
        };
        self.supported_in_range(quote, 0, quote.len())
    }

    pub(super) fn supported_in_record(&self, citation: &Value, record: &str) -> bool {
        let (Some(start), Some(quote)) = (
            citation["excerpt_anchor"]["start_char"].as_u64(),
            citation["content"].as_str(),
        ) else {
            return false;
        };
        let Some((byte, _)) = usize::try_from(start)
            .ok()
            .and_then(|n| record.char_indices().nth(n))
        else {
            return false;
        };
        record[byte..].starts_with(quote)
            && self.supported_in_range(record, byte, byte + quote.len())
    }

    fn supported_in_range(&self, record: &str, start: usize, end: usize) -> bool {
        NUMBER
            .find_iter(record)
            .filter(|m| m.start() >= start && m.end() <= end && m.as_str() == self.value)
            .any(|m| {
                let after = record[m.end()..].trim_start_matches(between_value_and_unit);
                let Some(rest) = after.strip_prefix(&self.unit) else {
                    return false;
                };
                record.len() - rest.len() <= end
                    && !rest.starts_with(|c: char| {
                        c.is_ascii_alphanumeric()
                            || matches!(
                                c,
                                '_' | '/' | '⁄' | '·' | '⋅' | '^' | '¹' | '²' | '³' | '⁰' | '⁴'
                                    ..='⁹' | '⁻' | 'μ' | 'µ' | 'Ω' | '%' | '‰'
                            )
                    })
            })
    }
}

fn valid_coordinate(text: &str) -> bool {
    let letters = text.bytes().take_while(u8::is_ascii_uppercase).count();
    if !(1..=3).contains(&letters) {
        return false;
    }
    let (col, row) = text.split_at(letters);
    let column = col
        .bytes()
        .fold(0usize, |sum, b| sum * 26 + usize::from(b - b'A' + 1));
    column <= 16_384
        && !row.starts_with('0')
        && row.bytes().all(|b| b.is_ascii_digit())
        && row
            .parse::<usize>()
            .is_ok_and(|n| (1..=1_048_576).contains(&n))
}

pub(super) fn validate_cards(cards: &[Card]) -> Result<()> {
    if !(MIN_CARDS..=MAX_CARDS).contains(&cards.len()) {
        return Err(ApiError::validation("信息图须有 2 至 6 张卡片"));
    }
    let mut ids = HashSet::new();
    for card in cards {
        if !studio_evidence::canonical_id(&card.id)
            || !ids.insert(&card.id)
            || !text_ok(&card.heading, 120, false)
            || !text_ok(&card.body, 600, true)
        {
            return Err(ApiError::validation("信息图卡片标识、标题或正文无效"));
        }
        if !(1..=MAX_CITATIONS).contains(&card.citations.len()) {
            return Err(ApiError::validation("每张信息图卡片须有 1 至 4 条来源引文"));
        }
        note_origins::validate_snapshots(&card.citations)?;
        for (i, citation) in card.citations.iter().enumerate() {
            studio_evidence::validate_citation(citation, i + 1, MAX_QUOTE_CHARS)?;
        }
        let Some(metric) = &card.metric else {
            continue;
        };
        if !text_ok(&metric.label, 120, false)
            || !valid_number(&metric.value)
            || !text_ok(&metric.unit, 32, false)
            || metric.unit.trim() != metric.unit
            || metric.unit.starts_with(|c: char| c.is_ascii_digit())
            || metric
                .display_value
                .as_ref()
                .is_some_and(|v| !valid_number(v) || !card.edited)
            || !card.citations.iter().any(|c| metric.supported_by(c))
        {
            return Err(ApiError::validation("信息图指标数值、单位或引用不一致"));
        }
        if let Some(cell) = &metric.cell {
            if !text_ok(&cell.sheet, 200, false)
                || !valid_coordinate(&cell.coordinate)
                || cell.raw.chars().count() > 4_000
                || !metric.matches_raw(&cell.raw)
                || cell.unit.as_deref() != Some(&metric.unit)
                || cell.source_id.as_ref().is_some_and(|source| {
                    !card
                        .citations
                        .iter()
                        .any(|c| c["source_id"].as_str() == Some(source) && metric.supported_by(c))
                })
            {
                return Err(ApiError::validation("信息图来源单元格与引用不一致"));
            }
        }
    }
    Ok(())
}
