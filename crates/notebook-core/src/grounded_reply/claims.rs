//! Bind explicit measurements to the citation runs in the existing reply
//! format. Ownership depends on order and clause boundaries, never distance.
use super::{
    VerifiedQuote, invalid,
    measurements::{Quantity, occurrences, quantities},
};
use crate::{ApiError, Result};
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

static LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([0-9]+)\]").expect("numeric citation label"));

type Support = HashMap<usize, HashSet<Quantity>>;

fn quote_support(quotes: &[VerifiedQuote], excerpts: &[&str]) -> Result<Support> {
    let mut by_ref = HashMap::new();
    for q in quotes {
        let record = excerpts[q.reference - 1];
        let byte = record
            .char_indices()
            .nth(q.start_char)
            .ok_or_else(invalid)?
            .0;
        let supported = quantities(record, byte..byte + q.quote.len())?;
        // Reject a quote cut from inside a number, unit or comparison, e.g.
        // "42 ms" inside "142 ms" or "≤ 42 ms".
        if !quantities(&q.quote, 0..q.quote.len())?.is_subset(&supported) {
            return Err(invalid());
        }
        by_ref.insert(q.reference, supported);
    }
    Ok(by_ref)
}

enum Item {
    Value(Quantity),
    Label(usize),
}

struct Token {
    start: usize,
    end: usize,
    item: Item,
}

impl Token {
    fn label(&self) -> bool {
        matches!(self.item, Item::Label(_))
    }
}

fn tokens(answer: &str) -> Result<Vec<Token>> {
    // Extract whole measurements first. Punctuation in ".5 s", "1,000 ms"
    // and similar values is never considered a sentence boundary.
    let mut tokens: Vec<_> = occurrences(answer, 0..answer.len())?
        .into_iter()
        .map(|(start, end, value)| Token {
            start,
            end,
            item: Item::Value(value),
        })
        .collect();
    for cap in LABEL.captures_iter(answer) {
        let span = cap.get(0).expect("entire label");
        tokens.push(Token {
            start: span.start(),
            end: span.end(),
            item: Item::Label(cap[1].parse().map_err(|_| invalid())?),
        });
    }
    tokens.sort_unstable_by_key(|token| token.start);
    Ok(tokens)
}

fn mismatch() -> ApiError {
    ApiError::provider("回答中的数值或单位与该处引用的原文不符，本次回答未保存")
}

fn verify_clause(tokens: &[Token], support: &Support) -> Result<()> {
    if tokens.iter().all(Token::label) {
        return Ok(());
    }
    // "[1] A 42 ms, [2] B 900 ms" and "A 42 ms [1], B 900 ms [2]"
    // have opposite orders. Pair complete runs only, so an unmatched last
    // measurement cannot use the preceding claim's reference. A single
    // citation can cover a conversion ("0.042 s, or 42 ms [1]").
    let mut runs = tokens.chunk_by(|a, b| a.label() == b.label());
    while let Some(first) = runs.next() {
        let second = runs.next().ok_or_else(mismatch)?;
        let (labels, values) = if first[0].label() {
            (first, second)
        } else {
            (second, first)
        };
        // For a joint citation, ambiguity must not grant access to the union
        // of both excerpts. Each distinct reference must support every value.
        let mut checked = HashSet::new();
        for label in labels {
            let Item::Label(reference) = label.item else {
                return Err(invalid());
            };
            if checked.insert(reference) {
                let allowed = support.get(&reference).ok_or_else(invalid)?;
                if !values.iter().all(|token| {
                    matches!(&token.item, Item::Value(quantity) if allowed.contains(quantity))
                }) {
                    return Err(mismatch());
                }
            }
        }
    }
    Ok(())
}

fn boundary(c: char) -> bool {
    matches!(
        c,
        '。' | '！' | '？' | '；' | '\n' | '.' | '!' | '?' | ';' | '|'
    )
}

pub(super) fn verify(answer: &str, quotes: &[VerifiedQuote], excerpts: &[&str]) -> Result<()> {
    let support = quote_support(quotes, excerpts)?;
    let tokens = tokens(answer)?;
    let mut start = 0;
    for i in 1..tokens.len() {
        let previous = &tokens[i - 1];
        let current = &tokens[i];
        let gap = &answer[previous.end..current.start];
        let Some((_, suffix)) = gap.split_once(boundary) else {
            continue;
        };
        // A label immediately after sentence punctuation can finish a
        // postfix claim, including "A: 42 ms. [1] B: 900 ms. [2]".
        if !tokens[start].label()
            && !previous.label()
            && current.label()
            && suffix.trim().is_empty()
        {
            continue;
        }
        verify_clause(&tokens[start..i], &support)?;
        start = i;
    }
    verify_clause(&tokens[start..], &support)
}
