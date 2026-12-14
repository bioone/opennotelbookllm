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

#[derive(Default)]
pub(super) struct Postings(BTreeMap<String, Vec<i64>>);

impl Postings {
    pub fn add(&mut self, number: i64, doc: Document) {
        for token in doc.terms {
            let list = self.0.entry(token).or_default();
            if list.last() != Some(&number) {
                list.push(number);
            }
        }
    }

    pub fn publish(self, tx: &Transaction<'_>, kind: Kind, batch: i64) -> Result<()> {
        let mut insert =
            tx.prepare("INSERT INTO lexical_terms(kind,term,batch,docs) VALUES(?1,?2,?3,?4)")?;
        for (term, numbers) in self.0 {
            insert.execute(params![
                kind.name(),
                term,
                batch,
                serde_json::to_string(&numbers)?
            ])?;
        }
        Ok(())
    }
}
