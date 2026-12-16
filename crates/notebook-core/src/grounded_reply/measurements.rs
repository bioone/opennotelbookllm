//! A narrow check for explicit measurements, not a general entailment judge.
//! A bare number can be a label, date, sample ID or list index and is ignored.
use super::invalid;
use crate::{ApiError, Result};
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

static MEASURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?x)(?:(?P<cmp><=|>=|[≤≥<>≈~])[\x20\t\u{00a0}\u{202f}]*)?
    (?P<n>[+±−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)
    [\x20\u{00a0}\u{202f}]*
    (?P<u>[%％‰℃℉]|°[CF]|[a-zA-ZµμΩ]+(?:[/·⋅^⁻²³][a-zA-ZµμΩ0-9/·⋅^⁻²³]*)?
    |毫秒|微秒|纳秒|分钟|小时|秒|千米|公里|厘米|毫米|微米|纳米|米|千克|公斤|毫克|微克|纳克|克|毫升|微升|纳升|升|毫伏|微伏|伏特|伏|摄氏度|华氏度|个百分点|百分点)"
).expect("explicit number and unit")
});

#[derive(PartialEq, Eq, Hash)]
pub(super) struct Quantity {
    dimension: &'static str,
    comparison: String,
    sign: char,
    digits: String,
    power: i64,
}

// (dimension, decimal exponent, integer multiplier). Only compatible units
// share a dimension; in particular mM differs from mm, and % from percentage points.
fn unit(s: &str) -> Option<(&'static str, i64, u32)> {
    Some(match s {
        "ns" | "纳秒" => ("time", -9, 1),
        "us" | "µs" | "μs" | "微秒" => ("time", -6, 1),
        "ms" | "msec" | "millisecond" | "milliseconds" | "毫秒" => ("time", -3, 1),
        "s" | "sec" | "secs" | "second" | "seconds" | "秒" => ("time", 0, 1),
        "min" | "minute" | "minutes" | "分钟" => ("time", 0, 60),
        "h" | "hr" | "hour" | "hours" | "小时" => ("time", 0, 3600),
        "nm" | "纳米" => ("length", -9, 1),
        "um" | "µm" | "μm" | "微米" => ("length", -6, 1),
        "mm" | "毫米" => ("length", -3, 1),
        "cm" | "厘米" => ("length", -2, 1),
        "m" | "meter" | "meters" | "metre" | "metres" | "米" => ("length", 0, 1),
        "km" | "千米" | "公里" => ("length", 3, 1),
        "ng" | "纳克" => ("mass", -9, 1),
        "ug" | "µg" | "μg" | "微克" => ("mass", -6, 1),
        "mg" | "毫克" => ("mass", -3, 1),
        "g" | "gram" | "grams" | "克" => ("mass", 0, 1),
        "kg" | "千克" | "公斤" => ("mass", 3, 1),
        "nL" | "nl" | "纳升" => ("volume", -9, 1),
        "uL" | "µL" | "μL" | "微升" => ("volume", -6, 1),
        "mL" | "ml" | "毫升" => ("volume", -3, 1),
        "L" | "l" | "升" => ("volume", 0, 1),
        "nM" | "nmol/L" => ("molarity", -9, 1),
        "uM" | "µM" | "μM" | "µmol/L" | "μmol/L" => ("molarity", -6, 1),
        "mM" | "mmol/L" => ("molarity", -3, 1),
        "M" | "mol/L" => ("molarity", 0, 1),
        "mg/L" | "µg/mL" | "μg/mL" => ("mass_per_litre", -3, 1),
        "g/L" | "mg/mL" => ("mass_per_litre", 0, 1),
        "mg/dL" => ("mass_per_litre", -2, 1),
        "g/dL" => ("mass_per_litre", 1, 1),
        "uV" | "µV" | "μV" | "微伏" => ("voltage", -6, 1),
        "mV" | "毫伏" => ("voltage", -3, 1),
        "V" | "伏" | "伏特" => ("voltage", 0, 1),
        "Hz" => ("frequency", 0, 1),
        "kHz" => ("frequency", 3, 1),
        "MHz" => ("frequency", 6, 1),
        "Pa" => ("pressure", 0, 1),
        "kPa" => ("pressure", 3, 1),
        "MPa" => ("pressure", 6, 1),
        "mmHg" => ("mmHg", 0, 1),
        "mA" => ("current", -3, 1),
        "A" => ("current", 0, 1),
        "mW" => ("power", -3, 1),
        "W" => ("power", 0, 1),
        "kW" => ("power", 3, 1),
        "dB" => ("decibel", 0, 1),
        "rpm" => ("rpm", 0, 1),
        "bpm" => ("bpm", 0, 1),
        "ppm" => ("fraction", -6, 1),
        "K" => ("kelvin", 0, 1),
        "°C" | "℃" | "摄氏度" => ("celsius", 0, 1),
        "°F" | "℉" | "华氏度" => ("fahrenheit", 0, 1),
        "%" | "％" => ("fraction", -2, 1),
        "‰" => ("fraction", -3, 1),
        "个百分点" | "百分点" => ("percentage_point", 0, 1),
        "m/s" => ("speed", 0, 1),
        "cm/s" => ("speed", -2, 1),
        _ => return None,
    })
}

fn number(
    raw: &str,
    cmp: &str,
    (dimension, shift, factor): (&'static str, i64, u32),
) -> Result<Quantity> {
    let (sign, mantissa) = match raw.chars().next() {
        Some(c @ ('+' | '-' | '−' | '±')) => {
            (if c == '−' { '-' } else { c }, &raw[c.len_utf8()..])
        }
        _ => ('+', raw),
    };
    let (mantissa, ex) = match mantissa.split_once(['e', 'E']) {
        Some((m, p)) => (m, p.parse::<i64>().map_err(|_| invalid())?),
        None => (mantissa, 0),
    };
    let decimals = mantissa.split_once('.').map_or(0, |(_, f)| f.len() as i64);
    let mut power = ex
        .checked_sub(decimals)
        .and_then(|v| v.checked_add(shift))
        .ok_or_else(invalid)?;
    // Decimal string arithmetic keeps large integers exact and avoids epsilon
    // comparisons (including when converting milliseconds and seconds).
    let mut reversed = Vec::new();
    let mut carry = 0;
    for b in mantissa.bytes().rev().filter(u8::is_ascii_digit) {
        let digit = u32::from(b - b'0') * factor + carry;
        reversed.push((digit % 10) as u8 + b'0');
        carry = digit / 10;
    }
    while carry > 0 {
        reversed.push((carry % 10) as u8 + b'0');
        carry /= 10;
    }
    reversed.reverse();
    let digits = std::str::from_utf8(&reversed)
        .expect("decimal digits")
        .trim_start_matches('0');
    let trimmed = digits.trim_end_matches('0');
    let (sign, digits, power) = if trimmed.is_empty() {
        ('+', "0", 0)
    } else {
        power = power
            .checked_add((digits.len() - trimmed.len()) as i64)
            .ok_or_else(invalid)?;
        (sign, trimmed, power)
    };
    let comparison = match cmp {
        "≤" => "<=",
        "≥" => ">=",
        "~" => "≈",
        other => other,
    };
    Ok(Quantity {
        dimension,
        comparison: comparison.into(),
        sign,
        digits: digits.into(),
        power,
    })
}

pub(super) fn occurrences(
    text: &str,
    within: std::ops::Range<usize>,
) -> Result<Vec<(usize, usize, Quantity)>> {
    let mut found = Vec::new();
    for cap in MEASURE.captures_iter(text) {
        let span = cap.get(0).expect("entire measurement");
        if span.start() < within.start || span.end() > within.end {
            continue;
        }
        let id_char = |c: char| c.is_ascii_alphanumeric() || c == '_';
        if (cap.name("cmp").is_none()
            && text[..span.start()]
                .chars()
                .next_back()
                .is_some_and(id_char))
            || text[span.end()..].starts_with(id_char)
        {
            continue;
        }
        if let Some(scale) = unit(&cap["u"]) {
            found.push((
                span.start(),
                span.end(),
                number(&cap["n"], cap.name("cmp").map_or("", |m| m.as_str()), scale)?,
            ));
        }
    }
    Ok(found)
}

pub(super) fn quantities(text: &str, within: std::ops::Range<usize>) -> Result<HashSet<Quantity>> {
    Ok(raw_occurrences(text, within)?
        .into_iter()
        .map(|(_, _, quantity)| quantity)
        .collect())
}

/// Like `occurrences`, but keeping the raw match span so callers can inspect
/// what sits directly in front of the value. The same boundary guard applies,
/// so a "142 ms" inside a longer run is still ignored.
fn raw_occurrences(text: &str, within: std::ops::Range<usize>) -> Result<Vec<(usize, usize, Quantity)>> {
    let mut found = Vec::new();
    for cap in MEASURE.captures_iter(text) {
        let span = cap.get(0).expect("entire measurement");
        if span.start() < within.start || span.end() > within.end {
            continue;
        }
        let id_char = |c: char| c.is_ascii_alphanumeric() || c == '_';
        if (cap.name("cmp").is_none()
            && text[..span.start()]
                .chars()
                .next_back()
                .is_some_and(id_char))
            || text[span.end()..].starts_with(id_char)
        {
            continue;
        }
        if let Some(scale) = unit(&cap["u"]) {
            found.push((
                span.start(),
                span.end(),
                number(&cap["n"], cap.name("cmp").map_or("", |m| m.as_str()), scale)?,
            ));
        }
    }
    Ok(found)
}

/// Report citations belong to the whole block. The caller resolves only that
/// block's references against the excerpts sent to this synthesis stage.
pub(crate) fn verify_report_block(text: &str, excerpts: &[&str]) -> Result<()> {
    let mut missing = quantities(text, 0..text.len())?;
    for excerpt in excerpts {
        if !missing.is_empty() {
            let supported = quantities(excerpt, 0..excerpt.len())?;
            missing.retain(|value| !supported.contains(value));
        }
    }
    if excerpts.is_empty() || !missing.is_empty() {
        return Err(ApiError::provider(
            "报告要点中的数值或单位与该处引用的原文不符，本次报告未发布",
        ));
    }
    Ok(())
}

/// Entity suffixes that name the object of a measurement. A run of Han
/// characters ending in one of these words is the object a value belongs to:
/// "甲设备延迟 42 ms" binds 42 ms to 甲设备, not to a neighbouring device.
const ENTITY_SUFFIXES: &[&str] = &[
    "设备", "装置", "仪器", "站点", "站", "样本", "样机", "机组", "批次", "小组", "组",
    "型号", "版本", "模式", "方案", "模型", "系统", "平台", "算法", "产品",
];

/// Conditions and task context directly qualifying a value: load, round,
/// stage, batch, and named environments (dry/wet/vacuum/field).
const CONDITION_SUFFIXES: &[&str] = &[
    "负载", "工况", "轮", "次", "阶段", "期", "批", "组", "条件",
    "干燥", "湿润", "真空", "野外", "高温", "低温", "常温", "满载", "空载",
];

fn is_han(character: char) -> bool {
    matches!(character as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF)
}

/// Common measurement attribute words that sit between the object and its
/// value. They are stripped before the object token is read, so
/// `"甲设备延迟"` resolves to the object `甲设备`, not to `设备延迟`.
const ATTRIBUTE_WORDS: &[&str] = &[
    "内存占用", "响应时间", "吞吐量", "平均值", "中位数", "准确率", "精确率", "召回率",
    "延迟", "读数", "数值", "用时", "耗时", "时间", "时长", "误差", "精度", "得分",
    "分数", "温度", "速度", "速率", "性能", "指标", "结果", "水平", "内存", "占用",
    "吞吐", "功耗", "成本", "带宽", "均值", "平均", "中位", "值",
];

/// Connector particles and condition tails between an anchor and its value.
/// Ordered longest first so "条件下" is stripped as one unit before "下".
const CONNECTORS: &[&str] = &[
    "的条件下", "条件下", "情况下", "状态下", "基础上", "达到", "变为", "条件",
    "的", "为", "是", "约", "达", "到", "在", "于", "下", "中", "时", "里",
    "有", "所", "呈",
];

/// English copulas, prepositions and measurement attributes skipped before a
/// Latin label is read ("Model B was 42 ms", "for Model A").
const ENGLISH_CONNECTORS: &[&str] = &[
    "was", "were", "is", "are", "be", "been", "being", "of", "for", "in",
    "on", "at", "by", "with", "and", "or", "the", "an", "about",
    "approximately", "roughly", "measured", "measure", "measures", "showed",
    "shows", "show", "had", "has", "have", "reported", "reports", "equals",
    "equal", "reached", "reaches", "remained", "remains", "as", "to", "from",
    "that", "which", "latency", "delay", "time", "duration", "value", "values",
    "reading", "readings", "accuracy", "memory", "usage", "score", "scores",
    "temperature", "speed", "rate", "performance", "result", "results", "level",
    "levels",
];

const LATIN_LABEL_WORDS: &[&str] = &[
    "model", "device", "group", "record", "sample", "site", "batch", "version",
    "mode", "trial", "round", "condition", "sensor", "unit", "method", "system",
    "case", "arm", "agent", "subject", "participant", "configuration", "config",
    "setting", "scenario", "task",
];

#[derive(Debug, Clone, PartialEq, Eq)]
struct Anchor {
    display: String,
    key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Binding {
    anchors: Vec<Anchor>,
    quantity: String,
}

/// Result of checking a claim's anchor→quantity bindings against its excerpts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BindingReview {
    Supported,
    /// Explicit anchors in the claim that never bind to that quantity.
    Missing(Vec<String>),
    /// The claim omitted the anchor and the quantity has several candidates.
    Ambiguous(Vec<String>),
}

fn anchor_key(text: &str) -> String {
    text.chars()
        .filter(|character| !character.is_whitespace())
        .flat_map(|character| character.to_lowercase())
        .collect()
}

fn make_anchor(display: &str) -> Anchor {
    let display = display.split_whitespace().collect::<Vec<_>>().join(" ");
    Anchor {
        key: anchor_key(&display),
        display,
    }
}

fn last_ascii_word(text: &str) -> Option<(usize, usize, &str)> {
    let trimmed = text.trim_end();
    let end = trimmed.len();
    let mut start = end;
    let mut seen = false;
    for (index, character) in trimmed.char_indices().rev() {
        if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
            start = index;
            seen = true;
        } else {
            break;
        }
    }
    if !seen || start == end {
        return None;
    }
    Some((start, end, &trimmed[start..end]))
}

fn trailing_han_word(text: &str) -> Option<&str> {
    let trimmed = text.trim_end();
    let mut start = trimmed.len();
    for (index, character) in trimmed.char_indices().rev() {
        if is_han(character) {
            start = index;
        } else {
            break;
        }
    }
    if start == trimmed.len() {
        None
    } else {
        Some(&trimmed[start..])
    }
}

fn trim_english_connectors(mut text: &str) -> &str {
    loop {
        let trimmed = text.trim_end_matches([' ', '\t', '\u{00a0}', '\u{202f}']);
        let Some((start, end, word)) = last_ascii_word(trimmed) else {
            return trimmed;
        };
        if end != trimmed.len() {
            return trimmed;
        }
        let lower = word.to_ascii_lowercase();
        if ENGLISH_CONNECTORS.iter().any(|candidate| *candidate == lower) {
            text = &trimmed[..start];
        } else {
            return trimmed;
        }
    }
}

fn trim_prefix(text: &str) -> &str {
    let spaces = [' ', '\t', '\u{00a0}', '\u{202f}'];
    let mut current = text.trim_end_matches(spaces);
    for _ in 0..64 {
        let before = current;
        if let Some(rest) = ATTRIBUTE_WORDS.iter().find_map(|word| current.strip_suffix(*word)) {
            current = rest.trim_end_matches(spaces);
        } else if let Some(rest) = CONNECTORS.iter().find_map(|connector| current.strip_suffix(*connector)) {
            current = rest.trim_end_matches(spaces);
        } else {
            let english = trim_english_connectors(current);
            if english.len() != current.len() {
                current = english;
            }
        }
        if current == before {
            break;
        }
    }
    current
}

fn extract_simple_anchor(raw: &str) -> Option<Anchor> {
    let mut segment = raw
        .trim()
        .trim_matches(|character: char| {
            matches!(
                character,
                '，' | ',' | '。' | '.' | '；' | ';' | '：' | ':' | '(' | ')' | '（' | '）'
                    | '[' | ']' | '“' | '”' | '"'
            )
        });
    if segment.is_empty() {
        return None;
    }
    for lead in ["在", "于", "对于", "关于"] {
        if let Some(rest) = segment.strip_prefix(lead)
            && !rest.trim().is_empty()
        {
            segment = rest.trim_start();
        }
    }
    let lower_segment = segment.to_ascii_lowercase();
    for lead in ["the ", "at ", "in ", "on ", "for ", "under ", "with "] {
        if lower_segment.starts_with(lead) {
            let rest = segment[lead.len()..].trim_start();
            if !rest.is_empty() {
                segment = rest;
            }
            break;
        }
    }
    if let Some(rest) = segment.strip_suffix("条件")
        && !rest.trim().is_empty()
    {
        segment = rest.trim();
    }

    let compact = segment
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect::<String>();
    let round_suffixes = ["轮", "次", "阶段", "期"];
    if compact.starts_with('第')
        && let Some(suffix) = round_suffixes.iter().find(|suffix| compact.ends_with(**suffix))
    {
        let middle = &compact['第'.len_utf8()..compact.len() - suffix.len()];
        let ordinal = |character: char| {
            character.is_ascii_digit() || "一二三四五六七八九十百千万零两".contains(character)
        };
        if !middle.is_empty() && middle.chars().all(ordinal) {
            return Some(make_anchor(&compact));
        }
    }

    let suffixes = ENTITY_SUFFIXES.iter().chain(CONDITION_SUFFIXES.iter());
    if let Some(suffix) = suffixes
        .filter(|suffix| segment.ends_with(**suffix))
        .max_by_key(|suffix| suffix.chars().count())
    {
        let suffix_len = suffix.len();
        let before = segment[..segment.len() - suffix_len].trim_end();
        if let Some((start, end, word)) = last_ascii_word(before)
            && end == before.len()
            && word.chars().any(|character| character.is_ascii_alphanumeric())
        {
            return Some(make_anchor(&segment[start..]));
        }
        let mut start = segment.len() - suffix_len;
        let mut count = 0;
        while start > 0 && count < 8 {
            let Some(previous) = segment[..start].chars().next_back() else {
                break;
            };
            if is_han(previous) {
                start -= previous.len_utf8();
                count += 1;
            } else {
                break;
            }
        }
        let candidate = segment[start..].trim();
        if candidate.chars().any(is_han) {
            return Some(make_anchor(candidate));
        }
    }

    if let Some((start, end, word)) = last_ascii_word(segment)
        && end == segment.len()
    {
        let head = segment[..start].trim_end();
        if head.is_empty() {
            let looks_like_label = (word.len() <= 3
                && word.chars().any(|character| character.is_ascii_uppercase()))
                || (word.len() <= 4
                    && word.chars().any(|character| character.is_ascii_digit()));
            if looks_like_label {
                return Some(make_anchor(word));
            }
            return None;
        }
        if let Some(last_han) = trailing_han_word(head)
            && last_han.chars().count() <= 6
        {
            return Some(make_anchor(&format!("{last_han} {word}")));
        }
        if let Some((_, head_end, head_word)) = last_ascii_word(head)
            && head_end == head.len()
        {
            let lower = head_word.to_ascii_lowercase();
            if LATIN_LABEL_WORDS.contains(&lower.as_str()) {
                return Some(make_anchor(&format!("{head_word} {word}")));
            }
        }
    }
    None
}

fn location_parts(segment: &str) -> Vec<&str> {
    for marker in ["条件下", "情况下", "状态下", "工况下", "的", "下", "中", "时", "里"] {
        if let Some(position) = segment.find(marker) {
            let left = segment[..position].trim();
            let right = segment[position + marker.len()..].trim();
            if !left.is_empty() && !right.is_empty() {
                return vec![left, right];
            }
        }
    }
    vec![segment]
}

fn prefix_clause(text: &str, at: usize) -> &str {
    let prefix = &text[..at];
    let mut start = 0;
    for (index, character) in prefix.char_indices() {
        if matches!(
            character,
            '。' | '；' | '！' | '？' | '\n' | '|' | '，' | ',' | '、' | ';' | '!' | '?' | '：'
                | ':'
        ) {
            start = index + character.len_utf8();
        }
    }
    let mut clause = &prefix[start..];
    for marker in [" and ", " but ", " while ", " whereas ", " vs ", " versus "] {
        let lower = clause.to_ascii_lowercase();
        if let Some(position) = lower.rfind(marker) {
            clause = &clause[position + marker.len()..];
        }
    }
    clause
}

fn anchors_before(text: &str, at: usize) -> Vec<Anchor> {
    let clause = prefix_clause(text, at);
    let remaining = trim_prefix(clause);
    if remaining.trim().is_empty() {
        return Vec::new();
    }
    let mut anchors = Vec::new();
    for part in location_parts(remaining) {
        if let Some(anchor) = extract_simple_anchor(part)
            && !anchors.iter().any(|existing: &Anchor| existing.key == anchor.key)
        {
            anchors.push(anchor);
        }
    }
    anchors
}

fn anchors_after(text: &str, end: usize) -> Vec<Anchor> {
    let spaces = [' ', '\t', '\u{00a0}', '\u{202f}'];
    let rest = text[end..].trim_start_matches(spaces);
    let lower = rest.to_ascii_lowercase();
    let Some(preposition) = ["for ", "in ", "on ", "at ", "under ", "with "]
        .iter()
        .find(|preposition| lower.starts_with(**preposition))
    else {
        return Vec::new();
    };
    let after = &rest[preposition.len()..];
    let mut cut = after.len();
    for (index, character) in after.char_indices() {
        if matches!(
            character,
            '。' | '；' | '！' | '？' | '\n' | '|' | '，' | ',' | ';' | '!' | '?' | '.' | '：'
                | ':'
        ) {
            cut = index;
            break;
        }
    }
    let after = &after[..cut];
    let lower_after = after.to_ascii_lowercase();
    let mut cut_more = after.len();
    for marker in [" and ", " but ", " while ", " whereas ", " vs ", " versus "] {
        if let Some(position) = lower_after.find(marker)
            && position < cut_more
        {
            cut_more = position;
        }
    }
    extract_simple_anchor(after[..cut_more].trim())
        .into_iter()
        .collect()
}

fn measure_bindings(text: &str) -> Result<Vec<Binding>> {
    let mut bindings = Vec::new();
    for (start, end, quantity) in raw_occurrences(text, 0..text.len())? {
        let mut anchors = anchors_before(text, start);
        for anchor in anchors_after(text, end) {
            if !anchors.iter().any(|existing| existing.key == anchor.key) {
                anchors.push(anchor);
            }
        }
        anchors.sort_by(|left, right| left.key.cmp(&right.key));
        let binding = Binding {
            anchors,
            quantity: quantity_key(&quantity),
        };
        if !bindings.contains(&binding) {
            bindings.push(binding);
        }
    }
    Ok(bindings)
}

fn quantity_key(quantity: &Quantity) -> String {
    format!(
        "{}|{}|{}|{}|{}",
        quantity.dimension, quantity.comparison, quantity.sign, quantity.digits, quantity.power
    )
}

/// Check a claim's explicit anchor→quantity bindings against the cited excerpts.
/// A claim without any anchor is owned by the numeric check unless the same
/// quantity is bound to two or more distinct anchors in the excerpt, in which
/// case it is a multi-candidate ambiguity needing confirmation.
pub(crate) fn review_report_bindings(text: &str, excerpts: &[&str]) -> Result<BindingReview> {
    if text.trim().is_empty() || excerpts.is_empty() {
        return Ok(BindingReview::Supported);
    }
    let claimed = measure_bindings(text)?;
    if claimed.is_empty() {
        return Ok(BindingReview::Supported);
    }
    let mut source: Vec<Binding> = Vec::new();
    for excerpt in excerpts {
        for binding in measure_bindings(excerpt)? {
            if !source.contains(&binding) {
                source.push(binding);
            }
        }
    }
    let mut ambiguous: Option<Vec<String>> = None;
    for claim in &claimed {
        let matching = source
            .iter()
            .filter(|binding| binding.quantity == claim.quantity)
            .collect::<Vec<_>>();
        if claim.anchors.is_empty() {
            let mut candidates: Vec<&Anchor> = Vec::new();
            for binding in &matching {
                for anchor in &binding.anchors {
                    if !candidates.iter().any(|existing| existing.key == anchor.key) {
                        candidates.push(anchor);
                    }
                }
            }
            if candidates.len() >= 2 && ambiguous.is_none() {
                ambiguous = Some(
                    candidates
                        .iter()
                        .map(|anchor| anchor.display.clone())
                        .collect(),
                );
            }
            continue;
        }
        let supported = matching.iter().any(|binding| {
            claim
                .anchors
                .iter()
                .all(|anchor| binding.anchors.iter().any(|other| other.key == anchor.key))
        });
        if supported {
            continue;
        }
        let missing = claim
            .anchors
            .iter()
            .filter(|anchor| {
                !matching
                    .iter()
                    .any(|binding| binding.anchors.iter().any(|other| other.key == anchor.key))
            })
            .map(|anchor| anchor.display.clone())
            .collect::<Vec<_>>();
        let names = if missing.is_empty() {
            claim
                .anchors
                .iter()
                .map(|anchor| anchor.display.clone())
                .collect()
        } else {
            missing
        };
        return Ok(BindingReview::Missing(names));
    }
    if let Some(names) = ambiguous {
        return Ok(BindingReview::Ambiguous(names));
    }
    Ok(BindingReview::Supported)
}

/// Every explicit object/condition-value binding of the claim must exist in the
/// same excerpt. "乙设备延迟 42 ms" against "甲设备延迟 42 ms。乙设备延迟 73 ms"
/// has both the number and both objects in the excerpt, yet the binding
/// 乙设备→42 does not exist, so that claim is not supported by this excerpt.
pub(crate) fn verify_report_bindings(text: &str, excerpts: &[&str]) -> Result<()> {
    match review_report_bindings(text, excerpts)? {
        BindingReview::Supported => Ok(()),
        BindingReview::Missing(_) => Err(ApiError::provider(
            "报告要点中的数值没有绑定到引用原文中的同一对象，本次报告未发布",
        )),
        BindingReview::Ambiguous(_) => Err(ApiError::provider(
            "报告要点中的数值在引用原文中对应多个候选对象或条件，本次报告未发布",
        )),
    }
}

/// Explicit direction pairs: a claim that names one direction while its cited
/// excerpt names the opposite one is a reversed finding, however well the
/// numbers match. Kept deliberately narrow — only listed pairs — so ordinary
/// prose is never rejected by a vocabulary guess.
const DIRECTION_PAIRS: &[(&str, &str)] = &[
    ("提高", "降低"),
    ("提升", "下降"),
    ("增加", "减少"),
    ("上升", "下降"),
    ("加快", "减慢"),
    ("增大", "减小"),
    ("增强", "减弱"),
    ("发现", "未发现"),
];

/// An explicit negation immediately before a predicate flips its direction.
/// Only a near window counts: a negation elsewhere in the sentence is not
/// assumed to reach this predicate.
const NEGATIONS: &[&str] = &[
    "未", "没", "没有", "无", "不能", "无法", "不曾", "尚未", "并不", "非",
];
const NEGATION_WINDOW: usize = 8;

/// Result of checking direction, negation and statistical-significance polarity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DirectionReview {
    Supported,
    Opposite,
    Significance,
    Ambiguous(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DirectionAssertion {
    group: usize,
    signed: u8,
    subject: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SignificanceAssertion {
    subject: String,
    positive: bool,
}

struct SignificanceSpan {
    start: usize,
    end: usize,
    positive: bool,
}

const SIGNIFICANCE_NEGATIVE_TERMS: &[&str] = &[
    "no statistically significant",
    "无统计学显著",
    "无统计学意义",
    "不具显著性",
    "未达到显著",
    "无显著性",
    "not significantly",
    "not significant",
    "non-significant",
    "nonsignificant",
    "insignificant",
    "without significant",
    "no significant",
    "不显著",
    "不明显",
    "无显著",
    "无明显",
    "未见显著",
    "未见明显",
    "没有显著",
    "没有明显",
    "未达显著",
];
const SIGNIFICANCE_POSITIVE_TERMS: &[&str] = &["显著", "明显", "significant"];
const COMPARISON_KEYWORDS: &[&str] = &[
    "差异",
    "差别",
    "区别",
    "相关性",
    "相关",
    "效果",
    "效应",
    "difference",
    "differences",
    "effect",
    "effects",
    "correlation",
    "association",
];

fn word_boundary_ok(text: &str, at: usize, term: &str) -> bool {
    let word = |character: Option<char>| {
        character.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
    };
    let before = text[..at].chars().next_back();
    let after = text[at + term.len()..].chars().next();
    !(word(before) || word(after))
}

fn term_occurrences(text: &str, term: &str) -> Vec<usize> {
    let mut out = Vec::new();
    let mut offset = 0;
    while let Some(relative) = text[offset..].find(term) {
        let at = offset + relative;
        if word_boundary_ok(text, at, term) {
            out.push(at);
        }
        offset = at + term.len().max(1);
    }
    out
}

fn negated(text: &str, at: usize) -> bool {
    let start = text[..at]
        .char_indices()
        .rev()
        .nth(NEGATION_WINDOW)
        .map(|(index, _)| index)
        .unwrap_or(0);
    let window = &text[start..at];
    NEGATIONS.iter().any(|marker| window.contains(marker))
}

fn clause_bounds(text: &str, start: usize, end: usize) -> (usize, usize) {
    let mut clause_start = 0;
    for (index, character) in text[..start].char_indices() {
        if matches!(
            character,
            '。' | '；' | '！' | '？' | '\n' | '|' | '，' | ',' | '、' | ';' | '!' | '?' | '.'
                | '：' | ':'
        ) {
            clause_start = index + character.len_utf8();
        }
    }
    let mut clause_end = text.len();
    for (index, character) in text[end..].char_indices() {
        if matches!(
            character,
            '。' | '；' | '！' | '？' | '\n' | '|' | '，' | ',' | '、' | ';' | '!' | '?' | '.'
                | '：' | ':'
        ) {
            clause_end = end + index;
            break;
        }
    }
    (clause_start, clause_end)
}

fn clauses(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    for (index, character) in text.char_indices() {
        if matches!(
            character,
            '。' | '；' | '！' | '？' | '\n' | '|' | '，' | ',' | '、' | ';' | '!' | '?' | '.'
                | '：' | ':'
        ) {
            if index > start {
                out.push(&text[start..index]);
            }
            start = index + character.len_utf8();
        }
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

fn trim_subject(raw: &str) -> Option<String> {
    let mut text = raw.trim().trim_matches(|character: char| {
        matches!(
            character,
            '，' | ',' | '。' | '.' | '；' | ';' | '：' | ':' | '、' | '(' | ')' | '（' | '）'
                | '[' | ']' | '“' | '”' | '"' | '!' | '?'
        )
    });
    loop {
        let before = text;
        for prefix in [
            "了", "到", "至", "得", "的", "着", "过", "为", "达", "在", "于", "其", "该",
            "这", "那",
        ] {
            if let Some(rest) = text.strip_prefix(prefix) {
                text = rest.trim_start();
            }
        }
        let lower = text.to_ascii_lowercase();
        let mut changed = false;
        for prefix in [
            "the ", "a ", "an ", "that ", "this ", "these ", "those ", "it ", "they ",
            "there ", "was ", "were ", "is ", "are ", "be ", "been ", "of ", "for ",
            "in ", "on ", "at ", "by ", "with ",
        ] {
            if lower.starts_with(prefix) {
                text = text[prefix.len()..].trim_start();
                changed = true;
                break;
            }
        }
        if changed {
            continue;
        }
        if text == before {
            break;
        }
    }
    loop {
        let before = text;
        for suffix in ["了", "的", "地", "得", "着", "过", "等", "方面", "上", "中"] {
            if let Some(rest) = text.strip_suffix(suffix) {
                text = rest.trim_end();
            }
        }
        let lower = text.to_ascii_lowercase();
        let mut changed = false;
        for suffix in [
            " was", " were", " is", " are", " be", " been", " has", " have", " had",
            " observed", " found", " showed", " shown", " reported", " measured",
            " significant", " significantly",
        ] {
            if lower.ends_with(suffix) {
                text = text[..text.len() - suffix.len()].trim_end();
                changed = true;
                break;
            }
        }
        if changed {
            continue;
        }
        if text == before {
            break;
        }
    }
    if text.is_empty()
        || !text
            .chars()
            .any(|character| is_han(character) || character.is_alphabetic())
    {
        None
    } else {
        Some(text.to_owned())
    }
}

fn trim_direction_prefix(raw: &str) -> Option<String> {
    let mut text = raw.trim_matches(|character: char| {
        matches!(
            character,
            '，' | ',' | '。' | '.' | '；' | ';' | '：' | ':' | '、' | '(' | ')' | '（' | '）'
                | '[' | ']'
        )
    });
    loop {
        let before = text;
        for prefix in [
            "对于", "相较于", "相比", "同时", "此外", "其中", "在", "于", "对", "与", "和",
            "而", "但", "且",
        ] {
            if let Some(rest) = text.strip_prefix(prefix) {
                text = rest.trim_start();
            }
        }
        for suffix in [
            "显著地", "显著", "明显", "大幅", "有所", "持续", "进一步", "分别", "均", "都",
            "也", "仍", "还", "已经", "已", "能", "会", "可", "可以", "可能", "一直",
            "逐步", "的",
        ] {
            if let Some(rest) = text.strip_suffix(suffix) {
                text = rest.trim_end();
            }
        }
        if text == before {
            break;
        }
    }
    if text.is_empty()
        || !text
            .chars()
            .any(|character| is_han(character) || character.is_alphabetic())
    {
        None
    } else {
        Some(text.to_owned())
    }
}

fn extract_predicate_subject(
    text: &str,
    term_start: usize,
    term_end: usize,
    clause_start: usize,
    clause_end: usize,
) -> Option<String> {
    let raw_suffix = &text[term_end..clause_end];
    let mut cut = raw_suffix.len();
    for (left, right) in DIRECTION_PAIRS {
        for term in [*left, *right] {
            if let Some(position) = raw_suffix.find(term)
                && position < cut
            {
                cut = position;
            }
        }
    }
    for marker in ["而", "且", "同时", "但", "并且", "并", "，", ",", "；", ";"] {
        if let Some(position) = raw_suffix.find(marker)
            && position < cut
        {
            cut = position;
        }
    }
    let suffix = &raw_suffix[..cut];
    if let Some(cleaned) = trim_subject(suffix) {
        let first = cleaned.chars().next().unwrap_or_default();
        if !first.is_ascii_digit() && !cleaned.contains('%') && !cleaned.contains("百分点") {
            return Some(cleaned);
        }
    }
    let prefix = &text[clause_start..term_start];
    trim_direction_prefix(prefix)
}

fn extract_direction_assertions(text: &str) -> Vec<DirectionAssertion> {
    let mut found: Vec<(usize, usize, usize, u8)> = Vec::new();
    for (group, (left, right)) in DIRECTION_PAIRS.iter().enumerate() {
        for (side, term) in [(0u8, *left), (1u8, *right)] {
            for at in term_occurrences(text, term) {
                found.push((at, at + term.len(), group, side));
            }
        }
    }
    found.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| (right.1 - right.0).cmp(&(left.1 - left.0)))
    });
    let mut accepted: Vec<(usize, usize, usize, u8)> = Vec::new();
    for current in found {
        if accepted
            .iter()
            .any(|other| current.0 < other.1 && other.0 < current.1)
        {
            continue;
        }
        accepted.push(current);
    }
    accepted
        .into_iter()
        .map(|(start, end, group, side)| {
            let signed = if negated(text, start) { 1 - side } else { side };
            let (clause_start, clause_end) = clause_bounds(text, start, end);
            let subject =
                extract_predicate_subject(text, start, end, clause_start, clause_end)
                    .map(|subject| anchor_key(&subject));
            DirectionAssertion {
                group,
                signed,
                subject,
            }
        })
        .collect()
}

fn subjects_match(left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    let left_len = left.chars().count();
    let right_len = right.chars().count();
    left_len >= 2 && right_len >= 2 && (left.contains(right) || right.contains(left))
}

fn review_direction_conflicts(claim: &str, excerpt: &str) -> DirectionReview {
    let claim_assertions = extract_direction_assertions(claim);
    let excerpt_assertions = extract_direction_assertions(excerpt);
    let mut ambiguous: Option<String> = None;
    for claim_assertion in &claim_assertions {
        let related = excerpt_assertions
            .iter()
            .filter(|assertion| assertion.group == claim_assertion.group)
            .collect::<Vec<_>>();
        if related.is_empty() {
            continue;
        }
        match &claim_assertion.subject {
            Some(subject) => {
                let exact = related
                    .iter()
                    .filter(|assertion| assertion.subject.as_deref() == Some(subject.as_str()))
                    .collect::<Vec<_>>();
                if !exact.is_empty() {
                    if exact
                        .iter()
                        .any(|assertion| assertion.signed != claim_assertion.signed)
                    {
                        return DirectionReview::Opposite;
                    }
                    continue;
                }
                let close = related
                    .iter()
                    .filter(|assertion| {
                        assertion
                            .subject
                            .as_deref()
                            .is_some_and(|other| subjects_match(subject, other))
                    })
                    .collect::<Vec<_>>();
                if close.is_empty() {
                    continue;
                }
                if close
                    .iter()
                    .any(|assertion| assertion.signed != claim_assertion.signed)
                {
                    let mut subjects: Vec<&str> = Vec::new();
                    for assertion in &close {
                        if let Some(other) = assertion.subject.as_deref()
                            && !subjects.contains(&other)
                        {
                            subjects.push(other);
                        }
                    }
                    let detail = if subjects.len() > 1 {
                        "主张的方向对象与引用原文不完全一致，引用原文存在多个候选，需确认具体对象或条件"
                    } else {
                        "主张的方向对象与引用原文的限定不完全一致，需确认对应对象或条件"
                    };
                    if ambiguous.is_none() {
                        ambiguous = Some(detail.to_owned());
                    }
                }
            }
            None => {
                if related
                    .iter()
                    .any(|assertion| assertion.signed != claim_assertion.signed)
                {
                    let mut subjects: Vec<&str> = Vec::new();
                    for assertion in &related {
                        if let Some(other) = assertion.subject.as_deref()
                            && !subjects.contains(&other)
                        {
                            subjects.push(other);
                        }
                    }
                    let has_both = related
                        .iter()
                        .any(|assertion| assertion.signed == claim_assertion.signed)
                        && related
                            .iter()
                            .any(|assertion| assertion.signed != claim_assertion.signed);
                    if subjects.len() > 1 || has_both {
                        if ambiguous.is_none() {
                            ambiguous = Some(
                                "主张省略了方向所属对象或条件，引用原文存在多个候选，需确认具体对象或条件"
                                    .to_owned(),
                            );
                        }
                    } else {
                        return DirectionReview::Opposite;
                    }
                }
            }
        }
    }
    if let Some(detail) = ambiguous {
        DirectionReview::Ambiguous(detail)
    } else {
        DirectionReview::Supported
    }
}

fn find_significance_spans(
    lower: &str,
    terms: &[&str],
    positive: bool,
    out: &mut Vec<SignificanceSpan>,
) {
    for term in terms {
        let mut offset = 0;
        while let Some(relative) = lower[offset..].find(term) {
            let at = offset + relative;
            let end = at + term.len();
            let boundary_ok = if term.is_ascii() {
                word_boundary_ok(lower, at, term)
            } else {
                true
            };
            if boundary_ok {
                out.push(SignificanceSpan {
                    start: at,
                    end,
                    positive,
                });
            }
            offset = end.max(at + 1);
        }
    }
}

fn extract_significance_assertions(text: &str) -> Vec<SignificanceAssertion> {
    let mut out: Vec<SignificanceAssertion> = Vec::new();
    for clause in clauses(text) {
        let lower = clause.to_ascii_lowercase();
        let mut negative = Vec::new();
        find_significance_spans(
            &lower,
            SIGNIFICANCE_NEGATIVE_TERMS,
            false,
            &mut negative,
        );
        negative.sort_by(|left, right| {
            left.start
                .cmp(&right.start)
                .then_with(|| (right.end - right.start).cmp(&(left.end - left.start)))
        });
        let mut spans: Vec<SignificanceSpan> = Vec::new();
        for span in negative {
            if !spans
                .iter()
                .any(|other| span.start < other.end && other.start < span.end)
            {
                spans.push(span);
            }
        }
        let mut positive = Vec::new();
        find_significance_spans(
            &lower,
            SIGNIFICANCE_POSITIVE_TERMS,
            true,
            &mut positive,
        );
        for span in positive {
            if !spans
                .iter()
                .any(|other| span.start < other.end && other.start < span.end)
            {
                spans.push(span);
            }
        }
        for span in spans {
            let raw_prefix = &clause[..span.start];
            let raw_suffix = &clause[span.end..];
            let suffix_trimmed = raw_suffix.trim_start();
            if suffix_trimmed.starts_with('地') {
                continue;
            }
            if DIRECTION_PAIRS.iter().any(|(left, right)| {
                suffix_trimmed.starts_with(left) || suffix_trimmed.starts_with(right)
            }) {
                continue;
            }
            let has_comparison = COMPARISON_KEYWORDS
                .iter()
                .any(|keyword| lower.contains(keyword));
            let prefix_clean = trim_subject(raw_prefix);
            let suffix_clean = trim_subject(raw_suffix);
            let predicate_at_end = suffix_clean.is_none();
            if !has_comparison && !predicate_at_end {
                continue;
            }
            let pick_prefix = prefix_clean.as_ref().is_some_and(|prefix| {
                let key = anchor_key(prefix);
                COMPARISON_KEYWORDS
                    .iter()
                    .any(|keyword| key.contains(keyword))
            });
            let pick_suffix = suffix_clean.as_ref().is_some_and(|suffix| {
                let key = anchor_key(suffix);
                COMPARISON_KEYWORDS
                    .iter()
                    .any(|keyword| key.contains(keyword))
            });
            let subject = if pick_prefix {
                prefix_clean
            } else if pick_suffix {
                suffix_clean
            } else if prefix_clean.is_some() {
                prefix_clean
            } else {
                suffix_clean
            };
            let Some(subject) = subject else {
                continue;
            };
            let key = anchor_key(&subject);
            if key.is_empty() {
                continue;
            }
            let assertion = SignificanceAssertion {
                subject: key,
                positive: span.positive,
            };
            if !out.contains(&assertion) {
                out.push(assertion);
            }
        }
    }
    out
}

fn review_significance_conflicts(claim: &str, excerpt: &str) -> Option<DirectionReview> {
    let claim_assertions = extract_significance_assertions(claim);
    if claim_assertions.is_empty() {
        return None;
    }
    let excerpt_assertions = extract_significance_assertions(excerpt);
    for claim_assertion in &claim_assertions {
        let exact = excerpt_assertions
            .iter()
            .filter(|assertion| assertion.subject == claim_assertion.subject)
            .collect::<Vec<_>>();
        if !exact.is_empty() {
            if exact
                .iter()
                .any(|assertion| assertion.positive != claim_assertion.positive)
            {
                return Some(DirectionReview::Significance);
            }
            continue;
        }
        let close = excerpt_assertions
            .iter()
            .filter(|assertion| subjects_match(&claim_assertion.subject, &assertion.subject))
            .collect::<Vec<_>>();
        if close
            .iter()
            .any(|assertion| assertion.positive != claim_assertion.positive)
        {
            return Some(DirectionReview::Significance);
        }
    }
    None
}

fn review_one_direction(claim: &str, excerpt: &str) -> DirectionReview {
    match review_direction_conflicts(claim, excerpt) {
        DirectionReview::Supported => {}
        other => return other,
    }
    if let Some(significance) = review_significance_conflicts(claim, excerpt) {
        return significance;
    }
    DirectionReview::Supported
}

/// Review direction, negation and statistical-significance polarity of a report
/// claim against the excerpts its own citation points at. A wrong predicate on
/// the same metric/subject is a contradiction; an omitted subject over several
/// candidates asks for confirmation instead of claiming support or opposition.
pub(crate) fn review_report_direction(text: &str, excerpts: &[&str]) -> DirectionReview {
    if text.trim().is_empty() || excerpts.is_empty() {
        return DirectionReview::Supported;
    }
    let mut ambiguous: Option<String> = None;
    for excerpt in excerpts {
        match review_one_direction(text, excerpt) {
            DirectionReview::Supported => {}
            DirectionReview::Opposite => return DirectionReview::Opposite,
            DirectionReview::Significance => return DirectionReview::Significance,
            DirectionReview::Ambiguous(detail) => {
                if ambiguous.is_none() {
                    ambiguous = Some(detail);
                }
            }
        }
    }
    if let Some(detail) = ambiguous {
        DirectionReview::Ambiguous(detail)
    } else {
        DirectionReview::Supported
    }
}

/// The direction check of a report claim against the excerpts its own citation
/// points at. Unknown or unreadable text is not a contradiction; only an
/// explicit, opposite direction is.
pub(crate) fn verify_report_direction(text: &str, excerpts: &[&str]) -> Result<()> {
    if text.trim().is_empty() || excerpts.is_empty() {
        return Ok(());
    }
    if review_report_direction(text, excerpts) != DirectionReview::Supported {
        return Err(ApiError::provider(
            "报告要点中的方向或否定与该处引用的原文相反，本次报告未发布",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reversed_finding_is_rejected_and_the_correct_negative_is_kept() {
        let source = "实验未发现缓存能提高准确率。只测了两台设备，不能外推。";
        assert!(verify_report_direction("实验发现缓存能提高准确率。", &[source]).is_err());
        assert!(verify_report_direction("实验未发现缓存能提高准确率。", &[source]).is_ok());
        assert!(verify_report_direction("缓存提高了准确率。", &[source]).is_err());
        assert!(verify_report_direction("实验观察到了缓存的影响。", &[source]).is_ok());
    }

    #[test]
    fn a_direction_pair_in_unrelated_prose_is_not_a_contradiction() {
        // The claim and the excerpt agree; unrelated words must not trigger.
        assert!(verify_report_direction("准确率提高了。", &["准确率提高。样本量增加。"]).is_ok());
        assert!(verify_report_direction("样本量增加。", &["准确率提高。样本量增加。"]).is_ok());
        assert!(verify_report_direction("", &["任意原文"]).is_ok());
        assert!(verify_report_direction("提高", &[]).is_ok());
    }

    #[test]
    fn a_cross_object_binding_is_rejected_and_the_correct_one_passes() {
        let excerpt = "甲设备延迟 42 ms。乙设备延迟 73 ms。";
        assert!(verify_report_bindings("乙设备延迟 42 ms。", &[excerpt]).is_err());
        assert!(verify_report_bindings("甲设备延迟 42 ms。", &[excerpt]).is_ok());
        assert!(verify_report_bindings("乙设备延迟 73 ms。", &[excerpt]).is_ok());
        assert!(
            verify_report_bindings("延迟为 42 ms。", &[excerpt]).is_ok(),
            "no object token means the numeric check owns it"
        );
    }

    #[test]
    fn latin_labels_load_conditions_and_rounds_bind_to_their_own_value() {
        let labels = "设备 A 延迟 42 ms，设备 B 延迟 73 ms。";
        assert!(verify_report_bindings("设备 B 延迟 42 ms。", &[labels]).is_err());
        assert!(verify_report_bindings("设备 B 延迟 73 ms。", &[labels]).is_ok());

        let load = "低负载下延迟 42 ms，高负载下延迟 73 ms。";
        assert!(verify_report_bindings("高负载下延迟 42 ms。", &[load]).is_err());
        assert!(verify_report_bindings("高负载下延迟 73 ms。", &[load]).is_ok());

        let rounds = "首轮读数为 42 ms，第二轮读数为 73 ms。";
        assert!(verify_report_bindings("第二轮读数为 42 ms。", &[rounds]).is_err());
        assert!(verify_report_bindings("第二轮读数为 73 ms。", &[rounds]).is_ok());

        let condition = "干燥条件下 42 ms，湿润条件下 73 ms。";
        assert!(verify_report_bindings("湿润条件下 42 ms。", &[condition]).is_err());
        assert!(verify_report_bindings("湿润条件下 73 ms。", &[condition]).is_ok());
    }

    #[test]
    fn english_value_for_object_bindings_match_chinese_claims() {
        let source = "Latency was 42 ms for Model A and 73 ms for Model B.";
        assert!(verify_report_bindings("Model B 的延迟为 42 ms。", &[source]).is_err());
        assert!(verify_report_bindings("Model B 的延迟为 73 ms。", &[source]).is_ok());
        assert!(verify_report_bindings("Model A 的延迟为 42 ms。", &[source]).is_ok());
        assert!(
            verify_report_bindings("Model A was 42 ms.", &["Latency was 42 ms for Model A."]).is_ok()
        );
    }

    #[test]
    fn an_unanchored_quantity_with_multiple_candidates_is_not_supported() {
        let single = "甲设备延迟 42 ms。乙设备延迟 73 ms。";
        assert!(verify_report_bindings("延迟为 42 ms。", &[single]).is_ok());
        let duplicated = "甲设备延迟 42 ms。乙设备延迟 42 ms。";
        assert!(verify_report_bindings("延迟为 42 ms。", &[duplicated]).is_err());
    }

    #[test]
    fn direction_predicates_belong_to_their_own_metric() {
        let source = "更新后，准确率提高，内存占用降低。";
        assert!(verify_report_direction("准确率提高。", &[source]).is_ok());
        assert!(verify_report_direction("准确率降低。", &[source]).is_err());
        assert!(verify_report_direction("内存占用降低。", &[source]).is_ok());
        assert!(verify_report_direction("内存占用提高。", &[source]).is_err());
        assert!(
            verify_report_direction("召回率提高。", &[source]).is_ok(),
            "a metric not in the excerpt is not fabricated into a contradiction"
        );
    }

    #[test]
    fn statistical_significance_polarity_must_match_the_same_subject() {
        let source = "两组的响应时间差异不显著。";
        assert!(verify_report_direction("两组的响应时间差异显著。", &[source]).is_err());
        assert!(verify_report_direction("两组的响应时间差异不显著。", &[source]).is_ok());
        assert!(
            verify_report_direction("两组的响应时间差异显著。", &["两组的响应时间差异显著。"]).is_ok()
        );
        assert!(
            verify_report_direction(
                "Latency was significant for Model B.",
                &["The difference was not significant."]
            )
            .is_ok(),
            "significance in unrelated prose is not a contradiction"
        );
        assert!(
            verify_report_direction("The difference was significant.", &["The difference was not significant."])
                .is_err()
        );
        assert!(
            verify_report_direction(
                "There was no significant difference.",
                &["A significant difference was observed."]
            )
            .is_err()
        );
    }
}












