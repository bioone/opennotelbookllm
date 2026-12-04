//! Note-aware views over the existing text-ranking candidates. Source DTOs stay unchanged.
use crate::{
    ApiError, Result, retrieval,
    store::{NoteDocument, Page},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const NOTE_PREFIX: &str = "note:";

/// The permitted inputs for a chat turn, not just whatever the answer cited.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ScopeStamp {
    sources: BTreeSet<String>,
    notes: BTreeMap<String, String>,
}

impl ScopeStamp {
    pub(crate) fn capture(chunks: &[retrieval::Chunk], notes: &[NoteDocument]) -> Self {
        Self {
            sources: chunks.iter().map(|c| c.source_id.clone()).collect(),
            notes: notes
                .iter()
                .map(|note| {
                    let revision = retrieval::hash(&format!(
                        "{}:{}{}",
                        note.title.len(),
                        note.title,
                        note.content
                    ));
                    (note.id.clone(), revision)
                })
                .collect(),
        }
    }

    pub(crate) fn allows(&self, previous: &Self) -> bool {
        previous.sources.is_subset(&self.sources)
            && previous
                .notes
                .iter()
                .all(|(id, revision)| self.notes.get(id) == Some(revision))
    }
}

pub(crate) fn note_selection(body: &Value) -> Result<Option<Vec<String>>> {
    match body.get("note_ids") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(values)) if values.len() <= 1000 => values
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|id| !id.trim().is_empty() && id.len() <= 100 && !id.contains('\0'))
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::validation("note_ids 必须是有效的笔记 ID"))
            })
            .collect::<Result<Vec<_>>>()
            .map(Some),
        _ => Err(ApiError::validation("note_ids 必须是最多 1000 项的列表")),
    }
}

pub(crate) fn append_notes(chunks: &mut Vec<retrieval::Chunk>, notes: Vec<NoteDocument>) {
    for note in notes {
        let text = if note.content.trim().is_empty() {
            note.title.clone()
        } else {
            note.content
        };
        let page = Page { page: None, text };
        for mut chunk in retrieval::chunk_pages(&note.id, &note.title, &[page]) {
            // Source chunk IDs are UUIDs. Note excerpts have a stable, distinct ranking key.
            chunk.id = format!("{NOTE_PREFIX}{}:{}", note.id, chunk.start_char);
            chunks.push(chunk);
        }
    }
}

pub(crate) fn is_note(chunk: &retrieval::Chunk) -> bool {
    chunk.id.starts_with(NOTE_PREFIX)
}

pub(crate) fn search_hit(chunk: &retrieval::Chunk) -> Value {
    if is_note(chunk) {
        json!({"kind":"note","id":chunk.id,"note_id":chunk.source_id,"note_title":chunk.source_title,
            "content":chunk.content,"content_hash":chunk.content_hash,"start_char":chunk.start_char,
            "end_char":chunk.end_char,"score":chunk.score})
    } else {
        json!(chunk)
    }
}

pub(crate) fn citations(
    answer: &str,
    chunks: &[retrieval::Chunk],
    scope: &ScopeStamp,
) -> Result<Value> {
    let records = retrieval::citation_labels(answer, chunks.len())?.into_iter().map(|label| {
        let chunk = &chunks[label - 1];
        if !is_note(chunk) {
            return Ok(retrieval::source_citation(label, chunk));
        }
        let revision = scope.notes.get(&chunk.source_id)
            .ok_or_else(|| ApiError::internal("笔记引用缺少上下文版本"))?;
        Ok(json!({"label":label,"kind":"note","note_id":chunk.source_id,"note_title":chunk.source_title,
            "note_revision":revision,"page":null,"content":chunk.content,"content_hash":chunk.content_hash}))
    }).collect::<Result<Vec<_>>>()?;
    Ok(json!(records))
}
