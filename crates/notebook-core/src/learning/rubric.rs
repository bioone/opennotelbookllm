//! R4-T14 / R3-T19: the question-family rubric.
//!
//! Learning evidence is only comparable inside a stable identity. This module
//! derives that identity from the committed question blueprint, never from the
//! client and never from a question id alone:
//!
//! * `family` groups one assessed ability (question kind) and its regenerated,
//!   renumbered or cosmetically repunctuated rewrites. Two questions with the
//!   same normalized prompt and the same kind are one family; a new id never
//!   makes a new family and therefore never a second independent check.
//! * `context` is the **task situation**: the normalized conditions, entities,
//!   rounds and measured values the task asks about, extracted from the prompt,
//!   options, explanation/rubric points, hint and expected answer. It is not
//!   derived from the cited text, its hash or the surface wording of the prompt:
//!   re-punctuating a citation, citing one more sentence of the same record or
//!   paraphrasing the same task belongs to one situation and can at most count
//!   as consolidation (巩固). A changed condition, entity, value or required
//!   judgement is a new situation. When nothing extractable is present the key
//!   is empty (unknown) and must never promote.
//! * The citation digest (`context_contents`) and the cited source ids
//!   (`context_sources`) stay beside the situation for traceability and display;
//!   they never decide promotion on their own.
//! * `points` are the checkable explanation points of the question (an explicit
//!   `rubric_points` array when a blueprint carries one, otherwise the stored
//!   explanation). They stay server-side: the projections expose only their
//!   count so an answer key can never leak into a read model.
//!
//! Everything here is a pure function of one blueprint value, so a decision can
//! always be recomputed and explained with the same rubric version.
//!
//! Version history: v1 derived `context` from the cited record-content hash,
//! so dropping a final period or citing one extra sentence looked like a new
//! situation. v2 keeps that digest only as provenance and derives the situation
//! from task conditions; the legacy unit test for the v1 grouping was replaced
//! by the condition-based contract below.
use serde_json::Value;
use std::collections::BTreeSet;

/// Version of the derivation below. Bump when the normalization or the
/// explanation-point rule changes, so stored decisions stay explainable under
/// the rubric they were made with.
pub(crate) const RUBRIC_VERSION: i64 = 2;

const MAX_LABEL_CHARS: usize = 80;
const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct QuestionRubric {
    /// Stable key of the normalized prompt. Empty when the prompt is unreadable.
    pub(crate) family: String,
    /// Human-readable, bounded form of the normalized prompt.
    pub(crate) family_label: String,
    /// Stable key of the task situation (conditions, entities, rounds and
    /// measured values). Empty when nothing extractable can be read; an empty
    /// situation is unknown and never promotes. Source ids and citation text
    /// never decide this key.
    pub(crate) context: String,
    /// The cited source ids that make up the context, sorted and unique. Kept
    /// for provenance and display; never a promotion signal by itself.
    pub(crate) context_sources: Vec<String>,
    /// Stable keys of the cited record contents, sorted and unique.
    pub(crate) context_contents: Vec<String>,
    /// Checkable explanation points, as text. Never exposed verbatim.
    pub(crate) points: Vec<String>,
}

/// A deterministic identifier for a normalized value. FNV-1a is fixed here
/// instead of the standard hasher so the same blueprint gives the same key on
/// every platform and every read.
pub(crate) fn stable_key(value: &str) -> String {
    let mut hash = FNV_OFFSET;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{hash:016x}")
}

fn bounded(value: &str, max: usize) -> String {
    let mut out = String::new();
    for ch in value.chars().take(max) {
        out.push(ch);
    }
    if value.chars().count() > max {
        out.push('…');
    }
    out
}

/// Punctuation that must not split one question into two families. Digits and
/// units are kept: "80 ms" and "120 ms" are different questions.
fn is_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '?' | '？'
            | '!'
            | '！'
            | '.'
            | '。'
            | ','
            | '，'
            | '、'
            | ';'
            | '；'
            | ':'
            | '：'
            | '('
            | '（'
            | ')'
            | '）'
            | '['
            | '【'
            | ']'
            | '】'
            | '{'
            | '}'
            | '"'
            | '\u{201c}'
            | '\u{201d}'
            | '\''
            | '\u{2018}'
            | '\u{2019}'
            | '「'
            | '」'
            | '『'
            | '』'
            | '…'
            | '—'
            | '-'
            | '–'
            | '·'
            | '《'
            | '》'
            | '<'
            | '>'
            | '/'
            | '\\'
    )
}

/// Normalize a prompt into its family input: whitespace collapsed to single
/// spaces, case folded and punctuation removed. The same question regenerated
/// with a new id, different spacing or a different sentence-final mark is one
/// family, so it can never be sold as a second independent check.
pub(crate) fn normalize_prompt(prompt: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in prompt.chars() {
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if is_punctuation(ch) {
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        for lower in ch.to_lowercase() {
            out.push(lower);
        }
    }
    out.trim().to_owned()
}

fn context_sources_from(question: &Value) -> Vec<String> {
    let mut sources = question
        .get("citations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|citation| citation.get("source_id").and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect::<Vec<_>>();
    sources.sort();
    sources.dedup();
    sources
}

/// Canonical form of one cited quote: whitespace folded, case folded. A
/// transcription that only re-wraps or respaces the same sentence reads as the
/// same record, while a genuinely different sentence does not.
fn canonical_cited_text(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// The cited record contents of one question, as stable keys. Prefer the
/// stored `content_hash` (computed against the bound quote) and fall back to a
/// canonicalized hash so an older blueprint without one still groups by text.
fn context_contents_from(question: &Value) -> Vec<String> {
    let mut contents = question
        .get("citations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|citation| {
            if let Some(hash) = citation.get("content_hash").and_then(Value::as_str) {
                let hash = hash.trim();
                if !hash.is_empty() {
                    return Some(hash.to_owned());
                }
            }
            citation
                .get("content")
                .and_then(Value::as_str)
                .map(canonical_cited_text)
                .filter(|text| !text.is_empty())
                .map(|text| stable_key(&text))
        })
        .collect::<Vec<_>>();
    contents.sort();
    contents.dedup();
    contents
}

fn points_from(question: &Value) -> Vec<String> {
    if let Some(items) = question.get("rubric_points").and_then(Value::as_array) {
        let points = items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|point| !point.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if !points.is_empty() {
            return points;
        }
    }
    match question.get("explanation").and_then(Value::as_str).map(str::trim) {
        Some(text) if !text.is_empty() => vec![text.to_owned()],
        _ => Vec::new(),
    }
}

const CONDITION_WORDS: &[&str] = &[
    "干燥", "湿润", "真空", "野外", "常温", "室温", "高温", "低温", "高湿", "低湿", "高压", "低压",
    "低负载", "高负载", "满载", "空载", "轻载", "重载", "无风", "有风", "室内", "室外", "现场",
    "白天", "夜间", "早晨", "傍晚", "对照", "基线",
];

const ENGLISH_CONDITION_WORDS: &[&str] = &[
    "dry", "wet", "vacuum", "field", "high", "low", "load", "control", "baseline", "indoor", "outdoor",
    "normal", "room", "round", "rounds", "station", "group", "model", "device",
];

/// Units mapped to one canonical spelling so "80 ms" and "80 毫秒" read as the
/// same measured value. Longest spellings come first so "毫秒" never becomes
/// "毫" + something else and "min" never becomes "m".
const NUMBER_UNITS: &[(&str, &str)] = &[
    ("毫秒", "ms"),
    ("分钟", "min"),
    ("小时", "h"),
    ("米每秒", "m/s"),
    ("千米", "km"),
    ("毫米", "mm"),
    ("厘米", "cm"),
    ("千克", "kg"),
    ("khz", "khz"),
    ("min", "min"),
    ("ms", "ms"),
    ("kg", "kg"),
    ("mg", "mg"),
    ("km", "km"),
    ("cm", "cm"),
    ("mm", "mm"),
    ("hz", "hz"),
    ("db", "db"),
    ("ml", "ml"),
    ("秒", "s"),
    ("米", "m"),
    ("克", "g"),
    ("次", "次"),
    ("轮", "轮"),
    ("天", "d"),
    ("日", "d"),
    ("周", "w"),
    ("号", "号"),
    ("组", "组"),
    ("站", "站"),
    ("台", "台"),
    ("分", "分"),
    ("元", "元"),
    ("倍", "倍"),
    ("%", "%"),
    ("℃", "℃"),
    ("s", "s"),
    ("h", "h"),
    ("m", "m"),
    ("g", "g"),
    ("d", "d"),
    ("w", "w"),
];

const CJK_LABEL_CHARS: &[char] = &['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];

const LABEL_SUFFIXES: &[&str] = &["设备", "样本", "模型", "站", "组", "台", "机", "号", "批", "轮"];

const LABEL_PREFIXES: &[&str] = &["设备", "模型", "记录", "站点", "样本", "model", "station", "device", "group", "record", "site"];

const ROUND_SUFFIXES: &[&str] = &["阶段", "轮", "次", "组", "天", "周", "期"];

fn normalize_chars(text: &str) -> Vec<char> {
    text.chars()
        .map(|ch| {
            if ('\u{ff01}'..='\u{ff5e}').contains(&ch) {
                char::from_u32(ch as u32 - 0xfee0).unwrap_or(ch)
            } else if ch == '\u{3000}' {
                ' '
            } else {
                ch
            }
        })
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

fn starts_with_at(chars: &[char], index: usize, pattern: &str) -> bool {
    pattern
        .chars()
        .enumerate()
        .all(|(offset, expected)| chars.get(index + offset) == Some(&expected))
}

fn match_list(chars: &[char], index: usize, list: &'static [&'static str]) -> Option<(&'static str, usize)> {
    list.iter().find_map(|word| {
        starts_with_at(chars, index, word).then(|| (*word, word.chars().count()))
    })
}

fn skip_spaces(chars: &[char], mut index: usize) -> usize {
    while chars.get(index).is_some_and(|ch| ch.is_whitespace()) {
        index += 1;
    }
    index
}

fn read_chinese_number(chars: &[char], index: usize) -> Option<(u32, usize)> {
    let digit = |ch: char| match ch {
        '一' => Some(1),
        '二' | '两' => Some(2),
        '三' => Some(3),
        '四' => Some(4),
        '五' => Some(5),
        '六' => Some(6),
        '七' => Some(7),
        '八' => Some(8),
        '九' => Some(9),
        _ => None,
    };
    let mut end = index;
    while chars.get(end).is_some_and(|ch| *ch == '十' || digit(*ch).is_some()) {
        end += 1;
    }
    if end == index {
        return None;
    }
    let mut total = 0u32;
    let mut current = 0u32;
    for ch in &chars[index..end] {
        if *ch == '十' {
            total += current.max(1) * 10;
            current = 0;
        } else if let Some(value) = digit(*ch) {
            current = value;
        }
    }
    total += current;
    Some((total, end))
}

fn read_ascii_number(chars: &[char], index: usize) -> Option<(String, usize)> {
    let mut end = index;
    let mut seen_dot = false;
    while let Some(ch) = chars.get(end) {
        if ch.is_ascii_digit() {
            end += 1;
        } else if *ch == '.' && !seen_dot && chars.get(end + 1).is_some_and(|next| next.is_ascii_digit()) {
            seen_dot = true;
            end += 1;
        } else {
            break;
        }
    }
    (end > index).then(|| (chars[index..end].iter().collect::<String>(), end))
}

fn read_label_atom(chars: &[char], index: usize) -> Option<(String, usize)> {
    let first = *chars.get(index)?;
    if CJK_LABEL_CHARS.contains(&first) {
        return Some((first.to_string(), index + 1));
    }
    if first.is_ascii_alphanumeric() {
        let mut end = index;
        while chars.get(end).is_some_and(|ch| ch.is_ascii_alphanumeric()) {
            end += 1;
        }
        return Some((chars[index..end].iter().collect::<String>(), end));
    }
    None
}

fn extract_tokens_from(text: &str, out: &mut BTreeSet<String>) {
    let chars = normalize_chars(text);
    let len = chars.len();
    let mut i = 0usize;
    while i < len {
        let c = chars[i];
        // A round marker: "第二轮", "第 2 轮", "两轮" all normalize to "2轮".
        if c == '第' {
            let start = skip_spaces(&chars, i + 1);
            let parsed = read_ascii_number(&chars, start).map(|(number, end)| (number, end))
                .or_else(|| read_chinese_number(&chars, start).map(|(number, end)| (number.to_string(), end)));
            if let Some((number, end)) = parsed {
                let suffix_at = skip_spaces(&chars, end);
                if let Some((suffix, _)) = match_list(&chars, suffix_at, ROUND_SUFFIXES) {
                    out.insert(format!("{number}{suffix}"));
                    i = suffix_at + suffix.chars().count();
                    continue;
                }
            }
        }
        if matches!(c, '一' | '二' | '两' | '三' | '四' | '五' | '六' | '七' | '八' | '九' | '十') {
            if let Some((number, end)) = read_chinese_number(&chars, i) {
                let suffix_at = skip_spaces(&chars, end);
                if let Some((suffix, _)) = match_list(&chars, suffix_at, ROUND_SUFFIXES) {
                    out.insert(format!("{number}{suffix}"));
                    i = suffix_at + suffix.chars().count();
                    continue;
                }
            }
        }
        if c.is_ascii_digit() {
            if let Some((number, end)) = read_ascii_number(&chars, i) {
                let unit_at = skip_spaces(&chars, end);
                if let Some((canonical, consumed)) = NUMBER_UNITS.iter().find_map(|(unit, canonical)| {
                    starts_with_at(&chars, unit_at, unit).then(|| (*canonical, unit.chars().count()))
                }) {
                    out.insert(format!("{number}{canonical}"));
                    i = unit_at + consumed;
                } else {
                    out.insert(number);
                    i = end;
                }
                continue;
            }
        }
        if CJK_LABEL_CHARS.contains(&c) {
            if let Some((suffix, consumed)) = match_list(&chars, i + 1, LABEL_SUFFIXES) {
                out.insert(format!("{c}{suffix}"));
                i = i + 1 + consumed;
                continue;
            }
        }
        if let Some((prefix, consumed)) = match_list(&chars, i, LABEL_PREFIXES) {
            let atom_at = skip_spaces(&chars, i + consumed);
            if let Some((label, atom_end)) = read_label_atom(&chars, atom_at) {
                out.insert(format!("{prefix}{label}"));
                i = atom_end;
                continue;
            }
        }
        if c.is_ascii_alphanumeric() {
            let mut end = i;
            while chars.get(end).is_some_and(|ch| ch.is_ascii_alphanumeric()) {
                end += 1;
            }
            let word = chars[i..end].iter().collect::<String>();
            let suffix_at = skip_spaces(&chars, end);
            if let Some((suffix, consumed)) = match_list(&chars, suffix_at, LABEL_SUFFIXES) {
                out.insert(format!("{word}{suffix}"));
                i = suffix_at + consumed;
                continue;
            }
            if word.chars().count() >= 2 && ENGLISH_CONDITION_WORDS.contains(&word.as_str()) {
                out.insert(word);
            }
            i = end;
            continue;
        }
        if let Some((word, consumed)) = match_list(&chars, i, CONDITION_WORDS) {
            out.insert(word.to_owned());
            i += consumed;
            continue;
        }
        i += 1;
    }
}

fn push_text(texts: &mut Vec<String>, value: Option<&str>) {
    if let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) {
        texts.push(value.to_owned());
    }
}

/// Every piece of the blueprint that states the task requirements: prompt,
/// options, expected answer, explanation/rubric points and hint. Citation text
/// is deliberately absent: it is provenance, never a task condition.
fn all_question_texts(question: &Value) -> Vec<String> {
    let mut texts = Vec::new();
    push_text(&mut texts, question.get("prompt").and_then(Value::as_str));
    push_text(&mut texts, question.get("hint").and_then(Value::as_str));
    if let Some(points) = question.get("rubric_points").and_then(Value::as_array) {
        for point in points {
            push_text(&mut texts, point.as_str());
        }
    }
    push_text(&mut texts, question.get("explanation").and_then(Value::as_str));
    let mut options_by_index: Vec<Option<String>> = Vec::new();
    let mut options_by_id: Vec<(String, String)> = Vec::new();
    if let Some(options) = question.get("options").and_then(Value::as_array) {
        for option in options {
            let text = match option {
                Value::String(raw) => Some(raw.clone()),
                Value::Object(map) => map.get("text").and_then(Value::as_str).map(str::to_owned),
                _ => None,
            };
            if let Some(id) = option.get("id").and_then(Value::as_str) {
                if let Some(text) = &text {
                    options_by_id.push((id.to_owned(), text.clone()));
                }
            }
            push_text(&mut texts, text.as_deref());
            options_by_index.push(text);
        }
    }
    if let Some(indexes) = question.get("correct_option_indexes").and_then(Value::as_array) {
        for index in indexes.iter().filter_map(Value::as_u64) {
            if let Some(Some(text)) = options_by_index.get(index as usize) {
                push_text(&mut texts, Some(text));
            }
        }
    }
    if let Some(ids) = question.get("correct_option_ids").and_then(Value::as_array) {
        for id in ids.iter().filter_map(Value::as_str) {
            if let Some((_, text)) = options_by_id.iter().find(|(option_id, _)| option_id == id) {
                push_text(&mut texts, Some(text));
            }
        }
    }
    if let Some(answers) = question.get("accepted_answers").and_then(Value::as_array) {
        for answer in answers.iter().filter_map(Value::as_str) {
            push_text(&mut texts, Some(answer));
        }
    }
    texts
}

fn situation_tokens_from(question: &Value) -> Vec<String> {
    let mut tokens = BTreeSet::new();
    for text in all_question_texts(question) {
        extract_tokens_from(&text, &mut tokens);
    }
    tokens.into_iter().collect()
}

/// Derive the stable identity and the checkable points of one question
/// blueprint. A blueprint that cannot be read at all yields empty keys, which
/// callers must treat as "unknown" and never as "the same".
pub(crate) fn rubric_of(question: &Value) -> QuestionRubric {
    let normalized = normalize_prompt(question.get("prompt").and_then(Value::as_str).unwrap_or_default());
    let kind = question.get("kind").and_then(Value::as_str).unwrap_or_default().trim().to_lowercase();
    let family = if normalized.is_empty() {
        String::new()
    } else if kind.is_empty() {
        stable_key(&normalized)
    } else {
        stable_key(&format!("{kind}\n{normalized}"))
    };
    let context_sources = context_sources_from(question);
    let context_contents = context_contents_from(question);
    let tokens = situation_tokens_from(question);
    let context = if tokens.is_empty() {
        String::new()
    } else {
        stable_key(&tokens.join("\n"))
    };
    QuestionRubric {
        family,
        family_label: bounded(&normalized, MAX_LABEL_CHARS),
        context,
        context_sources,
        context_contents,
        points: points_from(question),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_regenerated_question_keeps_one_family_but_a_different_question_does_not() {
        let original = rubric_of(&json!({ "id": "q1", "prompt": "干燥条件下的读数是多少？" }));
        let rewritten = rubric_of(&json!({ "id": "q9", "prompt": "  干燥条件下的读数是多少 ?  " }));
        assert!(!original.family.is_empty());
        assert_eq!(original.family, rewritten.family, "a new id and spacing are still the same question");
        let other = rubric_of(&json!({ "id": "q2", "prompt": "湿润条件下的读数是多少？" }));
        assert_ne!(original.family, other.family, "a different prompt is a different family");
        let unreadable = rubric_of(&json!({ "id": "q3" }));
        assert!(unreadable.family.is_empty(), "an unreadable prompt is unknown, never a shared family");
    }

    #[test]
    fn citation_digest_is_provenance_and_the_task_situation_is_derived_from_conditions() {
        let one = rubric_of(&json!({
            "prompt": "干燥条件下甲站读数是多少？",
            "options": ["80 ms", "120 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站对应 80 ms。",
            "hint": "看甲站。",
            "citations": [
                { "source_id": "s1", "content": "甲站干燥读数 80 ms。" },
                { "source_id": "s2", "content": "乙站湿润读数 120 ms。" },
            ],
        }));
        let reordered = rubric_of(&json!({
            "prompt": "干燥条件下甲站读数是多少？",
            "options": ["80 ms", "120 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站对应 80 ms。",
            "hint": "看甲站。",
            "citations": [
                { "source_id": "s2", "content": "乙站湿润读数 120 ms。" },
                { "source_id": "s1", "content": "甲站干燥读数 80 ms。" },
            ],
        }));
        assert_eq!(one.context, reordered.context, "citation order must not create a new situation");
        assert_eq!(one.context_sources, vec!["s1".to_owned(), "s2".to_owned()]);
        assert_eq!(one.context_contents, reordered.context_contents);
        let hashed = rubric_of(&json!({
            "prompt": "干燥条件下甲站读数是多少？",
            "options": ["80 ms", "120 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站对应 80 ms。",
            "hint": "看甲站。",
            "citations": [
                { "source_id": "s7", "content": "甲站干燥读数 80 ms。", "content_hash": "h1" },
                { "source_id": "s6", "content": "乙站湿润读数 120 ms。", "content_hash": "h2" },
            ],
        }));
        assert_eq!(hashed.context_contents, vec!["h1".to_owned(), "h2".to_owned()]);
        assert_eq!(one.context, hashed.context, "the citation digest is provenance, not the situation");
        // A transcription of the same record in a new source keeps one situation.
        let transcription = rubric_of(&json!({
            "prompt": "干燥条件下甲站读数是多少？",
            "options": ["80 ms", "120 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站对应 80 ms。",
            "hint": "看甲站。",
            "citations": [
                { "source_id": "s9", "content": "甲站干燥读数 80 ms。" },
                { "source_id": "s8", "content": "乙站湿润读数 120 ms。" },
            ],
        }));
        assert_eq!(one.context, transcription.context, "the carrier of the same record must not create a new situation");
        assert_ne!(one.context_sources, transcription.context_sources, "provenance may differ while the situation stays");
        // A changed condition/entity/value is a new situation even when it cites
        // the very same record text.
        let other_condition = rubric_of(&json!({
            "prompt": "真空条件下丙站读数是多少？",
            "options": ["160 ms", "80 ms"],
            "correct_option_indexes": [0],
            "explanation": "丙站对应 160 ms。",
            "hint": "看丙站。",
            "citations": [{ "source_id": "s1", "content": "甲站干燥读数 80 ms。", "content_hash": "h1" }],
        }));
        assert_ne!(one.context, other_condition.context, "a new condition is a new situation regardless of citation");
        let none = rubric_of(&json!({ "prompt": "请说明。", "citations": [] }));
        assert!(none.context.is_empty());
        assert!(none.context_contents.is_empty());
    }

    #[test]
    fn checkable_points_come_from_the_blueprint_and_are_countable() {
        let fallback = rubric_of(&json!({ "prompt": "读数是多少？", "explanation": "干燥对应 80 ms。" }));
        assert_eq!(fallback.points, vec!["干燥对应 80 ms。".to_owned()]);
        let explicit = rubric_of(&json!({
            "prompt": "读数是多少？",
            "explanation": "unused",
            "rubric_points": ["指出 80 ms", "说明单位", "  "],
        }));
        assert_eq!(explicit.points, vec!["指出 80 ms".to_owned(), "说明单位".to_owned()]);
        let none = rubric_of(&json!({ "prompt": "读数是多少？" }));
        assert!(none.points.is_empty());
    }

    #[test]
    fn stable_keys_repeat_and_differ() {
        assert_eq!(stable_key("abc"), stable_key("abc"));
        assert_ne!(stable_key("abc"), stable_key("abd"));
        assert_eq!(stable_key("abc").len(), 16);
    }

    fn reading_question(prompt: &str, quote: &str) -> Value {
        json!({
            "kind": "single_choice",
            "prompt": prompt,
            "options": ["80 ms", "60 ms", "40 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站为 80 ms。",
            "hint": "看甲站。",
            "citations": [{ "source_id": "s1", "content": quote }],
        })
    }

    #[test]
    fn citation_boundary_changes_do_not_create_a_new_situation() {
        let quote = "甲站在干燥条件下的延迟是 80 ms。";
        let same = rubric_of(&reading_question("干燥条件下甲站延迟多少毫秒？", quote));
        let without_period = rubric_of(&reading_question("请给出甲站干燥时的延迟读数。", quote.trim_end_matches('。')));
        let extended = rubric_of(&reading_question("请给出甲站干燥时的延迟读数。", &format!("{quote}此条为同一份记录。")));
        assert_eq!(same.context, without_period.context, "dropping the final period must not create a new situation");
        assert_eq!(same.context, extended.context, "citing one more sentence of the same record must not create a new situation");
        assert!(!same.context.is_empty());
        assert_ne!(
            same.context_contents, without_period.context_contents,
            "the citation digest stays as provenance even when the situation is the same"
        );
    }

    #[test]
    fn a_paraphrase_with_the_same_conditions_keeps_one_situation() {
        let quote = "甲站在干燥条件下的延迟为 80 ms。";
        let original = rubric_of(&reading_question("甲站在干燥条件下的延迟是多少？", quote));
        let reworded = rubric_of(&reading_question("干燥时，甲站记录到了多长的延迟？", quote));
        assert_eq!(original.context, reworded.context);
    }

    #[test]
    fn a_new_condition_is_a_new_situation_even_with_the_same_citation() {
        let quote = "甲站在干燥条件下的延迟为 80 ms。";
        let dry = rubric_of(&reading_question("甲站在干燥条件下的延迟是多少？", quote));
        let wet = rubric_of(&json!({
            "kind": "single_choice",
            "prompt": "甲站在湿润条件下的延迟是多少？",
            "options": ["120 ms", "80 ms", "160 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站在湿润条件下为 120 ms。",
            "hint": "看湿润条件。",
            "citations": [{ "source_id": "s1", "content": quote }],
        }));
        assert_ne!(dry.context, wet.context, "a changed condition or value is a genuinely new situation");
    }

    #[test]
    fn a_measurement_without_extractable_conditions_stays_unknown() {
        let vague = rubric_of(&json!({
            "kind": "single_choice",
            "prompt": "请说明这个说法。",
            "options": ["同意", "不同意"],
            "correct_option_indexes": [0],
            "explanation": "请再读一遍。",
            "hint": "看资料。",
            "citations": [{ "source_id": "s1", "content": "某段原文。" }],
        }));
        assert!(vague.context.is_empty(), "nothing extractable must stay unknown and never promote");
    }

    #[test]
    fn the_assessed_ability_is_part_of_the_family() {
        let single = rubric_of(&json!({
            "kind": "single_choice",
            "prompt": "干燥条件下的读数是多少？",
            "options": ["80 ms", "120 ms"],
            "correct_option_indexes": [0],
            "explanation": "80 ms。",
            "hint": "看记录。",
        }));
        let multiple = rubric_of(&json!({
            "kind": "multiple_choice",
            "prompt": "干燥条件下的读数是多少？",
            "options": ["80 ms", "120 ms"],
            "correct_option_indexes": [0, 1],
            "explanation": "80 ms。",
            "hint": "看记录。",
        }));
        assert!(!single.family.is_empty());
        assert_ne!(single.family, multiple.family, "the assessed ability decides the question family");
    }
}
