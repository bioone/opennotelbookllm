//! Deterministic selection of memory entries into one bounded injection block.
//!
//! The scan continues past an entry that does not fit the byte budget. The
//! earlier code stopped at the first oversized entry, so one long item shadowed
//! every short one behind it while the request still reported the long item as
//! the only member of the set. `plan` is the single source of truth for both
//! the rendered block and the `selected` / `excluded` report shown to the user,
//! so the explanation can never drift from the bytes that are sent.
use serde_json::{Value, json};

/// An eligible entry: enabled, source fresh, memory on.
pub(crate) struct Candidate<'a> {
    pub id: &'a str,
    /// The exact rendered line, whitespace already collapsed.
    pub line: &'a str,
}

pub(crate) const OVER_BUDGET: &str = "over_budget";
pub(crate) const ENTRY_LIMIT: &str = "entry_limit";

#[derive(Debug, Default)]
pub(crate) struct Packed {
    pub selected: Vec<String>,
    pub excluded: Vec<(String, &'static str)>,
    pub(crate) lines: Vec<String>,
    /// Block bytes including the delimiters and header.
    pub used_bytes: usize,
}

/// Choose the eligible entries that fit `max_bytes` (delimiters and header
/// included) and `max_entries`. An entry that does not fit is excluded and the
/// scan continues; it never blocks later entries.
pub(crate) fn plan(
    candidates: &[Candidate<'_>],
    base_bytes: usize,
    max_entries: usize,
    max_bytes: usize,
) -> Packed {
    let mut packed = Packed {
        used_bytes: base_bytes,
        ..Packed::default()
    };
    for candidate in candidates {
        if packed.selected.len() >= max_entries {
            packed.excluded.push((candidate.id.to_owned(), ENTRY_LIMIT));
            continue;
        }
        let cost = candidate.line.len() + 1;
        if packed.used_bytes + cost > max_bytes {
            packed.excluded.push((candidate.id.to_owned(), OVER_BUDGET));
            continue;
        }
        packed.used_bytes += cost;
        packed.selected.push(candidate.id.to_owned());
        packed.lines.push(candidate.line.to_owned());
    }
    packed
}

/// The delimited block for the packed lines, or `None` when nothing fits.
pub(crate) fn render(prefix: &str, header: &str, suffix: &str, lines: &[String]) -> Option<String> {
    if lines.is_empty() {
        return None;
    }
    let mut block = String::new();
    block.push_str(prefix);
    block.push('\n');
    block.push_str(header);
    for line in lines {
        block.push('\n');
        block.push_str(line);
    }
    block.push('\n');
    block.push_str(suffix);
    Some(block)
}

/// One `{id, reason}` row for the JSON report.
pub(crate) fn excluded_json(excluded: &[(String, &'static str)]) -> Vec<Value> {
    excluded
        .iter()
        .map(|(id, reason)| json!({"id": id, "reason": reason}))
        .collect()
}
