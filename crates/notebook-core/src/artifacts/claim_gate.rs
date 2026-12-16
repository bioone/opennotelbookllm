//! R4-T03. Per-claim verification for ordinary report sections.
//!
//! A section used to be marked `supported` as soon as one `[n]` label resolved,
//! so a wrong number could borrow the credit of a correct neighbouring citation
//! (`98765 ms [1]` beside a source that says `42 ms`). This gate splits a body
//! into claims (sentences/segments), pairs each measurement run with the
//! citation run that follows or precedes it, and asks the shared quantity
//! checker (`grounded_reply::verify_report_block`) whether the cited excerpt
//! actually supports that run. Unsupported or uncheckable claims keep their
//! original text but can never carry a trusted state.
//!
//! Three results are reported separately, because they are different facts:
//!   * `citation_resolved` — the claim's own `[n]` maps to a section evidence row;
//!   * `span_present` — the exact measurement span occurs in the cited excerpt;
//!   * `fact_supported` — unit/dimension/comparison equality, plus the qualifier
//!     check: an unconditional claim against an explicit "不能外推" source is not
//!     supported even when its number happens to be right.
//!
//! The unit and dimension equality itself lives only in
//! `grounded_reply::measurements` and is called through its crate re-export;
//! this module owns segmentation, pairing and reporting.

use crate::grounded_reply::{
    BindingReview, DirectionReview, review_report_bindings, review_report_direction,
    verify_report_block,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

static LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([0-9]+)\]").expect("numeric citation label"));

// The measurement grammar is the same expression as
// `grounded_reply::measurements::MEASURE`, copied because that module is private
// to `grounded_reply`. Keep the two expressions in sync: this one only locates
// spans for reporting; whether a span is really supported is decided by
// `verify_report_block`, which is the same code path the reports already use.
static MEASURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)(?:(?P<cmp><=|>=|[≤≥<>≈~])[\x20\t\u{00a0}\u{202f}]*)?
    (?P<n>[+±−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)
    [\x20\u{00a0}\u{202f}]*
    (?P<u>[%％‰℃℉]|°[CF]|[a-zA-ZµμΩ]+(?:[/·⋅^⁻²³][a-zA-ZµμΩ0-9/·⋅^⁻²³]*)?
    |毫秒|微秒|纳秒|分钟|小时|秒|千米|公里|厘米|毫米|微米|纳米|米|千克|公斤|毫克|微克|纳克|克|毫升|微升|纳升|升|毫伏|微伏|伏特|伏|摄氏度|华氏度|个百分点|百分点)",
    )
    .expect("explicit number and unit")
});

/// A limitation the cited source states and the report never repeats. It is the
/// safety net for "trailing limitations are never silently dropped": when the
/// model omits the limitation section, the detail still names what was left out.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct MissingLimit {
    pub label: usize,
    pub source_title: String,
    pub phrase: String,
    pub text: String,
}

/// One checkable claim of a section body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ClaimCheck {
    pub block: String,
    /// Unicode scalar offsets of the claim inside the section body, so the UI
    /// can highlight the exact original sentence it is talking about.
    pub span: ClaimSpan,
    pub text: String,
    pub anchors: Vec<usize>,
    pub citation_resolved: bool,
    pub span_present: bool,
    pub fact_supported: bool,
    pub state: String,
    pub reason: String,
    /// The cited original text(s) the check was made against, bounded and
    /// deduplicated. A `needs_review` claim must not only say it failed: the
    /// reader has to see the original value/wording (for example the source's
    /// "42 ms" beside a report's "98765 ms"). Only filled for claims that are
    /// not fully trusted.
    pub original_excerpts: Vec<String>,
}

impl ClaimCheck {
    pub(crate) fn trusted(&self) -> bool {
        self.state == "supported"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ClaimSpan {
    pub start: usize,
    pub end: usize,
}

/// One `[n]` excerpt that a claim in the same section may rely on.
pub(crate) struct ClaimEvidence<'a> {
    pub label: usize,
    pub source_title: &'a str,
    pub content: &'a str,
}

const UNIVERSAL_MARKERS: &[&str] = &[
    "所有", "全部", "任何", "一律", "总是", "必然", "皆", "均满足", "均可", "均达到", "都能",
];

const LIMIT_MARKERS: &[&str] = &[
    "不能外推",
    "不可外推",
    "无法外推",
    "不能推广",
    "不能泛化",
    "不具代表性",
    "not generalizable",
    "cannot be generaliz",
    "cannot be extrapolat",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Item {
    Value,
    Label(usize),
}

struct Token {
    start: usize,
    end: usize,
    item: Item,
}

impl Token {
    fn is_label(&self) -> bool {
        matches!(self.item, Item::Label(_))
    }
}

fn tokenize(body: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    for found in MEASURE.find_iter(body) {
        tokens.push(Token {
            start: found.start(),
            end: found.end(),
            item: Item::Value,
        });
    }
    for captures in LABEL.captures_iter(body) {
        let Some(whole) = captures.get(0) else { continue };
        let Ok(label) = captures[1].parse::<usize>() else {
            continue;
        };
        if label > 0 {
            tokens.push(Token {
                start: whole.start(),
                end: whole.end(),
                item: Item::Label(label),
            });
        }
    }
    tokens.sort_unstable_by_key(|token| (token.start, token.end));
    tokens
}

fn boundary(character: char) -> bool {
    matches!(
        character,
        '。' | '！' | '？' | '；' | '\n' | '.' | '!' | '?' | ';' | '|'
    )
}

/// Claim starts: a new claim begins at the token after a sentence boundary,
/// except that a label sitting directly behind punctuation still finishes the
/// claim in front of it ("42 ms。[1]") and the next claim begins after that
/// label. Trailing prose without any token stays its own claim so an
/// unconditional sentence is still checked on its own.
fn claim_starts(body: &str, tokens: &[Token]) -> Vec<usize> {
    let mut starts = vec![0usize];
    for pair in tokens.windows(2) {
        let previous = &pair[0];
        let current = &pair[1];
        let gap = &body[previous.end..current.start];
        let Some((_, suffix)) = gap.split_once(boundary) else {
            continue;
        };
        if !previous.is_label() && current.is_label() && suffix.trim().is_empty() {
            if current.end < body.len() && !body[current.end..].trim().is_empty() {
                starts.push(current.end);
            }
        } else if !body[current.start..].trim().is_empty() {
            starts.push(current.start);
        }
    }
    starts.sort_unstable();
    starts.dedup();
    starts
}

fn universal_claim(text: &str) -> bool {
    if UNIVERSAL_MARKERS
        .iter()
        .any(|marker| text.contains(marker))
    {
        return true;
    }
    let lower = text.to_lowercase();
    ["all ", "every ", "always", "never"]
        .iter()
        .any(|marker| lower.contains(marker))
}

fn limited_excerpt(content: &str) -> bool {
    let lower = content.to_lowercase();
    LIMIT_MARKERS.iter().any(|marker| lower.contains(marker))
}

fn char_offset(text: &str, byte: usize) -> usize {
    text[..byte].chars().count()
}

/// The cited original text a failing check rests on: bounded per excerpt,
/// deduplicated, never the whole chunk. This is what "附原始值" renders.
const MAX_ORIGINAL_CHARS: usize = 240;
const MAX_ORIGINAL_EXCERPTS: usize = 2;

fn original_excerpts(scope: &[&ClaimEvidence<'_>]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in scope {
        let text = item.content.trim();
        if text.is_empty() {
            continue;
        }
        let bounded = text.chars().take(MAX_ORIGINAL_CHARS).collect::<String>();
        if !out.iter().any(|existing| existing == &bounded) {
            out.push(bounded);
        }
        if out.len() >= MAX_ORIGINAL_EXCERPTS {
            break;
        }
    }
    out
}

fn push_reason(reasons: &mut Vec<String>, reason: String) {
    if !reasons.contains(&reason) {
        reasons.push(reason);
    }
}

fn direction_reason(review: DirectionReview) -> Option<String> {
    match review {
        DirectionReview::Supported => None,
        DirectionReview::Opposite => {
            Some("该主张的方向或否定与引用原文相反，需核对".to_owned())
        }
        DirectionReview::Significance => Some(
            "该主张的统计显著性（显著/不显著）与引用原文相反，需核对".to_owned(),
        ),
        DirectionReview::Ambiguous(detail) => {
            Some(format!("已找到相关原文，待确认：{detail}"))
        }
    }
}

/// Check every claim of one section body. Claims without a measurement or an
/// unconditional statement carry nothing the deterministic gate can verify and
/// produce no row; the section's citation-level state still applies to them.
pub(crate) fn gate_section(
    block: &str,
    body: &str,
    evidence: &[ClaimEvidence<'_>],
) -> Vec<ClaimCheck> {
    let tokens = tokenize(body);
    let starts = claim_starts(body, &tokens);
    let mut checks = Vec::new();
    for (index, start) in starts.iter().enumerate() {
        let end = starts.get(index + 1).copied().unwrap_or(body.len());
        if end <= *start {
            continue;
        }
        let text = &body[*start..end];
        let range_tokens = tokens
            .iter()
            .filter(|token| token.start >= *start && token.end <= end)
            .collect::<Vec<_>>();
        let has_values = range_tokens.iter().any(|token| !token.is_label());
        let universal = universal_claim(text);
        if !has_values && !universal {
            // A direction claim without a number is still checkable: an
            // explicit opposite polarity to its own citation must be caught.
            let mut anchors = Vec::new();
            for token in &range_tokens {
                if let Item::Label(label) = token.item
                    && !anchors.contains(&label)
                {
                    anchors.push(label);
                }
            }
            let scope = evidence
                .iter()
                .filter(|item| anchors.contains(&item.label))
                .collect::<Vec<_>>();
            let directions = scope
                .iter()
                .map(|item| item.content)
                .collect::<Vec<_>>();
            if let Some(reason) =
                direction_reason(review_report_direction(text, &directions))
            {
                checks.push(ClaimCheck {
                    block: block.to_owned(),
                    span: ClaimSpan {
                        start: char_offset(body, *start),
                        end: char_offset(body, end),
                    },
                    text: text.to_owned(),
                    anchors,
                    citation_resolved: true,
                    span_present: true,
                    fact_supported: false,
                    state: "needs_review".into(),
                    reason,
                    original_excerpts: original_excerpts(&scope),
                });
            }
            continue;
        }

        let mut anchors = Vec::new();
        for token in &range_tokens {
            if let Item::Label(label) = token.item
                && !anchors.contains(&label)
            {
                anchors.push(label);
            }
        }
        let scope = if anchors.is_empty() {
            evidence.iter().collect::<Vec<_>>()
        } else {
            evidence
                .iter()
                .filter(|item| anchors.contains(&item.label))
                .collect::<Vec<_>>()
        };
        let mut citation_resolved = !anchors.is_empty()
            && anchors
                .iter()
                .all(|label| evidence.iter().any(|item| item.label == *label));
        let mut fact_supported = true;
        let mut span_present = true;
        let mut reasons: Vec<String> = Vec::new();

        if has_values {
            if anchors.is_empty() {
                citation_resolved = false;
                fact_supported = false;
                push_reason(
                    &mut reasons,
                    "该数值主张没有自己的引用编号，无法核对".to_owned(),
                );
            }
            for token in range_tokens.iter().filter(|token| !token.is_label()) {
                let raw = &body[token.start..token.end];
                if !scope.iter().any(|item| item.content.contains(raw)) {
                    span_present = false;
                }
            }
            let runs = group_runs(&range_tokens);
            if !anchors.is_empty() {
                let mut index = 0;
                while index < runs.len() {
                    let first = &runs[index];
                    let Some(second) = runs.get(index + 1) else {
                        if first.iter().any(|token| !token.is_label()) {
                            fact_supported = false;
                            push_reason(
                                &mut reasons,
                                "数值缺少配对的引用编号，无法核对".to_owned(),
                            );
                        }
                        break;
                    };
                    let (labels, values) = if first[0].is_label() {
                        (first, second)
                    } else {
                        (second, first)
                    };
                    let value_text = &body[values[0].start..values[values.len() - 1].end];
                    for token in labels {
                        let Item::Label(label) = token.item else {
                            continue;
                        };
                        match evidence.iter().find(|item| item.label == label) {
                            Some(item) => {
                                if verify_report_block(value_text, &[item.content]).is_err() {
                                    fact_supported = false;
                                    push_reason(
                                        &mut reasons,
                                        format!("正文数值与引用 [{label}] 的原文不符"),
                                    );
                                }
                                // The number can exist in the excerpt yet be bound
                                // to another object: "乙设备延迟 42 ms" against a
                                // source that only measured 甲设备 at 42 ms.
                                let segment = value_segment(
                                    body,
                                    values[0].start,
                                    values[values.len() - 1].end,
                                );
                                match review_report_bindings(segment, &[item.content]) {
                                    Ok(BindingReview::Supported) => {}
                                    Ok(BindingReview::Missing(anchors)) => {
                                        fact_supported = false;
                                        push_reason(
                                            &mut reasons,
                                            format!(
                                                "正文数值没有绑定到引用 [{label}] 原文中的同一对象或条件：{}",
                                                anchors.join("、")
                                            ),
                                        );
                                    }
                                    Ok(BindingReview::Ambiguous(anchors)) => {
                                        fact_supported = false;
                                        push_reason(
                                            &mut reasons,
                                            format!(
                                                "已找到相关原文，待确认：同一数值在引用 [{label}] 原文中对应多个对象或条件（{}）",
                                                anchors.join("、")
                                            ),
                                        );
                                    }
                                    Err(_) => {
                                        fact_supported = false;
                                        push_reason(
                                            &mut reasons,
                                            format!("正文数值没有绑定到引用 [{label}] 原文中的同一对象"),
                                        );
                                    }
                                }
                            }
                            None => {
                                citation_resolved = false;
                                fact_supported = false;
                                push_reason(
                                    &mut reasons,
                                    format!("引用 [{label}] 在本节没有可核对的证据"),
                                );
                            }
                        }
                    }
                    index += 2;
                }
            }
        }

        // A numeric claim can also reverse a direction or drop a negation
        // ("缓存把准确率提高到 98%" against "未发现提高"). The number check is
        // necessary but not sufficient; an explicit opposite direction still
        // keeps the claim out of the trusted state.
        if citation_resolved && !scope.is_empty() {
            let excerpts = scope.iter().map(|item| item.content).collect::<Vec<_>>();
            if let Some(reason) = direction_reason(review_report_direction(text, &excerpts)) {
                fact_supported = false;
                push_reason(&mut reasons, reason);
            }
        }

        if universal {
            if anchors.is_empty() {
                citation_resolved = false;
                fact_supported = false;
                push_reason(
                    &mut reasons,
                    "该无条件主张没有自己的引用编号，无法核对".to_owned(),
                );
            }
            if scope.iter().any(|item| limited_excerpt(item.content)) {
                fact_supported = false;
                push_reason(
                    &mut reasons,
                    "引用原文含有不能外推的限定，该主张却是无条件表述".to_owned(),
                );
            }
        }

        let state = if citation_resolved && fact_supported {
            "supported"
        } else {
            "needs_review"
        };
        let originals = if state == "supported" {
            Vec::new()
        } else {
            original_excerpts(&scope)
        };
        checks.push(ClaimCheck {
            block: block.to_owned(),
            span: ClaimSpan {
                start: char_offset(body, *start),
                end: char_offset(body, end),
            },
            text: text.to_owned(),
            anchors,
            citation_resolved,
            span_present,
            fact_supported,
            state: state.into(),
            reason: if reasons.is_empty() {
                "数值与引用原文一致".to_owned()
            } else {
                reasons.join("；")
            },
            original_excerpts: originals,
        });
    }
    checks
}

/// Group consecutive same-kind tokens ("A 42 ms [1] B 900 ms [2]" keeps the
/// citation runs attached to the measurement run on their side).
/// The clause segment a value sits in, from the nearest clause boundary up to
/// and including the value. Binding checks need this surrounding text: a bare
/// value loses the object it was bound to ("乙设备延迟 42 ms" reduced to
/// "42 ms" can no longer be told apart from "甲设备延迟 42 ms").
fn value_segment(body: &str, start: usize, end: usize) -> &str {
    let mut begin = start;
    while begin > 0 && start - begin < 60 {
        let mut cursor = begin;
        let mut found = false;
        while cursor > 0 {
            cursor -= 1;
            if !body.is_char_boundary(cursor) {
                continue;
            }
            let character = body[cursor..].chars().next().unwrap_or_default();
            if matches!(character, '。' | '；' | '！' | '？' | '\n' | '|' | '，' | '、' | ';' | '!' | '?' | ',' | '.')
            {
                begin = cursor + character.len_utf8();
                found = true;
                break;
            }
            if start - cursor >= 60 {
                begin = cursor;
                found = true;
                break;
            }
        }
        if found {
            break;
        }
        begin = 0;
    }
    let begin = if body.is_char_boundary(begin) { begin } else { start };
    &body[begin..end]
}

fn group_runs<'a>(tokens: &[&'a Token]) -> Vec<Vec<&'a Token>> {
    let mut runs: Vec<Vec<&Token>> = Vec::new();
    for token in tokens {
        match runs.last_mut() {
            Some(run) if run[0].is_label() == token.is_label() => run.push(token),
            _ => runs.push(vec![*token]),
        }
    }
    runs
}

fn sentence_around(text: &str, needle: &str) -> String {
    let Some(at) = text.find(needle) else {
        return text.trim().to_owned();
    };
    let start = text[..at]
        .char_indices()
        .rev()
        .find(|(_, character)| boundary(*character))
        .map(|(index, character)| index + character.len_utf8())
        .unwrap_or(0);
    let after = at + needle.len();
    let end = text[after..]
        .char_indices()
        .find(|(_, character)| boundary(*character))
        .map(|(index, character)| after + index + character.len_utf8())
        .unwrap_or(text.len());
    text[start..end].trim().to_owned()
}

/// Limitations stated by the cited excerpts but repeated in none of the report
/// sections. Recomputed on read, so an older revision that never stored the
/// information is still reported honestly and nothing is written back.
pub(crate) fn missing_limits(
    section_bodies: &[&str],
    evidence: &[ClaimEvidence<'_>],
) -> Vec<MissingLimit> {
    let mut out = Vec::new();
    for item in evidence {
        let lower = item.content.to_lowercase();
        for phrase in LIMIT_MARKERS {
            if !lower.contains(phrase) {
                continue;
            }
            if section_bodies
                .iter()
                .any(|body| body.to_lowercase().contains(phrase))
            {
                continue;
            }
            out.push(MissingLimit {
                label: item.label,
                source_title: item.source_title.to_owned(),
                phrase: (*phrase).to_owned(),
                text: sentence_around(item.content, phrase),
            });
        }
    }
    out.sort_by(|a, b| (a.label, &a.phrase).cmp(&(b.label, &b.phrase)));
    out.dedup_by(|a, b| a.label == b.label && a.phrase == b.phrase);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence<'a>(label: usize, content: &'a str) -> ClaimEvidence<'a> {
        ClaimEvidence {
            label,
            source_title: "设备 A",
            content,
        }
    }

    #[test]
    fn a_contradicted_measurement_is_not_trusted_but_keeps_its_span() {
        let body = "本实验测得延迟 98765 ms。[1] 所有设备均满足此标准。";
        let checks = gate_section("sec-1", body, &[evidence(1, "本实验测得延迟 42 ms。只测了一台设备，不能外推。")]);
        assert_eq!(checks.len(), 2);
        let wrong = &checks[0];
        assert!(wrong.text.contains("98765"));
        assert!(wrong.citation_resolved);
        assert!(!wrong.span_present);
        assert!(!wrong.fact_supported);
        assert!(!wrong.trusted());
        assert_eq!(wrong.anchors, vec![1]);
        let span_text = body
            .chars()
            .skip(wrong.span.start)
            .take(wrong.span.end - wrong.span.start)
            .collect::<String>();
        assert_eq!(span_text, wrong.text);
        let extrapolation = &checks[1];
        assert!(extrapolation.text.contains("所有设备"));
        assert!(!extrapolation.fact_supported);
        assert!(!extrapolation.trusted());
    }

    #[test]
    fn a_supported_measurement_stays_trusted_and_separates_span_from_fact() {
        let checks = gate_section(
            "sec-1",
            "本实验测得延迟 42 ms。[1]",
            &[evidence(1, "本实验测得延迟 42 ms。只测了一台设备，不能外推。")],
        );
        assert_eq!(checks.len(), 1);
        assert!(checks[0].citation_resolved);
        assert!(checks[0].span_present);
        assert!(checks[0].fact_supported);
        assert!(checks[0].trusted());

        // A unit conversion is fact-supported even though the literal span is
        // a different one: that is why the two results are separate.
        let converted = gate_section(
            "sec-1",
            "延迟为 0.042 s。[1]",
            &[evidence(1, "本实验测得延迟 42 ms。")],
        );
        assert!(converted[0].fact_supported);
        assert!(!converted[0].span_present);
    }

    #[test]
    fn a_measurement_without_its_own_citation_is_uncheckable() {
        let checks = gate_section(
            "sec-1",
            "真实延迟为 98765 ms。",
            &[evidence(1, "本实验测得延迟 42 ms。")],
        );
        assert_eq!(checks.len(), 1);
        assert!(!checks[0].citation_resolved);
        assert!(!checks[0].fact_supported);
        assert!(!checks[0].trusted());
    }

    #[test]
    fn a_value_bound_to_the_wrong_object_is_not_trusted() {
        let source = "甲设备延迟 42 ms。乙设备延迟 73 ms。";
        let checks = gate_section(
            "sec-1",
            "乙设备延迟 42 ms。[1]",
            &[evidence(1, source)],
        );
        assert_eq!(checks.len(), 1);
        assert!(!checks[0].trusted());
        assert!(!checks[0].fact_supported);
        assert!(checks[0].reason.contains("对象"), "the reason names the object binding: {}", checks[0].reason);

        let control = gate_section("sec-1", "乙设备延迟 73 ms。[1]", &[evidence(1, source)]);
        assert_eq!(control.len(), 1);
        assert!(control[0].trusted(), "the correctly bound value stays a supported control");
    }

    #[test]
    fn a_reversed_finding_is_not_trusted_even_without_a_number() {
        let checks = gate_section(
            "sec-1",
            "实验发现缓存能提高准确率。[1]",
            &[evidence(1, "实验未发现缓存能提高准确率。只测了两台设备，不能外推。")],
        );
        assert_eq!(checks.len(), 1);
        assert!(!checks[0].trusted());
        assert!(!checks[0].fact_supported);
        assert!(checks[0].anchors.contains(&1));
        assert!(checks[0].reason.contains("方向") || checks[0].reason.contains("否定"));

        // The correct negative wording against the same source stays a normal
        // supported control.
        let control = gate_section(
            "sec-1",
            "实验未发现缓存能提高准确率。[1]",
            &[evidence(1, "实验未发现缓存能提高准确率。只测了两台设备，不能外推。")],
        );
        assert!(control.is_empty(), "a claim without a number or universal wording is not gated when it agrees: {control:?}");
    }

    #[test]
    fn a_missing_limitation_is_reported_once_the_report_omits_it() {
        let missing = missing_limits(
            &["本实验测得延迟 42 ms。[1]"],
            &[evidence(1, "本实验测得延迟 42 ms。只测了一台设备，不能外推。")],
        );
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].phrase, "不能外推");
        assert_eq!(missing[0].label, 1);
        assert!(missing[0].text.contains("只测了一台设备"));

        let present = missing_limits(
            &["本实验测得延迟 42 ms。[1]", "只测了一台设备，不能外推。[1]"],
            &[evidence(1, "本实验测得延迟 42 ms。只测了一台设备，不能外推。")],
        );
        assert!(present.is_empty());
    }

    #[test]
    fn latin_condition_round_and_english_mismatches_are_named_in_the_reason() {
        let cases = [
            ("甲设备耗时 42 ms。乙设备耗时 73 ms。", "乙设备耗时 42 ms。[1]", "乙设备"),
            ("设备 A 延迟 42 ms，设备 B 延迟 73 ms。", "设备 B 延迟 42 ms。[1]", "设备 B"),
            ("低负载下延迟 42 ms，高负载下延迟 73 ms。", "高负载下延迟 42 ms。[1]", "高负载"),
            ("首轮读数为 42 ms，第二轮读数为 73 ms。", "第二轮读数为 42 ms。[1]", "第二轮"),
            (
                "Latency was 42 ms for Model A and 73 ms for Model B.",
                "Model B 的延迟为 42 ms。[1]",
                "Model B",
            ),
        ];
        for (source, body, anchor) in cases {
            let checks = gate_section("sec-1", body, &[evidence(1, source)]);
            assert_eq!(checks.len(), 1, "{anchor}");
            assert!(!checks[0].trusted(), "{anchor}: {}", checks[0].reason);
            assert!(
                checks[0].reason.contains(anchor),
                "{anchor}: the reason names the object/condition: {}",
                checks[0].reason
            );
        }
        for (source, body) in [
            ("设备 A 延迟 42 ms，设备 B 延迟 73 ms。", "设备 B 延迟 73 ms。[1]"),
            ("低负载下延迟 42 ms，高负载下延迟 73 ms。", "高负载下延迟 73 ms。[1]"),
            ("首轮读数为 42 ms，第二轮读数为 73 ms。", "第二轮读数为 73 ms。[1]"),
            (
                "Latency was 42 ms for Model A and 73 ms for Model B.",
                "Model B 的延迟为 73 ms。[1]",
            ),
        ] {
            let checks = gate_section("sec-1", body, &[evidence(1, source)]);
            assert_eq!(checks.len(), 1);
            assert!(checks[0].trusted(), "{}: {}", body, checks[0].reason);
        }
    }

    #[test]
    fn an_unanchored_claim_over_multiple_candidates_asks_for_confirmation() {
        let source = "甲设备延迟 42 ms。乙设备延迟 42 ms。";
        let checks = gate_section("sec-1", "延迟为 42 ms。[1]", &[evidence(1, source)]);
        assert_eq!(checks.len(), 1);
        assert!(!checks[0].trusted());
        assert!(
            checks[0].reason.starts_with("已找到相关原文，待确认"),
            "{}",
            checks[0].reason
        );
        let single = gate_section(
            "sec-1",
            "延迟为 42 ms。[1]",
            &[evidence(1, "甲设备延迟 42 ms。乙设备延迟 73 ms。")],
        );
        assert!(single[0].trusted());
    }

    #[test]
    fn metric_bound_direction_and_significance_keep_their_own_reasons() {
        let source = "更新后，准确率提高，内存占用降低。";
        let supported = gate_section("sec-1", "准确率提高。[1]", &[evidence(1, source)]);
        assert!(supported.iter().all(|check| check.trusted()));
        let reversed = gate_section("sec-1", "准确率降低。[1]", &[evidence(1, source)]);
        assert_eq!(reversed.len(), 1);
        assert!(!reversed[0].trusted());
        assert!(reversed[0].reason.contains("方向") || reversed[0].reason.contains("否定"));

        let ambiguous = gate_section(
            "sec-1",
            "提高。[1]",
            &[evidence(1, "甲组准确率提高，乙组准确率降低。")],
        );
        assert_eq!(ambiguous.len(), 1);
        assert!(!ambiguous[0].trusted());
        assert!(
            ambiguous[0].reason.starts_with("已找到相关原文，待确认"),
            "{}",
            ambiguous[0].reason
        );
        assert!(!ambiguous[0].reason.contains("相反"));

        let significance = gate_section(
            "sec-1",
            "两组的响应时间差异显著。[1]",
            &[evidence(1, "两组的响应时间差异不显著。")],
        );
        assert_eq!(significance.len(), 1);
        assert!(!significance[0].trusted());
        assert!(
            significance[0].reason.contains("统计") || significance[0].reason.contains("显著性"),
            "{}",
            significance[0].reason
        );
    }
}

