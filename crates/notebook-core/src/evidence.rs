//! Notebook chat scope and typed views over the existing ranking candidates.
use crate::{
    ApiError, Result, insights, retrieval, source_selection,
    store::{self, Page},
};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

const NOTE_PREFIX: &str = "note:";
const INSIGHT_PREFIX: &str = "insight:";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Level {
    Excluded,
    Insights,
    Full,
}

#[derive(Clone)]
pub(crate) struct ChatSelection {
    legacy_sources: Option<Vec<String>>,
    source_context: Option<BTreeMap<String, Level>>,
    notes: Vec<String>,
}

impl ChatSelection {
    pub(crate) fn parse(body: &Value) -> Result<Self> {
        let legacy_sources = source_selection(body)?;
        let source_context = body.get("source_context").map(|value| {
            if legacy_sources.is_some() {
                return Err(ApiError::validation("不能同时提供 source_context 和 source_ids"));
            }
            let invalid = || ApiError::validation("source_context 必须是最多 1000 个资料 ID 到 excluded、insights 或 full 的映射");
            let object = value.as_object().filter(|v| v.len() <= 1000).ok_or_else(invalid)?;
            object.iter().map(|(id, level)| {
                if id.trim().is_empty() || id.len() > 100 || id.contains('\0') {
                    return Err(invalid());
                }
                let level = serde_json::from_value(level.clone()).map_err(|_| invalid())?;
                Ok((id.clone(), level))
            }).collect::<Result<BTreeMap<_, _>>>()
        }).transpose()?;
        Ok(Self {
            legacy_sources,
            source_context,
            notes: note_selection(body)?.unwrap_or_default(),
        })
    }

    pub(crate) fn default_mode(&self) -> &'static str {
        if self.source_context.is_some() {
            "context"
        } else {
            "retrieval"
        }
    }
}

/// The permitted inputs for a chat turn, not just whatever the answer cited.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ScopeStamp {
    notebook_id: String,
    source_revisions: BTreeMap<String, String>,
    notes: BTreeMap<String, String>,
}

impl ScopeStamp {
    pub(crate) fn allows(&self, previous: &Self) -> bool {
        self.notebook_id == previous.notebook_id
            && previous
                .source_revisions
                .iter()
                .all(|(id, revision)| self.source_revisions.get(id) == Some(revision))
            && previous
                .notes
                .iter()
                .all(|(id, revision)| self.notes.get(id) == Some(revision))
    }

    pub(crate) fn notebook_id(&self) -> &str {
        &self.notebook_id
    }
    pub(crate) fn source_revision(&self, id: &str) -> Option<&str> {
        self.source_revisions.get(id).map(String::as_str)
    }
    pub(crate) fn note_revision(&self, id: &str) -> Option<&str> {
        self.notes.get(id).map(String::as_str)
    }
}

/// The scope recorded on a committed answer, if that answer still exists.
/// A deleted chat has no stamp, so nothing can be proven about the membership
/// generation the answer was written against.
pub(crate) fn message_scope(db: &Connection, message_id: &str) -> Result<Option<ScopeStamp>> {
    let raw: Option<Option<String>> = db
        .query_row(
            "SELECT evidence_scope FROM messages WHERE id=?1 AND role='assistant'",
            [message_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw
        .flatten()
        .and_then(|value| serde_json::from_str(&value).ok()))
}

/// The live revision of one source inside one notebook, computed exactly the
/// way a chat turn would compute it. `None` means the source is not a member.
pub(crate) fn live_source_revision(
    db: &Connection,
    notebook_id: &str,
    source_id: &str,
) -> Result<Option<String>> {
    let row: Option<(String, String, String, String)> = db
        .query_row(
            "SELECT s.title,s.content_hash,ns.chat_revision || s.evidence_revision,s.kind
             FROM sources s JOIN notebook_sources ns ON ns.source_id=s.id
             WHERE ns.notebook_id=?1 AND s.id=?2",
            [notebook_id, source_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((title, content_hash, link_revision, _kind)) = row else {
        return Ok(None);
    };
    let entries = insights::for_source(db, source_id)?;
    let insight_revisions = entries
        .iter()
        .map(|entry| (&entry.id, revision(&entry.title, &entry.content)))
        .collect::<Vec<_>>();
    let stamp = serde_json::to_string(&(&title, link_revision, Some(&content_hash), insight_revisions))?;
    Ok(Some(retrieval::hash(&stamp)))
}

/// The live revision of one note, computed the way a chat turn computes it.
pub(crate) fn live_note_revision(db: &Connection, note_id: &str) -> Result<Option<String>> {
    let row: Option<(String, String)> = db
        .query_row("SELECT title,content FROM notes WHERE id=?1", [note_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    Ok(row.map(|(title, content): (String, String)| revision(&title, &content)))
}

fn revision(title: &str, content: &str) -> String {
    retrieval::hash(&format!("{}:{title}{content}", title.len()))
}

pub(crate) struct InsightOrigin {
    id: String,
    title: String,
    source_title: String,
}

pub(crate) struct ChatEvidence {
    pub candidates: Vec<retrieval::Chunk>,
    pub scope: ScopeStamp,
    pub insight_origins: HashMap<String, InsightOrigin>,
}

pub(crate) fn chat_evidence(
    db: &Connection,
    notebook_id: &str,
    selection: &ChatSelection,
    include_candidates: bool,
) -> Result<ChatEvidence> {
    let legacy_ids = selection
        .legacy_sources
        .as_ref()
        .map(|ids| ids.iter().collect::<HashSet<_>>());
    let mut stmt = db.prepare(
        "SELECT s.id,s.title,s.content_hash,ns.chat_revision || s.evidence_revision FROM sources s JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 ORDER BY s.created_at,s.id",
    )?;
    let sources = stmt
        .query_map([notebook_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut source_revisions = BTreeMap::new();
    let mut candidates = Vec::new();
    let mut insight_origins = HashMap::new();
    for (id, title, content_hash, link_revision) in sources {
        let level = match &selection.source_context {
            Some(levels) => levels.get(&id).copied().unwrap_or(Level::Excluded),
            None if legacy_ids.as_ref().is_none_or(|ids| ids.contains(&id)) => Level::Full,
            None => Level::Excluded,
        };
        if level == Level::Excluded {
            continue;
        }
        let entries = if selection.source_context.is_some() {
            insights::for_source(db, &id)?
        } else {
            vec![]
        };
        if level == Level::Insights && entries.is_empty() {
            return Err(ApiError::validation(
                "所选资料没有可用洞见，请刷新后调整上下文",
            ));
        }
        let insight_revisions = entries
            .iter()
            .map(|entry| (&entry.id, revision(&entry.title, &entry.content)))
            .collect::<Vec<_>>();
        let raw_revision = (level == Level::Full).then_some(&content_hash);
        let stamp =
            serde_json::to_string(&(&title, link_revision, raw_revision, insight_revisions))?;
        if include_candidates {
            if level == Level::Full {
                candidates.extend(store::source_chunks(db, &id)?);
            }
            for entry in entries {
                let key = format!("{INSIGHT_PREFIX}{}", entry.id);
                candidates.push(retrieval::Chunk {
                    id: key.clone(),
                    source_id: id.clone(),
                    source_title: format!("{title} · {}", entry.title),
                    content_hash: retrieval::hash(&entry.content),
                    start_char: 0,
                    end_char: entry.content.chars().count() as i64,
                    content: entry.content,
                    page: None,
                    ordinal: 0,
                    score: None,
                });
                insight_origins.insert(
                    key,
                    InsightOrigin {
                        id: entry.id,
                        title: entry.title,
                        source_title: title.clone(),
                    },
                );
            }
        }
        source_revisions.insert(id, retrieval::hash(&stamp));
    }
    let missing = if let Some(levels) = &selection.source_context {
        levels
            .iter()
            .any(|(id, level)| *level != Level::Excluded && !source_revisions.contains_key(id))
    } else {
        legacy_ids.is_some_and(|ids| ids.into_iter().any(|id| !source_revisions.contains_key(id)))
    };
    if missing {
        return Err(ApiError::validation(
            "所选资料不属于当前笔记本或已移除，请刷新资料列表",
        ));
    }
    let notes = store::scoped_notes(db, notebook_id, Some(&selection.notes))?;
    let note_revisions = notes
        .iter()
        .map(|note| (note.id.clone(), revision(&note.title, &note.content)))
        .collect();
    if include_candidates {
        append_notes(&mut candidates, notes);
    }
    Ok(ChatEvidence {
        candidates,
        scope: ScopeStamp {
            notebook_id: notebook_id.to_owned(),
            source_revisions,
            notes: note_revisions,
        },
        insight_origins,
    })
}

pub(crate) fn verify_chat_scope(
    db: &Connection,
    notebook_id: &str,
    selection: &ChatSelection,
    expected: &ScopeStamp,
) -> Result<()> {
    if chat_evidence(db, notebook_id, selection, false)?.scope != *expected {
        return Err(ApiError::validation(
            "资料、洞见或笔记范围已改变，未保存本次回答，请重试",
        ));
    }
    Ok(())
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

pub(crate) fn append_notes(chunks: &mut Vec<retrieval::Chunk>, notes: Vec<store::NoteDocument>) {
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

pub(crate) fn is_insight(chunk: &retrieval::Chunk) -> bool {
    chunk.id.starts_with(INSIGHT_PREFIX)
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
    insight_origins: &HashMap<String, InsightOrigin>,
    versions: &HashMap<String, String>,
) -> Result<Value> {
    let records = retrieval::parse_citation_labels(answer, chunks.len())?.into_iter().map(|label| {
        let chunk = &chunks[label - 1];
        if is_insight(chunk) {
            let origin = insight_origins.get(&chunk.id).ok_or_else(|| ApiError::internal("洞见引用缺少来源"))?;
            return Ok(json!({"label":label,"kind":"insight","source_id":chunk.source_id,"source_title":origin.source_title,
                "insight_id":origin.id,"insight_title":origin.title,"page":null,"content":chunk.content,"content_hash":chunk.content_hash}));
        }
        if !is_note(chunk) {
            // Name the version this turn was answered against.
            return Ok(retrieval::source_citation_in_version(
                label,
                chunk,
                versions.get(&chunk.source_id).map(String::as_str),
            ));
        }
        let revision = scope.notes.get(&chunk.source_id)
            .ok_or_else(|| ApiError::internal("笔记引用缺少上下文版本"))?;
        Ok(json!({"label":label,"kind":"note","note_id":chunk.source_id,"note_title":chunk.source_title,
            "note_revision":revision,"page":null,"content":chunk.content,"content_hash":chunk.content_hash}))
    }).collect::<Result<Vec<_>>>()?;
    Ok(json!(records))
}
