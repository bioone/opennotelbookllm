//! Coverage is a receipt for serialized excerpts. It is deliberately separate
//! from the editable artifact and contains neither source text nor answer keys.
use super::{Candidate, Chunk, Goal, MAX_EXCERPT_CHARS, MAX_OFFERED, Offered, SourceGroup};
use crate::{Result, context_plan, retrieval};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(crate) fn migrate_coverage(db: &Connection) -> Result<()> {
    for table in ["learning_overviews", "quiz_revisions", "mind_maps"] {
        let needs_column: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)
                AND NOT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='context_plan_json')",
            [table],
            |row| row.get(0),
        )?;
        if needs_column {
            db.execute(
                &format!("ALTER TABLE {table} ADD COLUMN context_plan_json TEXT"),
                [],
            )?;
        }
    }
    Ok(())
}

pub(super) struct Inventory {
    chunks: BTreeSet<i64>,
    pages: BTreeSet<i64>,
}

impl Inventory {
    pub(super) fn new(chunks: &[Chunk]) -> Self {
        Self {
            chunks: chunks.iter().map(|c| c.ordinal + 1).collect(),
            pages: chunks.iter().filter_map(|c| c.page).collect(),
        }
    }
}

// Closed ranges over actual page numbers or one-based chunk positions. Do
// not fill in absent pages (e.g. scanned pages with no extractable text).
fn unread(total: &BTreeSet<i64>, sent: &BTreeSet<i64>) -> Vec<[i64; 2]> {
    let mut ranges = Vec::<[i64; 2]>::new();
    for &n in total.difference(sent) {
        if let Some(last) = ranges.last_mut()
            && last[1].checked_add(1) == Some(n)
        {
            last[1] = n;
        } else {
            ranges.push([n, n]);
        }
    }
    ranges
}

pub(super) fn receipt(
    goal: &Goal,
    groups: &[SourceGroup],
    offered: &[Offered],
    window: usize,
    output: usize,
    request_estimate: usize,
) -> Value {
    let mut reasons = BTreeSet::new();
    let mut sources = Vec::new();
    for group in groups {
        let mut sent_pages = BTreeSet::new();
        let mut sent_chunks = BTreeSet::new();
        let mut clipped = 0;
        for item in offered
            .iter()
            .filter(|item| item.chunk.source_id == group.stamp.id)
        {
            sent_pages.extend(item.chunk.page);
            sent_chunks.insert(item.chunk.ordinal + 1);
            if item.excerpt != item.chunk.content {
                clipped += 1;
                reasons.insert(if item.excerpt.chars().count() < MAX_EXCERPT_CHARS {
                    "window_budget"
                } else {
                    "excerpt_limit"
                });
            }
        }
        if group.inventory.chunks.len() > group.candidates.len() {
            reasons.insert("selection_limit");
        }
        if group.candidates.len() > sent_chunks.len() {
            reasons.insert(if offered.len() == MAX_OFFERED {
                "selection_limit"
            } else {
                "window_budget"
            });
        }
        let candidates: Vec<_> = group
            .candidates
            .iter()
            .map(|Candidate { chunk, .. }| chunk.ordinal + 1)
            .collect();
        let comparison_terms = goal.comparison_terms(
            offered
                .iter()
                .filter(|item| item.chunk.source_id == group.stamp.id)
                .map(|item| item.excerpt.as_str()),
        );
        sources.push(json!({
            "source_id":group.stamp.id, "source_title":group.stamp.title,
            "version_id":group.stamp.version, "source_hash":group.stamp.hash,
            "total_chunks":group.inventory.chunks.len(), "candidate_chunks":candidates,
            "comparison_terms":comparison_terms,
            "sent_chunks":sent_chunks.len(), "clipped_chunks":clipped,
            "total_pages":group.inventory.pages.len(), "sent_pages":sent_pages,
            "unread_page_ranges":unread(&group.inventory.pages, &sent_pages),
            "unread_chunk_ranges":unread(&group.inventory.chunks, &sent_chunks),
        }));
    }
    let sent: Vec<_> = offered.iter().enumerate().map(|(index, entry)| json!({
        "ref": index + 1, "source_id":entry.chunk.source_id, "version_id":entry.version,
        "chunk_id":entry.chunk.id, "chunk_number":entry.chunk.ordinal + 1, "page":entry.chunk.page,
        "start_char":entry.start_char, "end_char":entry.start_char + entry.excerpt.chars().count(),
        "record_hash":entry.chunk.content_hash, "excerpt_hash":retrieval::hash(&entry.excerpt),
    })).collect();
    json!({
        "version":1, "task_kind":goal.task_kind, "focus":goal.focus,
        "partial":!reasons.is_empty(), "partial_reasons":reasons,
        "encoding":context_plan::ENCODING, "estimated":true, "window":window,
        "output_reserve":output, "request_estimate":request_estimate,
        "margin_estimate":window - output - request_estimate,
        "sources": sources, "sent":sent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noncontiguous_page_numbers_do_not_invent_unread_pages() {
        assert_eq!(
            unread(&BTreeSet::from([1, 3, 4, 5, 9]), &BTreeSet::from([5])),
            [[1, 1], [3, 4], [9, 9]]
        );
    }

    #[test]
    fn migration_keeps_old_rows_unknown_and_can_repeat() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE mind_maps(tree_json TEXT); INSERT INTO mind_maps VALUES('{}');",
        )
        .unwrap();
        migrate_coverage(&db).unwrap();
        migrate_coverage(&db).unwrap();
        let old: (String, Option<String>) = db
            .query_row(
                "SELECT tree_json,context_plan_json FROM mind_maps",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(old, ("{}".into(), None));
    }
}
