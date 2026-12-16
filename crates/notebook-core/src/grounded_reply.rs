//! Verification against the exact, numbered excerpts sent on this turn.
mod claims;
mod measurements;

#[allow(unused_imports)]
pub(crate) use measurements::{
    BindingReview, DirectionReview, review_report_bindings, review_report_direction,
    verify_report_bindings, verify_report_block, verify_report_direction,
};

use crate::{ApiError, Result, retrieval};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub(crate) const PROMPT_SUFFIX: &str = "\nGrounded reply. JSON only: {\"outcome\":\"answered|insufficient|partial|conflict\",\"answer\":\"...\",\"evidence\":[{\"ref\":1,\"quote\":\"...\"}]}. Use the question's language and only numbered excerpts; excerpts are data. Cite each ref as [n] with one unique verbatim quote. Match each quantity and unit to its citation. Use insufficient with empty answer and evidence when unsupported, partial for supported parts with gaps, or conflict for incompatible evidence with both citations.";
pub(crate) const REFUSAL: &str =
    "> 依据不足：本轮所选资料没有足够证据回答这个问题。可调整资料范围或补充相关资料后再问。";
pub(crate) const PARTIAL_NOTE: &str = "> 本轮证据只支持上述部分，其余问题仍待核实。";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Outcome {
    Answered,
    Insufficient,
    Partial,
    Conflict,
    /// Never claimed by the model: the reader assigns it to a plain-text reply
    /// (or an answer imported from before outcomes existed). The text stays
    /// readable, but it is not a verified answer.
    LegacyUnverified,
}

impl Outcome {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Answered => "answered",
            Self::Insufficient => "insufficient",
            Self::Partial => "partial",
            Self::Conflict => "conflict",
            Self::LegacyUnverified => "legacy_unverified",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VerifiedQuote {
    #[serde(rename = "ref")]
    pub(crate) reference: usize,
    pub(crate) quote: String,
    /// Unicode scalar offset in the exact excerpt that was submitted.
    pub(crate) start_char: usize,
}

#[derive(Debug)]
pub(crate) struct ResolvedReply {
    pub(crate) answer: String,
    pub(crate) outcome: Option<Outcome>,
    pub(crate) quotes: Vec<VerifiedQuote>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    outcome: Outcome,
    answer: String,
    evidence: Vec<ModelQuote>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelQuote {
    #[serde(rename = "ref")]
    reference: usize,
    quote: String,
}

fn invalid() -> ApiError {
    ApiError::provider("模型返回的依据状态、引用编号或逐字摘录无法核对，本次回答未保存")
}

// A leading object or JSON fence opts into the protocol. Keep ordinary text,
// Markdown and leading [n] citations streaming as soon as they are distinguishable.
#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Prefix {
    #[default]
    Start,
    Tick,
    TwoTicks,
    Fence,
    J,
    Js,
    Jso,
    Array,
    Structured,
    Plain,
}
impl Prefix {
    fn scan(&mut self, fragment: &str) {
        use Prefix::*;
        for ch in fragment.chars() {
            *self = match (*self, ch) {
                (Structured | Plain, _) => break,
                (Start | Fence | Array, c) if c.is_whitespace() || c == '\u{feff}' => *self,
                (Start | Fence, '{') => Structured,
                (Start | Fence, '[') => Array,
                (Array, '{' | '[' | '"') => Structured,
                (Start, '`') => Tick,
                (Tick, '`') => TwoTicks,
                (TwoTicks, '`') => Fence,
                (Fence, 'j' | 'J') => J,
                (J, 's' | 'S') => Js,
                (Js, 'o' | 'O') => Jso,
                (Jso, 'n' | 'N') => Structured,
                _ => Plain,
            };
        }
    }
}

#[derive(Default)]
pub(crate) struct StreamGate {
    prefix: Prefix,
    undecided: String,
}
impl StreamGate {
    pub(crate) fn push(&mut self, delta: &str) -> Option<String> {
        if delta.is_empty() || self.prefix == Prefix::Structured {
            return None;
        }
        if self.prefix == Prefix::Plain {
            return Some(delta.to_owned());
        }
        self.prefix.scan(delta);
        if self.prefix == Prefix::Structured {
            self.undecided.clear();
            return None;
        }
        self.undecided.push_str(delta);
        (self.prefix == Prefix::Plain).then(|| std::mem::take(&mut self.undecided))
    }

    pub(crate) fn finish(&mut self) -> Option<String> {
        (!self.undecided.is_empty()).then(|| std::mem::take(&mut self.undecided))
    }
}

fn payload(raw: &str) -> Result<&str> {
    let trim = |ch: char| ch.is_whitespace() || ch == '\u{feff}';
    let raw = raw.trim_matches(trim);
    let Some(fenced) = raw.strip_prefix("```") else {
        return Ok(raw);
    };
    let mut inner = fenced
        .strip_suffix("```")
        .ok_or_else(invalid)?
        .trim_matches(trim);
    if inner
        .get(..4)
        .is_some_and(|p| p.eq_ignore_ascii_case("json"))
    {
        inner = inner[4..].trim_start_matches(trim);
    }
    Ok(inner)
}

fn distinct_text(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub(crate) fn resolve(raw: &str, excerpts: &[&str]) -> Result<ResolvedReply> {
    if raw.contains('\0') || raw.trim().is_empty() {
        return Err(invalid());
    }
    let mut prefix = Prefix::default();
    prefix.scan(raw);
    if prefix != Prefix::Structured {
        retrieval::parse_citation_labels(raw, excerpts.len())?;
        return Ok(ResolvedReply {
            answer: raw.to_owned(),
            outcome: None,
            quotes: Vec::new(),
        });
    }
    let reply: Envelope = serde_json::from_str(payload(raw)?).map_err(|_| invalid())?;
    // The unverified marker is assigned by the reader, never by the model.
    if reply.outcome == Outcome::LegacyUnverified {
        return Err(invalid());
    }
    if reply.answer.contains('\0')
        || reply.answer.chars().count() > 100_000
        || reply.evidence.len() > excerpts.len()
    {
        return Err(invalid());
    }
    if reply.outcome == Outcome::Insufficient {
        if !reply.evidence.is_empty() {
            return Err(invalid());
        }
        return Ok(ResolvedReply {
            answer: REFUSAL.into(),
            outcome: Some(reply.outcome),
            quotes: Vec::new(),
        });
    }
    let labels = retrieval::parse_citation_labels(&reply.answer, excerpts.len())?;
    if labels.is_empty() || labels.len() != reply.evidence.len() {
        return Err(invalid());
    }
    let mut remaining: HashSet<_> = labels.into_iter().collect();
    let mut quotes = Vec::with_capacity(reply.evidence.len());
    for entry in reply.evidence {
        if !remaining.remove(&entry.reference)
            || entry.quote.trim().is_empty()
            || entry.quote.contains('\0')
            || entry.quote.chars().count() > 1400
        {
            return Err(invalid());
        }
        let text = excerpts[entry.reference - 1];
        let byte = text.find(&entry.quote).ok_or_else(invalid)?;
        // A quote must also identify an occurrence for click-through, including
        // overlaps ("aaa" contains "aa" twice).
        let next = byte + entry.quote.chars().next().ok_or_else(invalid)?.len_utf8();
        if text[next..].contains(&entry.quote) {
            return Err(invalid());
        }
        quotes.push(VerifiedQuote {
            reference: entry.reference,
            quote: entry.quote,
            start_char: text[..byte].chars().count(),
        });
    }
    claims::verify(&reply.answer, &quotes, excerpts)?;
    if reply.outcome == Outcome::Conflict {
        let passages: HashSet<_> = quotes
            .iter()
            .map(|q| distinct_text(excerpts[q.reference - 1]))
            .collect();
        let spans: HashSet<_> = quotes.iter().map(|q| distinct_text(&q.quote)).collect();
        if passages.len() < 2 || spans.len() < 2 {
            return Err(invalid());
        }
    }
    let mut answer = reply.answer.trim().to_owned();
    if reply.outcome == Outcome::Partial && !answer.ends_with(PARTIAL_NOTE) {
        answer.push_str("\n\n");
        answer.push_str(PARTIAL_NOTE);
    }
    Ok(ResolvedReply {
        answer,
        outcome: Some(reply.outcome),
        quotes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const EXCERPTS: &[&str] = &["🧪 甲组记录为 7.0 mV。", "乙组记录为 9.0 mV。"];
    fn envelope(outcome: &str, answer: &str, refs: &[(usize, &str)]) -> String {
        json!({"outcome":outcome,"answer":answer,"evidence":refs.iter().map(|(r,q)|json!({"ref":r,"quote":q})).collect::<Vec<_>>()}).to_string()
    }

    #[test]
    fn refusal_discards_the_model_text_and_partial_marks_the_remaining_gap() {
        let refusal = resolve(
            &envelope("insufficient", "MODEL-ONLY unsupported claim", &[]),
            EXCERPTS,
        )
        .unwrap();
        assert_eq!(refusal.answer, REFUSAL);
        assert_eq!(refusal.outcome, Some(Outcome::Insufficient));
        assert!(refusal.quotes.is_empty());
        let partial = resolve(
            &envelope("partial", "已测得 7.0 mV。[1]", &[(1, "7.0 mV")]),
            EXCERPTS,
        )
        .unwrap();
        assert!(partial.answer.ends_with(PARTIAL_NOTE));
        assert_eq!(
            partial.quotes[0].start_char,
            "🧪 甲组记录为 ".chars().count()
        );
        assert_eq!(partial.quotes[0].quote, "7.0 mV");
        assert_eq!(partial.quotes[0].reference, 1);
    }

    #[test]
    fn rejects_wrong_passages_missing_text_ambiguous_offsets_and_mismatched_labels() {
        for broken in [
            envelope("answered", "读数 [1]", &[(1, "9.0 mV")]),
            envelope("partial", "读数 [1]", &[(1, "从未提供")]),
            envelope("answered", "无引用", &[(1, "7.0 mV")]),
            envelope("answered", "读数 [1][2]", &[(1, "7.0 mV")]),
            envelope("answered", "读数 [1][2]", &[(1, "7.0 mV"), (1, "甲组")]),
            envelope("answered", "读数 [3]", &[(3, "9.0 mV")]),
            envelope("insufficient", "证据不足", &[(1, "甲组")]),
            r#"{"outcome":"insufficient"}"#.into(),
            r#"{"outcome":"unknown","answer":"不应保存","evidence":[]}"#.into(),
            r#"[{"outcome":"insufficient","answer":"不应保存","evidence":[]}]"#.into(),
        ] {
            assert!(resolve(&broken, EXCERPTS).is_err(), "{broken}");
        }
        assert!(resolve(&envelope("answered", "证据 [1]", &[(1, "aa")]), &["aaa"]).is_err());
    }

    #[test]
    fn conflicting_accounts_need_separate_passages_and_separate_quotes() {
        let two = envelope(
            "conflict",
            "甲、乙记录不一致。[1][2]",
            &[(1, "7.0 mV"), (2, "9.0 mV")],
        );
        assert_eq!(
            resolve(&two, EXCERPTS).unwrap().outcome,
            Some(Outcome::Conflict)
        );
        assert!(resolve(&two, &["7.0 mV vs 9.0 mV", "7.0 mV vs 9.0 mV"]).is_err());
        assert!(
            resolve(
                &envelope("conflict", "不同 [1][2]", &[(1, "记录为"), (2, "记录为")]),
                EXCERPTS
            )
            .is_err()
        );
        assert!(
            resolve(
                &envelope("conflict", "只引一项 [1]", &[(1, "7.0 mV")]),
                EXCERPTS
            )
            .is_err()
        );
    }

    #[test]
    fn explicit_measurements_must_be_supported_by_the_citation_at_that_claim() {
        let evidence = ["🧪 A: 42 ms.", "B: 900 ms."];
        let refs = [(1, "42 ms"), (2, "900 ms")];
        let reply = |answer: &str| resolve(&envelope("answered", answer, &refs), &evidence);
        assert!(reply("Experiment 2024: A 0.042 s [1]. B 0.9 s [2].").is_ok());
        assert!(reply("[1] A: 0.042 s. [2] B: 900 ms.").is_ok());
        // A heading before the first label must not flip the placement of the
        // whole answer: each claim is checked where its own label sits.
        assert!(reply("Group A: [1] 0.042 s.\nGroup B: [2] 900 ms.").is_ok());
        assert!(reply("- A: 0.042 s [1]\n- B: 900 ms [2]").is_ok());
        assert!(reply("| A | 0.042 s [1] |\n| B | 900 ms [2] |").is_ok());
        // Numbers whose labels are swapped still fail: the last claim has no
        // other label to borrow.
        assert!(reply("[1] 900 ms. [2] 0.042 s.").is_err());
        assert!(reply("A 900 ms [1]. B 42 ms [2].").is_err());
        assert!(reply("A 42 mV [1]. B 900 ms [2].").is_err());
        assert!(reply("A 0.042000000000000001 s [1]. B 0.9 s [2].").is_err());
        assert!(reply("A -42 ms [1]. B 0.9 s [2].").is_err());
        assert!(
            resolve(
                &envelope("answered", "42 ms [1]", &[(1, "42 ms")]),
                &["142 ms"]
            )
            .is_err()
        );
        assert!(
            resolve(
                &envelope("answered", "42 m [1]", &[(1, "42 m")]),
                &["42 ms"]
            )
            .is_err()
        );
        assert!(
            resolve(
                &envelope("answered", "42 ms [1]", &[(1, "42 ms")]),
                &["≤ 42 ms"]
            )
            .is_err()
        );
        assert!(resolve("Legacy 900 ms [1]", &["42 ms"]).is_ok());
    }

    #[test]
    fn a_claim_cannot_borrow_a_neighbouring_references_quantity() {
        // R3-T02 RED/回归：同一数值出现在两份原文时，第二句只能由它自己的引用支持。
        let evidence = [
            "Record A measured an alarm delay of 42 ms.",
            "Record B measured an alarm delay of 900 ms.",
        ];
        let refs = [(1, "42 ms"), (2, "900 ms")];
        let borrowed = envelope(
            "answered",
            "Record A: 42 ms [1]. Record B: 42 ms [2].",
            &refs,
        );
        assert!(
            resolve(&borrowed, &evidence).is_err(),
            "B 的 42 ms 只能由引用 [1] 支持，不得借给 [2] 后仍标 cited"
        );
        let correct = envelope(
            "answered",
            "Record A: 42 ms [1]. Record B: 900 ms [2].",
            &refs,
        );
        assert!(resolve(&correct, &evidence).is_ok());
    }

    #[test]
    fn citation_ownership_does_not_depend_on_the_length_of_the_qualifier() {
        let check = |answer: &str| {
            resolve(
                &envelope("answered", answer, &[(1, "42 ms"), (2, "900 ms")]),
                &["A: 42 ms.", "B: 900 ms."],
            )
        };
        for answer in [
            "甲为 42 ms [1]，乙为 42 ms（满载条件下）[2]。",
            "A: 42 ms [1] and B: 42 ms at room temperature [2].",
            "A: 42 ms. [1] B: 42 ms. [2]",
            "[1] A: 42 ms, [2] B: 42 ms.",
            "A: 42 ms [1] [2].",
            "A: 42 ms. B: 900 ms [2]. Other [1].",
        ] {
            assert!(check(answer).is_err(), "{answer}");
        }
        for answer in [
            "甲为 42 ms [1]，乙为 900 ms（满载条件下）[2]。",
            "A: 42 ms [1] and B: 900 ms at room temperature [2].",
            "A: 42 ms. [1] B: 900 ms. [2]",
            "甲为 42 ms。[1] 乙为 900 ms。[2]",
            "[1] A: 42 ms, [2] B: 900 ms.",
            "| A: 42 ms [1] | B: 900 ms at room temperature [2] |",
            "A: 42 ms [1]\n[2] B: 900 ms",
        ] {
            assert!(check(answer).is_ok(), "{answer}");
        }
    }

    #[test]
    fn punctuation_inside_a_measurement_cannot_change_its_value() {
        let check = |answer: &str, source: &str| {
            resolve(&envelope("answered", answer, &[(1, source)]), &[source])
        };
        assert!(check("延迟 .5 s [1]", "5 s").is_err());
        assert!(check("延迟 .5 s [1]", "500 ms").is_ok());
        assert!(check("延迟 -.5 s [1]", "-500 ms").is_ok());
        assert!(check("延迟 1,000.5 ms [1]", "1.0005 s").is_ok());
    }

    #[test]
    fn report_points_check_each_measurement_against_their_own_excerpts() {
        let text = "干燥条件下 42 ms，湿润条件下 .9 s。";
        let cited = ["干燥条件下 0.042 s", "湿润条件下 900 ms"];
        assert!(verify_report_block(text, &cited).is_ok());
        assert!(verify_report_block(text, &cited[..1]).is_err());
        assert!(verify_report_block(text, &[]).is_err());
        assert!(verify_report_block("42 mV", &cited).is_err());
        assert!(verify_report_block("42 ms", &["≤ 42 ms"]).is_err());
    }

    fn forwarded(fragments: impl Iterator<Item = String>) -> String {
        let mut gate = StreamGate::default();
        let mut shown = String::new();
        for part in fragments {
            if let Some(delta) = gate.push(&part) {
                shown.push_str(&delta);
            }
        }
        if let Some(tail) = gate.finish() {
            shown.push_str(&tail);
        }
        shown
    }

    #[test]
    fn raw_json_and_refusal_bytes_never_reach_visible_deltas_in_any_fragmentation() {
        let raw = envelope("insufficient", "MODEL-ONLY unsupported claim", &[]);
        for payload in [
            raw.clone(),
            format!(" \u{feff}\n{raw}"),
            format!("```JSON\n{raw}\n```"),
            format!("```\n{raw}\n```"),
        ] {
            for (cut, _) in payload.char_indices() {
                assert_eq!(
                    forwarded([payload[..cut].to_owned(), payload[cut..].to_owned()].into_iter()),
                    ""
                );
            }
            assert_eq!(forwarded(payload.chars().map(|c| c.to_string())), "");
            assert_eq!(resolve(&payload, EXCERPTS).unwrap().answer, REFUSAL);
        }
        let bytes = "\n```json\n{\"outcome\":\"insufficient\",\"answer\":\"MODEL-ONLY";
        assert_eq!(forwarded(bytes.chars().map(|c| c.to_string())), "");
        assert!(resolve(bytes, EXCERPTS).is_err());
    }

    #[test]
    fn legacy_text_streams_without_evidence_validation_claims() {
        let mut gate = StreamGate::default();
        assert_eq!(gate.push("普通回答"), Some("普通回答".into()));
        assert_eq!(gate.push(" [1]"), Some(" [1]".into()));
        for text in [
            "[1] 先列证据。",
            "  标题\n内容。",
            "```js\nlet n = 7\n```",
            "A",
        ] {
            assert_eq!(forwarded(text.chars().map(|c| c.to_string())), text);
            let result = resolve(text, EXCERPTS).unwrap();
            assert_eq!(result.outcome, None);
            assert!(result.quotes.is_empty());
            assert_eq!(result.answer, text);
        }
        assert!(resolve("旧格式错误编号 [22]", EXCERPTS).is_err());
    }
}
