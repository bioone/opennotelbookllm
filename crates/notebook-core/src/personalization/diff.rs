//! Deterministic text alignment for authorship attribution (R4-T17).
//!
//! This module answers one question without any database access or policy
//! judgement: given the previous text and the next text, which byte ranges of
//! the next text are byte-for-byte inherited, and which ranges changed?
//!
//! The alignment is deliberately layered, in the order of the writing plan:
//!
//! * paragraph blocks first, matched by whitespace-normalized identity, so a
//!   moved paragraph is a move and never a delete plus a paste;
//! * inside a changed block, the longest common prefix and suffix are trimmed
//!   character by character, so editing one character marks one character and
//!   not the whole paragraph.
//!
//! Everything here is pure and deterministic: the same two strings always
//! produce the same ranges. Origins are assigned by `authorship.rs`; this file
//! never decides who wrote something.
use std::collections::BTreeSet;

/// One range of the next text. `source` is the byte range in the previous text
/// this range came from, when there is one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Piece {
    pub start: usize,
    pub end: usize,
    pub changed: bool,
    pub source: Option<(usize, usize)>,
}

/// Whitespace-collapsed, lowercased text. Two paragraphs that differ only in
/// layout are the same paragraph, so a reflow is not an authorship change.
pub(crate) fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Paragraph blocks that tile the text: each block starts at a paragraph and
/// ends where the next one starts, so the blank-line separator belongs to the
/// block before it and there are no gaps.
pub(crate) fn paragraph_blocks(text: &str) -> Vec<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut blocks = Vec::new();
    let mut start = 0usize;
    let mut index = 0usize;
    while index + 1 < bytes.len() {
        if bytes[index] == b'\n' && bytes[index + 1] == b'\n' {
            let mut end = index;
            while end < bytes.len() && bytes[end] == b'\n' {
                end += 1;
            }
            blocks.push((start, end));
            start = end;
            index = end;
        } else {
            index += 1;
        }
    }
    if start < bytes.len() {
        blocks.push((start, bytes.len()));
    }
    if blocks.is_empty() {
        blocks.push((0, text.len()));
    }
    blocks
}

/// The longest common byte prefix and suffix of two strings, never overlapping
/// and never splitting a character.
fn common_edges(previous: &str, next: &str) -> (usize, usize) {
    let limit = previous.len().min(next.len());
    let mut prefix = 0usize;
    for (left, right) in previous.chars().zip(next.chars()) {
        if left != right {
            break;
        }
        prefix += left.len_utf8();
    }
    let mut suffix = 0usize;
    for (left, right) in previous.chars().rev().zip(next.chars().rev()) {
        if left != right {
            break;
        }
        let width = left.len_utf8();
        if prefix + suffix + width > limit {
            break;
        }
        suffix += width;
    }
    (prefix, suffix)
}

/// LCS matches of equal normalized block keys. `pairs[j]` is the previous block
/// index matched to next block `j`, when any. Bounded: a pair of very long
/// texts falls back to positional pairing instead of a quadratic table.
fn lcs_pairs(previous: &[String], next: &[String]) -> Vec<Option<usize>> {
    let (n, m) = (previous.len(), next.len());
    if n == 0 || m == 0 {
        return vec![None; m];
    }
    let mut pairs = if n.saturating_mul(m) > 40_000 {
        Vec::new()
    } else {
        let mut table = vec![vec![0u32; m + 1]; n + 1];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                table[i][j] = if previous[i] == next[j] {
                    table[i + 1][j + 1] + 1
                } else {
                    table[i + 1][j].max(table[i][j + 1])
                };
            }
        }
        let mut matched = vec![None; m];
        let (mut i, mut j) = (0usize, 0usize);
        while i < n && j < m {
            if previous[i] == next[j] {
                matched[j] = Some(i);
                i += 1;
                j += 1;
            } else if table[i + 1][j] >= table[i][j + 1] {
                i += 1;
            } else {
                j += 1;
            }
        }
        matched
    };
    // Positional pairing for everything the LCS did not match: an unmatched
    // next block is compared against the unmatched previous block in the same
    // ordinal, which produces a tight changed range instead of a full replace.
    let mut used = vec![false; n];
    for index in pairs.iter().flatten() {
        used[*index] = true;
    }
    let unmatched: Vec<usize> = (0..n).filter(|index| !used[*index]).collect();
    let mut ordinal = 0usize;
    for entry in pairs.iter_mut() {
        if entry.is_none() {
            if ordinal < unmatched.len() {
                *entry = Some(unmatched[ordinal]);
            }
            ordinal += 1;
        }
    }
    pairs
}

/// Align the next text against the previous text.
pub(crate) fn align_texts(previous: &str, next: &str) -> Vec<Piece> {
    if previous == next {
        return vec![Piece {
            start: 0,
            end: next.len(),
            changed: false,
            source: Some((0, previous.len())),
        }];
    }
    let previous_blocks = paragraph_blocks(previous);
    let next_blocks = paragraph_blocks(next);
    let previous_keys: Vec<String> = previous_blocks
        .iter()
        .map(|(start, end)| normalize(&previous[*start..*end]))
        .collect();
    let next_keys: Vec<String> = next_blocks
        .iter()
        .map(|(start, end)| normalize(&next[*start..*end]))
        .collect();
    let pairs = lcs_pairs(&previous_keys, &next_keys);
    let mut pieces = Vec::new();
    for (index, (start, end)) in next_blocks.iter().copied().enumerate() {
        let Some(previous_index) = pairs[index] else {
            pieces.push(Piece {
                start,
                end,
                changed: true,
                source: None,
            });
            continue;
        };
        let (previous_start, previous_end) = previous_blocks[previous_index];
        let previous_text = &previous[previous_start..previous_end];
        let next_text = &next[start..end];
        if previous_text == next_text {
            pieces.push(Piece {
                start,
                end,
                changed: false,
                source: Some((previous_start, previous_end)),
            });
            continue;
        }
        let (prefix, suffix) = common_edges(previous_text, next_text);
        if prefix > 0 {
            pieces.push(Piece {
                start,
                end: start + prefix,
                changed: false,
                source: Some((previous_start, previous_start + prefix)),
            });
        }
        let changed_start = start + prefix;
        let changed_end = end - suffix;
        if changed_start < changed_end {
            // A moved block leaves its blank-line separator behind. Whitespace
            // alone is never an authorship change: it inherits its neighbour
            // instead of becoming a user edit.
            let whitespace_only = next[changed_start..changed_end]
                .chars()
                .all(char::is_whitespace);
            pieces.push(Piece {
                start: changed_start,
                end: changed_end,
                changed: !whitespace_only,
                source: if whitespace_only {
                    Some((previous_start + prefix, previous_start + prefix))
                } else {
                    Some((previous_start + prefix, previous_end - suffix))
                },
            });
        }
        if suffix > 0 {
            pieces.push(Piece {
                start: changed_end,
                end,
                changed: false,
                source: Some((previous_end - suffix, previous_end)),
            });
        }
    }
    pieces
}

/// Non-sensitive statistics. The text itself never leaves the caller.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct Stats {
    pub chars: usize,
    pub words: usize,
    pub sentences: usize,
}

pub(crate) fn stats(text: &str) -> Stats {
    let chars = text.chars().count();
    let words = text.split_whitespace().count();
    let sentences = {
        let terminators = text
            .chars()
            .filter(|character| matches!(character, '。' | '！' | '？' | '.' | '!' | '?' | '；' | ';'))
            .count();
        if terminators == 0 && chars > 0 { 1 } else { terminators }
    };
    Stats {
        chars,
        words,
        sentences,
    }
}

/// Whether a candidate span is a quotation or a template block. Quotes and
/// code/template lines are never the author's own running text, however they
/// were pasted.
pub(crate) fn is_quoted_or_template(text: &str) -> bool {
    let all_quoted = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .all(|line| line.starts_with('>'));
    if all_quoted {
        return true;
    }
    text.lines().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("```") || trimmed.starts_with("~~~")
    })
}

/// Every sliding window of `window` characters over the normalized text, plus
/// the whole normalized text when it is shorter than one window. Whitespace is
/// collapsed first, so a layout change cannot hide a copy.
pub(crate) fn overlap_windows(text: &str, window: usize) -> BTreeSet<String> {
    let normalized = normalize(text);
    let characters: Vec<char> = normalized.chars().collect();
    let mut windows = BTreeSet::new();
    if characters.len() < window {
        if !characters.is_empty() {
            windows.insert(normalized);
        }
        return windows;
    }
    for start in 0..=characters.len() - window {
        windows.insert(characters[start..start + window].iter().collect());
    }
    windows
}

/// Whether `text` shares a long-enough run with anything in `pool`.
pub(crate) fn has_overlap(text: &str, window: usize, pool: &BTreeSet<String>) -> bool {
    let normalized = normalize(text);
    let characters: Vec<char> = normalized.chars().collect();
    if characters.len() < window {
        return !normalized.is_empty() && pool.contains(&normalized);
    }
    for start in 0..=characters.len() - window {
        let probe: String = characters[start..start + window].iter().collect();
        if pool.contains(&probe) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_changed_character_is_one_changed_piece() {
        let previous = "第一句话。第二句话。";
        let next = "第一句话，第二句话。";
        let pieces = align_texts(previous, next);
        let changed: Vec<&Piece> = pieces.iter().filter(|piece| piece.changed).collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(&next[changed[0].start..changed[0].end], "，");
        // The unchanged tail keeps its exact byte source.
        let tail = pieces.iter().find(|piece| !piece.changed && piece.end == next.len()).unwrap();
        let (source_start, source_end) = tail.source.unwrap();
        assert_eq!(&previous[source_start..source_end], &next[tail.start..tail.end]);
    }

    #[test]
    fn a_moved_paragraph_is_a_move_and_not_a_delete_plus_paste() {
        let previous = "甲段落在前面。\n\n乙段落在后面。";
        let next = "乙段落在后面。\n\n甲段落在前面。";
        let pieces = align_texts(previous, next);
        assert!(pieces.iter().all(|piece| !piece.changed), "{pieces:?}");
        // The first next block maps to the second previous block.
        let first = pieces.first().unwrap();
        let (source_start, _) = first.source.unwrap();
        assert!(previous[source_start..].starts_with("乙"));
    }

    #[test]
    fn appended_text_is_added_and_the_old_text_is_not_rewritten() {
        let previous = "原有的句子。";
        let next = "原有的句子。这是新写的句子。";
        let pieces = align_texts(previous, next);
        let changed: Vec<&Piece> = pieces.iter().filter(|piece| piece.changed).collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(&next[changed[0].start..changed[0].end], "这是新写的句子。");
    }

    #[test]
    fn quotes_and_fences_are_not_running_text() {
        assert!(is_quoted_or_template("> 引用第一行\n> 引用第二行"));
        assert!(is_quoted_or_template("模板如下：\n```\nvalue = 1\n```"));
        assert!(!is_quoted_or_template("这是我自己的判断。"));
    }

    #[test]
    fn overlap_detects_a_copy_even_after_one_character_changes() {
        let draft = "模型草拟的第一句话，用来当作草稿。";
        let mut pool = BTreeSet::new();
        pool.extend(overlap_windows(draft, 9));
        let edited = "模型草拟的第一句话，周来当作草稿。";
        assert!(has_overlap(edited, 9, &pool));
        assert!(!has_overlap("这是完全不同的原创句子。", 9, &pool));
    }
}
