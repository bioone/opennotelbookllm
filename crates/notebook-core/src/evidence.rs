//! Notebook chat scope and typed views over the existing ranking candidates.
use crate::{
    ApiError, Result, grounded_reply, insights, retrieval, source_selection,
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

/// Older clients used this prefix to identify a retrieval refusal.
pub(crate) const INSUFFICIENT_MARKER: &str = "> 依据不足：";

pub(crate) fn insufficient_note() -> String {
    format!(
        "{INSUFFICIENT_MARKER}本轮检索和送达的资料没有提供可核查的回答依据。请换一种问法、勾选更相关的资料，或改用全文上下文模式。"
    )
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum AnswerKind {
    Cited,
    /// A plain-text reply, or an answer restored from before outcomes existed:
    /// readable and keepable, but never presented as verified evidence.
    LegacyUnverified,
    ModelOmittedCitations,
    InsufficientEvidence,
    PartialEvidence,
    ConflictingEvidence,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum AnswerReason {
    CitationsPresent,
    ReplyHadNoLabels,
    NoEvidenceSent,
    RetrievalMatchedNothing,
    VerifiedExcerpts,
    ModelReportedInsufficient,
    PartialEvidence,
    ConflictingEvidence,
}

/// The persisted grounding status and counts for the evidence a turn actually sent.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AnswerOutcome {
    kind: AnswerKind,
    reason: AnswerReason,
    citation_count: usize,
    evidence_items: usize,
    matched_items: usize,
    relevance_measured: bool,
}

impl AnswerOutcome {
    fn refuses(&self) -> bool {
        self.kind == AnswerKind::InsufficientEvidence
    }

    pub(crate) fn json(&self) -> Value {
        json!(self)
    }
}

pub(crate) fn validate_saved_outcome(outcome: &AnswerOutcome, citations: &Value) -> Result<()> {
    use AnswerKind::*;
    use AnswerReason as Reason;
    let invalid = || ApiError::validation("回答的证据状态或引用数量无效");
    let citations = citations.as_array().ok_or_else(invalid)?;
    let mut seen = HashSet::new();
    if outcome.citation_count != citations.len()
        || outcome.matched_items > outcome.evidence_items
        || outcome.evidence_items > retrieval::MAX_CITATIONS_PER_TURN
        || citations.iter().any(|record| {
            record["label"].as_u64().is_none_or(|label|
                label == 0 || label > outcome.evidence_items as u64 || !seen.insert(label))
        })
    {
        return Err(invalid());
    }
    let count = outcome.citation_count;
    let consistent = match (outcome.kind, outcome.reason) {
        (Cited, Reason::CitationsPresent | Reason::VerifiedExcerpts) => count > 0,
        (LegacyUnverified, Reason::CitationsPresent) => count > 0,
        (LegacyUnverified, Reason::ReplyHadNoLabels) => count == 0,
        (ModelOmittedCitations, Reason::ReplyHadNoLabels) => count == 0 && outcome.evidence_items > 0,
        (InsufficientEvidence, Reason::ModelReportedInsufficient) => count == 0,
        (InsufficientEvidence, Reason::NoEvidenceSent) => count == 0 && outcome.evidence_items == 0,
        (InsufficientEvidence, Reason::RetrievalMatchedNothing) =>
            count == 0 && outcome.relevance_measured && outcome.matched_items == 0,
        (PartialEvidence, Reason::PartialEvidence) => count > 0,
        (ConflictingEvidence, Reason::ConflictingEvidence) => count >= 2,
        _ => false,
    };
    if !consistent {
        return Err(invalid());
    }
    Ok(())
}

fn matched_items(evidence: &[retrieval::Chunk]) -> usize {
    evidence.iter().filter(|chunk| chunk.score.is_some_and(|score| score > 0.0)).count()
}

pub(crate) fn grounded_outcome(
    outcome: grounded_reply::Outcome,
    citation_count: usize,
    evidence: &[retrieval::Chunk],
    relevance_measured: bool,
) -> AnswerOutcome {
    use grounded_reply::Outcome::*;
    let (kind, reason) = match outcome {
        Answered => (AnswerKind::Cited, AnswerReason::VerifiedExcerpts),
        Insufficient => (AnswerKind::InsufficientEvidence, AnswerReason::ModelReportedInsufficient),
        Partial => (AnswerKind::PartialEvidence, AnswerReason::PartialEvidence),
        Conflict => (AnswerKind::ConflictingEvidence, AnswerReason::ConflictingEvidence),
        // Assigned by the reader; a model envelope claiming it is refused.
        LegacyUnverified => (
            AnswerKind::LegacyUnverified,
            if citation_count > 0 { AnswerReason::CitationsPresent } else { AnswerReason::ReplyHadNoLabels },
        ),
    };
    AnswerOutcome {
        kind, reason, citation_count, evidence_items:evidence.len(),
        matched_items:matched_items(evidence), relevance_measured,
    }
}

/// The outcome of one turn, from the two things the system measured: the labels
/// the reply carried, and whether the evidence it actually sent had been matched
/// to the question.
///
/// `relevance_measured` is true only when the turn ranked its evidence, so a
/// full-text turn never claims the system found no evidence. This is not a
/// semantic check: an answer may cite a passage the ranking never matched, and
/// that is reported as cited with `matched_items: 0` rather than as a wrong
/// answer. A label outside the sent evidence is still an error, not an outcome.
pub(crate) fn answer_outcome(
    answer: &str,
    evidence: &[retrieval::Chunk],
    relevance_measured: bool,
) -> Result<AnswerOutcome> {
    let labels = retrieval::parse_citation_labels(answer, evidence.len())?;
    let matched = matched_items(evidence);
    let (kind, reason) = if !labels.is_empty() {
        // A plain-text reply can carry labels, but nothing verified its quotes,
        // so it is kept as an explicitly unverified answer rather than cited.
        (AnswerKind::LegacyUnverified, AnswerReason::CitationsPresent)
    } else if evidence.is_empty() {
        (AnswerKind::InsufficientEvidence, AnswerReason::NoEvidenceSent)
    } else if relevance_measured && matched == 0 {
        (AnswerKind::InsufficientEvidence, AnswerReason::RetrievalMatchedNothing)
    } else {
        (AnswerKind::ModelOmittedCitations, AnswerReason::ReplyHadNoLabels)
    };
    Ok(AnswerOutcome {
        kind,
        reason,
        citation_count: labels.len(),
        evidence_items: evidence.len(),
        matched_items: matched,
        relevance_measured,
    })
}

/// The outcome of an answer that never carried a structured envelope: an older
/// bundle restored into this workspace, or a plain-text reply. The counts come
/// from the citations it actually stored, so the record stays checkable without
/// pretending the quotes were verified.
pub(crate) fn legacy_outcome(citations: &Value) -> AnswerOutcome {
    let snapshots = citations.as_array().cloned().unwrap_or_default();
    let max_label = snapshots
        .iter()
        .filter_map(|record| record["label"].as_u64())
        .max()
        .unwrap_or(0);
    AnswerOutcome {
        kind: AnswerKind::LegacyUnverified,
        reason: if snapshots.is_empty() {
            AnswerReason::ReplyHadNoLabels
        } else {
            AnswerReason::CitationsPresent
        },
        citation_count: snapshots.len(),
        evidence_items: usize::try_from(max_label.max(snapshots.len() as u64)).unwrap_or(0),
        matched_items: 0,
        relevance_measured: false,
    }
}

/// A legacy response with a measured absence of evidence saves a refusal only.
pub(crate) fn saved_answer(answer: &str, outcome: &AnswerOutcome) -> String {
    if outcome.refuses() {
        insufficient_note()
    } else {
        answer.to_owned()
    }
}

#[cfg(test)]
mod outcome_tests {
    use super::*;

    fn evidence(score: Option<f64>) -> retrieval::Chunk {
        retrieval::Chunk {
            id: "chunk".into(),
            source_id: "source".into(),
            source_title: "潮位计记录".into(),
            content_hash: retrieval::hash("读数"),
            start_char: 0,
            end_char: 2,
            content: "读数".into(),
            page: None,
            ordinal: 0,
            score,
        }
    }

    #[test]
    fn the_same_reply_is_a_model_omission_or_a_refusal_depending_on_the_evidence() {
        // What separates the two states is not the wording of the reply but
        // whether the turn's own ranking matched anything to cite.
        let matched = answer_outcome("资料没有回答这一点。", &[evidence(Some(1.0))], true).unwrap();
        assert_eq!(matched.kind, AnswerKind::ModelOmittedCitations);
        assert!(!matched.refuses());
        assert_eq!(matched.matched_items, 1);
        assert!(!saved_answer("资料没有回答这一点。", &matched).contains(INSUFFICIENT_MARKER));

        let unmatched = answer_outcome("资料没有回答这一点。", &[evidence(None)], true).unwrap();
        assert_eq!(unmatched.kind, AnswerKind::InsufficientEvidence);
        assert!(unmatched.refuses());
        assert_eq!(unmatched.matched_items, 0);
        assert!(saved_answer("资料没有回答这一点。", &unmatched).contains(INSUFFICIENT_MARKER));
    }

    #[test]
    fn a_full_text_turn_never_claims_the_ranking_found_nothing() {
        let outcome = answer_outcome("资料没有回答这一点。", &[evidence(None)], false).unwrap();
        assert_eq!(outcome.kind, AnswerKind::ModelOmittedCitations);
        assert!(!outcome.relevance_measured);
        assert!(!outcome.refuses());
    }

    #[test]
    fn a_labeled_plain_answer_is_unverified_and_a_foreign_label_is_an_error() {
        // R2-T06: a plain-text reply with labels is readable but never cited.
        let plain = answer_outcome("读数见资料。[1]", &[evidence(Some(2.0))], true).unwrap();
        assert_eq!(plain.kind, AnswerKind::LegacyUnverified);
        assert_eq!(plain.reason, AnswerReason::CitationsPresent);
        assert_eq!(plain.citation_count, 1);
        assert!(!plain.refuses());
        assert!(answer_outcome("读数见资料。[2]", &[evidence(Some(2.0))], true).is_err());
    }
}

pub(crate) fn citations(
    answer: &str,
    chunks: &[retrieval::Chunk],
    scope: &ScopeStamp,
    insight_origins: &HashMap<String, InsightOrigin>,
    versions: &HashMap<String, String>,
) -> Result<Value> {
    let records = retrieval::parse_citation_labels(answer, chunks.len())?
        .into_iter()
        .map(|label| citation(label, &chunks[label - 1], scope, insight_origins, versions))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!(records))
}

fn citation(
    label: usize,
    chunk: &retrieval::Chunk,
    scope: &ScopeStamp,
    insight_origins: &HashMap<String, InsightOrigin>,
    versions: &HashMap<String, String>,
) -> Result<Value> {
    if is_insight(chunk) {
        let origin = insight_origins.get(&chunk.id).ok_or_else(|| ApiError::internal("洞见引用缺少来源"))?;
        return Ok(json!({"label":label,"kind":"insight","source_id":chunk.source_id,"source_title":origin.source_title,
            "insight_id":origin.id,"insight_title":origin.title,"page":null,"content":chunk.content,"content_hash":chunk.content_hash}));
    }
    if !is_note(chunk) {
        return Ok(retrieval::source_citation_in_version(
            label, chunk, versions.get(&chunk.source_id).map(String::as_str),
        ));
    }
    let revision = scope.notes.get(&chunk.source_id)
        .ok_or_else(|| ApiError::internal("笔记引用缺少上下文版本"))?;
    Ok(json!({"label":label,"kind":"note","note_id":chunk.source_id,"note_title":chunk.source_title,
        "note_revision":revision,"page":null,"content":chunk.content,"content_hash":chunk.content_hash}))
}

pub(crate) fn grounded_citations(
    quotes: &[grounded_reply::VerifiedQuote],
    chunks: &[retrieval::Chunk],
    scope: &ScopeStamp,
    insight_origins: &HashMap<String, InsightOrigin>,
    versions: &HashMap<String, String>,
) -> Result<Value> {
    let records = quotes.iter().map(|quote| {
        let chunk = quote.reference.checked_sub(1).and_then(|index| chunks.get(index))
            .ok_or_else(|| ApiError::internal("已校验的引用编号超出实际发送的证据"))?;
        let mut record = citation(quote.reference, chunk, scope, insight_origins, versions)?;
        record["content"] = json!(quote.quote);
        record["content_hash"] = json!(retrieval::hash(&quote.quote));
        // A note chunk is a window into a note. Its existing note revision
        // authorizes opening the whole note, without mislabelling this chunk's
        // hash as the entire note's hash.
        if !is_note(chunk) {
            record["excerpt_anchor"] = json!({
                "start_char":quote.start_char,
                "record_hash":chunk.content_hash,
            });
        }
        Ok(record)
    }).collect::<Result<Vec<_>>>()?;
    Ok(json!(records))
}
