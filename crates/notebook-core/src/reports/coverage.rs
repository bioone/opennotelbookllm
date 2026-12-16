//! R4-T12. The read/unread coverage receipt of one report plan.
//!
//! Coverage is arithmetic on the set that was actually sent, never a summary
//! the model wrote about itself. A source with no parsable text, a source the
//! byte budget left out, a chunk that went only as an excerpt, and a duplicate
//! work are four different facts; this module keeps them apart and refuses to
//! call any of them "complete". `read_percent` is basis points over chunks
//! (half credit for a clipped chunk), so 16 of 20 read sources can be 80 while
//! never being rounded up to 100.
use crate::context_plan;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Sent {
    /// One-based chunk number inside its unit (source or note).
    pub(crate) ordinal: i64,
    /// True when only a bounded excerpt of the chunk was sent.
    pub(crate) clipped: bool,
}

pub(crate) struct Unit {
    pub(crate) kind: &'static str,
    pub(crate) source_id: Option<String>,
    pub(crate) note_id: Option<String>,
    pub(crate) title: String,
    pub(crate) version: Option<String>,
    pub(crate) status: String,
    pub(crate) ordinals: BTreeSet<i64>,
    pub(crate) sent: Vec<Sent>,
}

impl Unit {
    fn key(&self) -> (&'static str, &str) {
        (
            self.kind,
            self.source_id
                .as_deref()
                .or(self.note_id.as_deref())
                .unwrap_or_default(),
        )
    }

    fn fully_read(&self) -> bool {
        !self.ordinals.is_empty()
            && self.status == "ready"
            && self.sent.len() == self.ordinals.len()
            && !self.sent.iter().any(|entry| entry.clipped)
    }
}

/// Closed one-based chunk ranges that were not sent. It never invents a range
/// that the parsed chunk set does not contain.
pub(crate) fn ranges(total: &BTreeSet<i64>, sent: &HashSet<i64>) -> Vec<[i64; 2]> {
    let mut ranges: Vec<[i64; 2]> = Vec::new();
    for number in total.iter().filter(|number| !sent.contains(number)) {
        if let Some(last) = ranges.last_mut()
            && last[1].checked_add(1) == Some(*number)
        {
            last[1] = *number;
        } else {
            ranges.push([*number, *number]);
        }
    }
    ranges
}

/// The complete receipt. `sent` is already in label order and carries the ref
/// numbers the prompt used.
pub(crate) fn receipt(units: &[Unit], sent: Vec<Value>, scope_unread: Vec<Value>) -> Value {
    let mut unread: Vec<Value> = scope_unread;
    let mut reasons: BTreeSet<String> = BTreeSet::new();
    let mut rows = Vec::new();
    let mut total_basis = 0usize;
    let mut read_basis = 0usize;
    let mut total_chunks = 0usize;
    let mut sent_chunks = 0usize;
    let mut clipped_chunks = 0usize;
    let mut read_units = 0usize;
    for unit in units {
        let sent_ordinals: BTreeSet<i64> = unit.sent.iter().map(|entry| entry.ordinal).collect();
        let clipped = unit.sent.iter().filter(|entry| entry.clipped).count();
        total_chunks += unit.ordinals.len();
        sent_chunks += unit.sent.len();
        clipped_chunks += clipped;
        total_basis += if unit.ordinals.is_empty() {
            2
        } else {
            unit.ordinals.len() * 2
        };
        read_basis += unit.sent.len() * 2;
        read_basis = read_basis.saturating_sub(clipped);
        if !unit.sent.is_empty() {
            read_units += 1;
        }
        let (kind, id) = unit.key();
        let scope_reason = unread
            .iter()
            .find(|entry| {
                entry["kind"].as_str() == Some(kind)
                    && (entry["source_id"].as_str() == Some(id)
                        || entry["note_id"].as_str() == Some(id))
            })
            .cloned();
        if !unit.fully_read() {
            if let Some(entry) = scope_reason {
                if let Some(reason) = entry["reason"].as_str() {
                    reasons.insert(reason.to_owned());
                }
            } else if !unit.ordinals.is_empty() {
                let reason = if unit.sent.len() >= 64 {
                    "selection_limit"
                } else {
                    "window_budget"
                };
                reasons.insert(reason.to_owned());
                let sent: HashSet<i64> = sent_ordinals.iter().copied().collect();
                unread.push(json!({
                    "kind": unit.kind,
                    "source_id": unit.source_id,
                    "note_id": unit.note_id,
                    "source_title": unit.title,
                    "version_id": unit.version,
                    "reason": reason,
                    "reason_text": if unit.kind == "note" {
                        "批注未能在本次预算内送出"
                    } else {
                        "受模型窗口预算限制，未送出全部片段"
                    },
                    "unread_chunks": unit.ordinals.len().saturating_sub(unit.sent.len()),
                    "unread_chunk_ranges": ranges(&unit.ordinals, &sent),
                }));
            }
        }
        let sent_set: HashSet<i64> = sent_ordinals.iter().copied().collect();
        rows.push(json!({
            "kind": unit.kind,
            "source_id": unit.source_id,
            "note_id": unit.note_id,
            "source_title": unit.title,
            "version_id": unit.version,
            "total_chunks": unit.ordinals.len(),
            "sent_chunks": unit.sent.len(),
            "clipped_chunks": clipped,
            "fully_read": unit.fully_read(),
            "sent_chunk_numbers": sent_ordinals,
            "unread_chunk_ranges": ranges(&unit.ordinals, &sent_set),
        }));
    }
    for entry in unread.iter() {
        if let Some(reason) = entry["reason"].as_str() {
            reasons.insert(reason.to_owned());
        }
    }
    let read_percent = if total_basis == 0 {
        0
    } else {
        read_basis * 100 / total_basis
    };
    // Complete means every readable unit went whole and nothing is named
    // unread. Any reason, any clipped chunk or any unread entry downgrades the
    // receipt; a 100% claim is impossible while one exists.
    let mode = if reasons.is_empty() && unread.is_empty() && clipped_chunks == 0 {
        "complete"
    } else {
        "partial"
    };
    let encoding = context_plan::ENCODING;
    json!({
        "version": 1,
        "mode": mode,
        "claimed_full_text": mode == "complete",
        "read_percent": read_percent,
        "encoding": encoding,
        "estimated": true,
        "total_sources": units.len(),
        "read_sources": read_units,
        "unread_sources": unread.len(),
        "total_chunks": total_chunks,
        "sent_chunks": sent_chunks,
        "clipped_chunks": clipped_chunks,
        "partial_reasons": reasons,
        "sent": sent,
        "sources": rows,
        "unread": unread,
    })
}

/// Marks rows that duplicate an earlier work. A duplicate stays readable but is
/// not independent evidence; the UI can then say "same work as X" instead of
/// counting it as another confirmation.
pub(crate) fn duplicate_notes(units: &[(String, String)]) -> Vec<Value> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for (id, key) in units {
        if key.trim().is_empty() {
            continue;
        }
        if !seen.insert(key.clone()) {
            out.push(json!({ "source_id": id, "duplicate_key": key }));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit(kind: &'static str, id: &str, ordinals: &[i64], sent: &[(i64, bool)]) -> Unit {
        Unit {
            kind,
            source_id: (kind == "source").then(|| id.to_owned()),
            note_id: (kind == "note").then(|| id.to_owned()),
            title: format!("{kind}-{id}"),
            version: Some("version".to_owned()),
            status: "ready".to_owned(),
            ordinals: ordinals.iter().copied().collect(),
            sent: sent
                .iter()
                .map(|(ordinal, clipped)| Sent {
                    ordinal: *ordinal,
                    clipped: *clipped,
                })
                .collect(),
        }
    }

    #[test]
    fn sixteen_of_twenty_read_is_eighty_percent_and_never_full_text() {
        let units: Vec<Unit> = (1..=20)
            .map(|index| {
                let sent: Vec<(i64, bool)> = if index <= 16 { vec![(1, false)] } else { vec![] };
                unit("source", &index.to_string(), &[1], &sent)
            })
            .collect();
        let coverage = receipt(&units, Vec::new(), Vec::new());
        assert_eq!(coverage["mode"], "partial");
        assert_eq!(coverage["claimed_full_text"], false);
        assert_eq!(coverage["read_percent"], 80);
        assert_eq!(coverage["unread_sources"], 4);
        assert_eq!(coverage["read_sources"], 16);
        assert_eq!(coverage["sources"][19]["fully_read"], false);
    }

    #[test]
    fn a_clipped_chunk_can_never_be_a_hundred_percent() {
        let units = vec![unit("source", "a", &[1], &[(1, true)])];
        let coverage = receipt(&units, Vec::new(), Vec::new());
        assert_eq!(coverage["claimed_full_text"], false);
        assert!(coverage["read_percent"].as_u64().unwrap() < 100);
        assert!(coverage["partial_reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason == "window_budget"));
    }

    #[test]
    fn an_unparseable_source_is_named_unread_even_with_no_chunks() {
        let mut broken = unit("source", "broken", &[], &[]);
        broken.status = "ready".to_owned();
        let scope_unread = vec![json!({
            "kind": "source",
            "source_id": "broken",
            "source_title": "无法解析",
            "reason": "no_readable_text",
            "reason_text": "没有可解析的正文",
            "unread_chunks": 0,
            "unread_chunk_ranges": [],
        })];
        let units = vec![broken, unit("source", "whole", &[1], &[(1, false)])];
        let coverage = receipt(&units, Vec::new(), scope_unread);
        assert_eq!(coverage["mode"], "partial");
        assert_eq!(coverage["unread"][0]["reason"], "no_readable_text");
        assert_ne!(coverage["read_percent"], 100);
    }

    #[test]
    fn ranges_are_closed_and_do_not_invent_numbers() {
        let total: BTreeSet<i64> = [1, 3, 4, 5, 9].into_iter().collect();
        let sent: HashSet<i64> = [5].into_iter().collect();
        assert_eq!(ranges(&total, &sent), [[1, 1], [3, 4], [9, 9]]);
    }

    #[test]
    fn duplicate_works_are_marked_but_not_removed() {
        let duplicates = duplicate_notes(&[
            ("a".to_owned(), "论文甲::同一实验".to_owned()),
            ("b".to_owned(), "论文甲::同一实验".to_owned()),
        ]);
        assert_eq!(duplicates.len(), 1);
        assert_eq!(duplicates[0]["source_id"], "b");
    }
}
