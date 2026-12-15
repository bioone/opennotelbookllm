//! One row per distinct term in a batch. Repeated terms keep only an array
//! of SQLite document numbers. A deleted number never refers to a new record.
use crate::{
    Result,
    record_index::{self, Kind},
    retrieval::tokens,
};
use rusqlite::{Transaction, params};
use std::collections::BTreeMap;

pub(super) struct Document {
    pub passages: i64,
    pub length: i64,
    terms: Vec<String>,
}

impl Document {
    pub fn new(kind: Kind, id: &str, title: &str, mut content: String) -> Self {
        if kind != Kind::Source && content.trim().is_empty() {
            content = title.to_owned();
        }
        let mut terms = Vec::new();
        let mut add = |body: &str| terms.extend(tokens(&format!("{title} {body}")));
        let passages = if kind == Kind::Source {
            add(&content);
            1
        } else {
            let chunks = record_index::passages(kind, id, title, content);
            for chunk in &chunks {
                add(&chunk.content);
            }
            chunks.len() as i64
        };
        Self {
            passages,
            length: terms.len() as i64,
            terms,
        }
    }
}

/// One entry per (term, document) with the document's term frequency. The
/// frequency is what BM25 needs, so a ready index can be scored without
/// re-tokenizing the document bodies; `docs` and `freqs` are written as two
/// parallel JSON arrays to keep every existing `json_each(docs)` query and
/// trigger unchanged.
#[derive(Default)]
pub(super) struct Postings(BTreeMap<String, Vec<(i64, u32)>>);

impl Postings {
    pub fn add(&mut self, number: i64, doc: Document) {
        let mut counts = BTreeMap::<&str, u32>::new();
        for token in &doc.terms {
            *counts.entry(token.as_str()).or_insert(0) += 1;
        }
        // Documents are appended in increasing number, so each list stays
        // sorted and a document number appears exactly once per term.
        for (term, count) in counts {
            self.0
                .entry(term.to_owned())
                .or_default()
                .push((number, count));
        }
    }

    pub fn publish(self, tx: &Transaction<'_>, kind: Kind, batch: i64) -> Result<()> {
        let mut insert = tx.prepare(
            "INSERT INTO lexical_terms(kind,term,batch,docs,freqs) VALUES(?1,?2,?3,?4,?5)",
        )?;
        for (term, entries) in self.0 {
            let docs = entries.iter().map(|(number, _)| *number).collect::<Vec<_>>();
            let freqs = entries.iter().map(|(_, count)| *count).collect::<Vec<_>>();
            insert.execute(params![
                kind.name(),
                term,
                batch,
                serde_json::to_string(&docs)?,
                serde_json::to_string(&freqs)?
            ])?;
        }
        Ok(())
    }
}
