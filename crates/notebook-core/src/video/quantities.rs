use regex::Regex;
use std::sync::LazyLock;

// Keep sign, precision and unit together. In particular a literal 7 mg cannot
// validate 7 g, 70 mg or a bare 7. An alphabetic suffix is also kept for units
// outside SI; Chinese units are delimited explicitly because prose has no spaces.
static QUANTITY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?x)(?:<=|>=|[<>≤≥≈≠~])?[\x20\t]*[+±−-]?(?:[0-9]+(?:[.,][0-9]+)*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?
    (?:[\x20\t]*(?:[%％‰℃℉°](?:[CF])?|[a-zA-ZµμΩ]+(?:[/·⋅²³^⁻0-9-][a-zA-ZµμΩ0-9/·⋅²³^⁻-]*)?
      |毫升|微升|纳升|公升|升|千克|公斤|毫克|微克|纳克|克|毫秒|微秒|纳秒|分钟|小时|秒|千米|公里|厘米|毫米|微米|纳米|米|毫伏|微伏|伏特|伏|摄氏度|华氏度|百分点|百分比|倍|天|年))?"
).expect("video quantity pattern")
});

pub(super) fn quantities(text: &str) -> impl Iterator<Item = String> + '_ {
    QUANTITY
        .find_iter(text)
        .map(|m| m.as_str().chars().filter(|c| !c.is_whitespace()).collect())
}

pub(super) fn complete_quantity_span(record: &str, start: usize, end: usize) -> bool {
    QUANTITY.find_iter(record).all(|quantity| {
        let first = quantity.end() - quantity.as_str().trim_start().len();
        let last = quantity.end();
        last <= start || first >= end || (first >= start && last <= end)
    })
}

pub(super) fn includes_whole_fact(quote: &str, fact: &str) -> bool {
    quote
        .match_indices(fact)
        .any(|(start, _)| complete_quantity_span(quote, start, start + fact.len()))
}
