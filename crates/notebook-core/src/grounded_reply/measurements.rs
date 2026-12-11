//! A narrow check for explicit measurements, not a general entailment judge.
//! A bare number can be a label, date, sample ID or list index and is ignored.
use super::{VerifiedQuote, invalid};
use crate::{ApiError, Result};
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

static MEASURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?x)(?:(?P<cmp><=|>=|[≤≥<>≈~])[\x20\t\u{00a0}\u{202f}]*)?
    (?P<n>[+±−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)
    [\x20\u{00a0}\u{202f}]*
    (?P<u>[%％‰℃℉]|°[CF]|[a-zA-ZµμΩ]+(?:[/·⋅^⁻²³][a-zA-ZµμΩ0-9/·⋅^⁻²³]*)?
    |毫秒|微秒|纳秒|分钟|小时|秒|千米|公里|厘米|毫米|微米|纳米|米|千克|公斤|毫克|微克|纳克|克|毫升|微升|纳升|升|毫伏|微伏|伏特|伏|摄氏度|华氏度|个百分点|百分点)"
).expect("explicit number and unit")
});
static LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([0-9]+)\]").expect("numeric citation label"));

#[derive(PartialEq, Eq, Hash)]
struct Quantity {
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

fn quantities(text: &str, within: std::ops::Range<usize>) -> Result<HashSet<Quantity>> {
    let mut found = HashSet::new();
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
            found.insert(number(
                &cap["n"],
                cap.name("cmp").map_or("", |m| m.as_str()),
                scale,
            )?);
        }
    }
    Ok(found)
}

struct Group {
    start: usize,
    end: usize,
    refs: Vec<usize>,
}

pub(super) fn verify(answer: &str, quotes: &[VerifiedQuote], excerpts: &[&str]) -> Result<()> {
    let mut by_ref = HashMap::new();
    for q in quotes {
        let record = excerpts[q.reference - 1];
        let byte = record
            .char_indices()
            .nth(q.start_char)
            .ok_or_else(invalid)?
            .0;
        let supported = quantities(record, byte..byte + q.quote.len())?;
        // The model must not make a valid-looking quote by cutting a number or
        // source unit, for example "42 ms" beginning inside "142 ms".
        if !quantities(&q.quote, 0..q.quote.len())?.is_subset(&supported) {
            return Err(invalid());
        }
        by_ref.insert(q.reference, supported);
    }
    let mut groups: Vec<Group> = Vec::new();
    for cap in LABEL.captures_iter(answer) {
        let m = cap.get(0).expect("entire label");
        let label = cap[1].parse::<usize>().map_err(|_| invalid())?;
        if let Some(last) = groups.last_mut()
            && answer[last.end..m.start()]
                .chars()
                .all(|c| c.is_whitespace() || matches!(c, ',' | '，' | '、'))
        {
            last.end = m.end();
            last.refs.push(label);
        } else {
            groups.push(Group {
                start: m.start(),
                end: m.end(),
                refs: vec![label],
            });
        }
    }
    let check = |text: &str, labels: &[usize]| -> Result<()> {
        let claims = quantities(text, 0..text.len())?;
        if claims.iter().any(|claim| {
            !labels
                .iter()
                .any(|r| by_ref.get(r).is_some_and(|set| set.contains(claim)))
        }) {
            return Err(ApiError::provider(
                "回答中的数值或单位与该处引用的原文不符，本次回答未保存",
            ));
        }
        Ok(())
    };
    let first = groups.first().ok_or_else(invalid)?;
    // Text before the first label can only be supported by that label; text
    // between two labels can sit on either side of the numbers ("80 ms [1]"
    // or "[1] 80 ms"), so both bracketing labels are available to it. There is
    // no whole-answer leading/trailing guess: a heading before the first label
    // must not flip how later claims are attributed.
    check(&answer[..first.start], &first.refs)?;
    for pair in groups.windows(2) {
        let mut refs = pair[0].refs.clone();
        refs.extend(pair[1].refs.iter().copied());
        check(&answer[pair[0].end..pair[1].start], &refs)?;
    }
    let last = groups.last().expect("there is a first group");
    check(&answer[last.end..], &last.refs)
}
