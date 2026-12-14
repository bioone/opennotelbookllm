//! Portable transcript snapshots: no local provider choice or prompt provenance.
use super::{
    INPUT_CEILING, MAX_ANSWER, MAX_CITATIONS, MAX_QUESTION, MAX_SESSIONS, MAX_TITLE, MAX_TURNS,
    Turn, insert_turn, sessions, turns,
};
use crate::{
    ApiError, Result, citation_resolve::excerpt_matches, epub_chapters::Chapter,
    grounded_reply::{Outcome, PARTIAL_NOTE, REFUSAL},
    id, optional_text, required, retrieval, store,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) fn export(db: &Connection, source: &str) -> Result<Vec<Value>> {
    sessions(db, source)?
        .into_iter()
        .map(|item| {
            let mut transcript = turns(db, &item.id)?;
            for turn in &mut transcript {
                strip_workspace_versions(turn);
            }
            Ok(json!({"id":item.id,"title":item.title,"created_at":item.created_at,
            "updated_at":item.updated_at,"turns":transcript}))
        })
        .collect()
}

pub(crate) fn restore(
    db: &Connection,
    old_source: &str,
    new_source: &str,
    original: &str,
    entries: &[Value],
    version: u64,
    ids: &mut crate::transfer::ChildIds,
) -> Result<()> {
    if entries.len() > MAX_SESSIONS as usize {
        return Err(ApiError::validation("资料会话备份数量超过上限"));
    }
    let mut seen = HashSet::new();
    let mut count: i64 = db.query_row(
        "SELECT COUNT(*) FROM source_chat_sessions WHERE source_id=?1",
        [new_source],
        |r| r.get(0),
    )?;
    let source = RestoredSource {
        old: old_source,
        new: new_source,
        original,
        current_hash: if version >= 16 {
            Some(db.query_row(
                "SELECT content_hash FROM sources WHERE id=?1",
                [new_source],
                |row| row.get(0),
            )?)
        } else {
            None
        },
        chapters: restored_chapters(db, new_source)?,
        version,
    };
    for entry in entries {
        let sid = ids.session(uuid(entry)?)?;
        if !seen.insert(sid.clone()) {
            return Err(ApiError::validation("备份包含重复的资料会话 ID"));
        }
        let title = required(entry, "title", MAX_TITLE)?;
        let created = timestamp(entry, "created_at")?;
        let updated = timestamp(entry, "updated_at")?;
        let entries = list(&entry["turns"], MAX_TURNS as usize)?;
        let mut transcript = Vec::with_capacity(entries.len());
        let mut turn_ids = HashSet::new();
        for value in entries {
            let mut turn = restore_turn(db, &source, value, ids)?;
            turn.id = ids.turn(turn.id)?;
            if !turn_ids.insert(turn.id.clone()) {
                return Err(ApiError::validation("备份包含重复的资料问答 ID"));
            }
            transcript.push(turn);
        }
        let existing: Option<(String, String, String, String)> = db.query_row(
            "SELECT source_id,title,created_at,updated_at FROM source_chat_sessions WHERE id=?1",
            [&sid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).optional()?;
        if let Some((owner, current_title, created_at, updated_at)) = existing {
            if owner != new_source
                || title != current_title
                || created_at != created
                || updated_at != updated
            {
                return Err(conflicting_transcript());
            }
            merge_outcomes(db, &sid, &mut transcript)?;
            continue;
        }
        count += 1;
        if count > MAX_SESSIONS {
            return Err(ApiError::validation(
                "合并后资料会话数量超过上限，导入已回滚",
            ));
        }
        db.execute("INSERT INTO source_chat_sessions(id,source_id,title,created_at,updated_at,instance) VALUES(?1,?2,?3,?4,?5,?6)",
            params![sid,new_source,title,created,updated,id()])?;
        for turn in &transcript {
            let collision: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM source_chat_turns WHERE id=?1)",
                [&turn.id],
                |r| r.get(0),
            )?;
            if collision {
                return Err(ApiError::validation("资料问答与已有记录冲突，导入已回滚"));
            }
            insert_turn(db, &sid, turn, None)?;
        }
    }
    Ok(())
}

fn strip_workspace_versions(turn: &mut Turn) {
    for citation in &mut turn.citations {
        if let Some(fields) = citation.as_object_mut() {
            fields.remove("version_id");
        }
    }
}

fn conflicting_transcript() -> ApiError {
    ApiError::validation("资料会话与已有记录冲突，导入已回滚")
}

fn merge_outcomes(db: &Connection, sid: &str, transcript: &mut [Turn]) -> Result<()> {
    let existing = turns(db, sid)?;
    if existing.len() != transcript.len() {
        return Err(conflicting_transcript());
    }
    for (mut saved, archived) in existing.into_iter().zip(transcript) {
        strip_workspace_versions(&mut saved);
        let saved_outcome = saved.answer_outcome.take();
        let archived_outcome = archived.answer_outcome.take();
        if saved != *archived {
            return Err(conflicting_transcript());
        }
        match (saved_outcome, archived_outcome) {
            (Some(saved), Some(archived)) if saved != archived => {
                return Err(conflicting_transcript());
            }
            (None, Some(outcome)) => {
                db.execute(
                    "UPDATE source_chat_turns SET answer_outcome=?1
                     WHERE id=?2 AND session_id=?3 AND answer_outcome IS NULL",
                    params![outcome.as_str(), saved.id, sid],
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn list(value: &Value, max: usize) -> Result<&[Value]> {
    value
        .as_array()
        .filter(|a| a.len() <= max)
        .map(Vec::as_slice)
        .ok_or_else(|| ApiError::validation("资料对话备份列表格式无效或数量超限"))
}

fn timestamp(value: &Value, key: &str) -> Result<String> {
    let stamp = required(value, key, 40)?;
    chrono::DateTime::parse_from_rfc3339(&stamp)
        .map_err(|_| ApiError::validation("资料对话的保存时间无效"))?;
    Ok(stamp)
}

fn uuid(value: &Value) -> Result<String> {
    let input = required(value, "id", 36)?;
    if !is_stable_id(&input) {
        return Err(ApiError::validation("资料对话备份 ID 无效"));
    }
    Ok(input)
}

fn is_stable_id(input: &str) -> bool {
    uuid::Uuid::parse_str(input).is_ok_and(|uuid| uuid.hyphenated().to_string() == input)
}

struct RestoredSource<'a> {
    old: &'a str,
    new: &'a str,
    original: &'a str,
    current_hash: Option<String>,
    /// The chapters of the parse the source was restored with.
    chapters: Vec<Chapter>,
    version: u64,
}

fn restored_chapters(db: &Connection, source: &str) -> Result<Vec<Chapter>> {
    let version: Option<String> = db
        .query_row(
            "SELECT version_id FROM sources WHERE id=?1",
            [source],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    match version {
        Some(version) => crate::epub_chapters::list(db, &version),
        None => Ok(Vec::new()),
    }
}

/// A chapter a saved citation names must be one of the chapters the restored
/// source really has, and the excerpt must sit where the citation says.
fn restored_chapter(
    source: &RestoredSource<'_>,
    citation: &Value,
    anchor: Option<&Value>,
    quote_chars: usize,
) -> Result<Option<(Chapter, usize)>> {
    let Some(value) = citation.get("epub_chapter").filter(|value| !value.is_null()) else {
        if citation.get("source_start_char").is_some_and(|value| !value.is_null()) {
            return Err(chapter_mismatch());
        }
        return Ok(None);
    };
    if source.version < 18 {
        return Err(ApiError::validation("章节引用仅可随 v18 或更新备份导入"));
    }
    let chapter = crate::epub_chapters::decode_one(value)?;
    if !source.chapters.contains(&chapter) {
        return Err(chapter_mismatch());
    }
    let Some(anchor) = anchor else {
        return Err(chapter_mismatch());
    };
    let invalid = || chapter_mismatch();
    let relative = anchor["start_char"]
        .as_u64()
        .and_then(|start| usize::try_from(start).ok())
        .ok_or_else(invalid)?;
    let length = chapter
        .end_char
        .checked_sub(chapter.start_char)
        .ok_or_else(invalid)?;
    let start = relative
        .checked_add(quote_chars)
        .filter(|end| *end <= length)
        .and_then(|_| chapter.start_char.checked_add(relative))
        .ok_or_else(invalid)?;
    if citation["source_start_char"].as_u64() != u64::try_from(start).ok() {
        return Err(chapter_mismatch());
    }
    Ok(Some((chapter, start)))
}

fn chapter_mismatch() -> ApiError {
    ApiError::validation("备份中的章节与恢复后的资料章节不一致，导入已回滚")
}

fn restore_turn(
    db: &Connection,
    source: &RestoredSource<'_>,
    value: &Value,
    ids: &crate::transfer::ChildIds,
) -> Result<Turn> {
    let allow_outcomes = source.version >= 16;
    let answer = required(value, "answer", MAX_ANSWER)?;
    let labels = retrieval::parse_citation_labels(&answer, MAX_CITATIONS)
        .map_err(|_| ApiError::validation("资料问答的引用编号无效"))?;
    let entries = list(&value["citations"], MAX_CITATIONS)?;
    if entries.len() != labels.len() {
        return Err(ApiError::validation("资料问答与引用快照不一致"));
    }
    let answer_outcome = if let Some(raw) = value.get("answer_outcome").filter(|value| !value.is_null()) {
        if !allow_outcomes {
            return Err(ApiError::validation("资料问答结果仅可随 v16 或更新备份导入"));
        }
        let outcome: Outcome = serde_json::from_value(raw.clone())
            .map_err(|_| ApiError::validation("资料问答结果无效"))?;
        let valid = match outcome {
            Outcome::Insufficient => answer == REFUSAL && entries.is_empty(),
            Outcome::Answered => !entries.is_empty(),
            Outcome::Partial => !entries.is_empty() && answer.ends_with(PARTIAL_NOTE),
            Outcome::Conflict => entries.len() >= 2,
            // Legacy text keeps its snapshots but is not a verified answer.
            Outcome::LegacyUnverified => true,
        };
        if !valid {
            return Err(ApiError::validation("资料问答结果与回答或引用不一致"));
        }
        Some(outcome)
    } else {
        None
    };
    let mut citations = Vec::new();
    let mut content_bytes = 0;
    for (&label, cite) in labels.iter().zip(entries) {
        if cite["label"] != label || cite["source_id"] != source.old || !cite["page"].is_null() {
            return Err(ApiError::validation(
                "资料问答引用不属于这条资料，导入已回滚",
            ));
        }
        let text = required(cite, "content", INPUT_CEILING)?;
        content_bytes += text.len();
        let hash = retrieval::hash(&text);
        if content_bytes > INPUT_CEILING || cite["content_hash"] != hash {
            return Err(ApiError::validation("资料问答引用快照校验失败"));
        }
        let source_title = required(cite, "source_title", MAX_TITLE)?;
        let mut result = json!({"label":label,"source_id":source.new,"source_title":source_title,
            "page":null,"content":text,"content_hash":hash});
        let anchor = cite.get("excerpt_anchor").filter(|_| allow_outcomes);
        let chapter = restored_chapter(source, cite, anchor, text.chars().count())?;
        match cite["kind"].as_str() {
            // v6 allows a previous revision. Owner and digest are checked above;
            // restored turns never regain a trusted scope for model history.
            Some("source_excerpt")
                if label == 1 && (source.version >= 6 || source.original.starts_with(&text)) =>
            {
                result["kind"] = json!("source_excerpt");
                // The passage the excerpt was read from is part of the citation
                // identity: rebind it in the restored source, so a restored turn
                // matches the one it was exported from and keeps its locator.
                let passage = restored_passage(db, source.new, &text)?;
                if let Some(passage) = &passage {
                    result["chunk_id"] = json!(passage.id);
                    result["start_char"] = json!(passage.start_char + passage.excerpt_offset as i64);
                }
                if let Some(anchor) = anchor {
                    result["source_content_hash"] = restore_source_anchor(
                        source,
                        cite,
                        anchor,
                        &text,
                        passage.as_ref(),
                        chapter.as_ref().map(|(chapter, _)| chapter),
                    )?;
                }
                if let Some((chapter, start)) = chapter {
                    result["epub_chapter"] = chapter.json();
                    result["source_start_char"] = json!(start);
                }
            }
            Some("insight") if label > 1 || anchor.is_some() => {
                let title = required(cite, "insight_title", 200)?;
                let insight = optional_text(cite, "insight_id", 36)?;
                if insight.as_deref().is_some_and(|iid| !is_stable_id(iid)) {
                    return Err(ApiError::validation("资料问答的洞见引用 ID 无效"));
                }
                let insight = if ids.independent() {
                    insight.as_deref().and_then(|old| ids.insight(old, source.old))
                } else {
                    insight.as_deref()
                };
                if let Some(iid) = insight {
                    let live: Option<(String, String, String)> = db
                        .query_row(
                            "SELECT source_id,title,content FROM source_insights WHERE id=?1",
                            [iid],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()?;
                    if let Some((owner, live_title, content)) = live {
                        let same_record = anchor.is_some_and(|value| value["record_hash"] == retrieval::hash(&content));
                        if owner != source.new
                            || (anchor.is_none() && (live_title != title || content != text))
                            || (same_record && !excerpt_matches(cite, &content))
                        {
                            return Err(ApiError::validation("资料问答的洞见引用与已有记录冲突"));
                        }
                    }
                }
                // A deleted insight remains an immutable snapshot and cannot open outside this source.
                result["kind"] = json!("insight");
                result["insight_id"] = json!(insight);
                result["insight_title"] = json!(title);
                if let Some(anchor) = anchor {
                    crate::transfer::validate_excerpt_anchor(anchor, text.chars().count(), INPUT_CEILING)?;
                }
            }
            _ => {
                if chapter.is_some() {
                    return Err(chapter_mismatch());
                }
                return Err(ApiError::validation("资料问答的引用快照与原文不一致"));
            }
        }
        if let Some(anchor) = anchor {
            result["excerpt_anchor"] = anchor.clone();
        } else if answer_outcome.is_some_and(|outcome| outcome != Outcome::LegacyUnverified) {
            // Only a verified outcome promises a checked excerpt position; a
            // legacy answer keeps its plain snapshot.
            return Err(ApiError::validation("已核对的资料问答引用缺少摘录位置"));
        }
        citations.push(result);
    }
    // The turn says which chapter it asked about. Every chapter citation in it
    // must name that chapter, and a chapter citation cannot appear in a turn
    // that names none.
    let turn_chapter = value
        .get("epub_chapter")
        .filter(|value| !value.is_null())
        .map(|value| {
            if source.version < 18 {
                return Err(ApiError::validation("章节问答仅可随 v18 或更新备份导入"));
            }
            let chapter = crate::epub_chapters::decode_one(value)?;
            if !source.chapters.contains(&chapter) {
                return Err(chapter_mismatch());
            }
            Ok(chapter)
        })
        .transpose()?;
    let mut cited = Vec::new();
    for citation in &citations {
        if let Some(value) = citation.get("epub_chapter") {
            cited.push(crate::epub_chapters::decode_one(value)?);
        }
    }
    let named = turn_chapter.as_ref();
    if cited.first() != named || cited.iter().any(|chapter| Some(chapter) != named) {
        return Err(chapter_mismatch());
    }
    Ok(Turn {
        id: uuid(value)?,
        question: required(value, "question", MAX_QUESTION)?,
        answer,
        answer_outcome,
        epub_chapter: turn_chapter.map(|chapter| chapter.json()),
        citations,
        context_truncated: value["context_truncated"]
            .as_bool()
            .ok_or_else(|| ApiError::validation("资料问答缺少截断状态"))?,
        created_at: timestamp(value, "created_at")?,
    })
}

/// `chapter` is set when the excerpt was read from one chapter. Its record is
/// that chapter's text, which begins at the chapter's position in the source.
/// One passage of the restored source that contains the cited excerpt.
struct RestoredPassage {
    id: String,
    start_char: i64,
    /// The restored passage's own text. It is the record an excerpt anchor
    /// refers to, so its hash must still match the anchor's record_hash.
    content: String,
    /// The excerpt's char offset inside its passage.
    excerpt_offset: usize,
}

/// Finds the restored passage whose text contains the cited excerpt. A citation
/// that is not contained in any passage (an older whole-document snapshot)
/// keeps no passage identity and is compared against the document head, as
/// before.
fn restored_passage(db: &Connection, source_id: &str, excerpt: &str) -> Result<Option<RestoredPassage>> {
    for chunk in store::source_chunks(db, source_id)? {
        if let Some(offset) = chunk.content.find(excerpt) {
            let excerpt_offset = chunk.content[..offset].chars().count();
            return Ok(Some(RestoredPassage {
                id: chunk.id,
                start_char: chunk.start_char,
                content: chunk.content,
                excerpt_offset,
            }));
        }
    }
    Ok(None)
}

fn restore_source_anchor(
    source: &RestoredSource<'_>,
    citation: &Value,
    anchor: &Value,
    text: &str,
    passage: Option<&RestoredPassage>,
    chapter: Option<&Chapter>,
) -> Result<Value> {
    let invalid = || ApiError::validation("备份中的资料问答原文位置无效");
    let record_chars = anchor["record_chars"].as_u64()
        .filter(|count| (1..=INPUT_CEILING as u64).contains(count))
        .ok_or_else(invalid)? as usize;
    let source_hash = citation["source_content_hash"].as_str()
        .filter(|hash| hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        .ok_or_else(invalid)?;
    if anchor.as_object().is_none_or(|fields| fields.len() != 3) {
        return Err(invalid());
    }
    // The stored anchor is relative to the snapshot. A passage citation's
    // snapshot is the passage excerpt itself, already found in the restored
    // source; an older whole-document snapshot is compared against the head of
    // the document (or the chapter) it was taken from.
    let position = json!({"start_char": anchor["start_char"], "record_hash": anchor["record_hash"]});
    crate::transfer::validate_excerpt_anchor(&position, text.chars().count(), record_chars)?;
    if source.current_hash.as_deref() == Some(source_hash) {
        // The anchor's record is whichever snapshot the citation was written
        // from: a passage, a chapter head or the document head. Try every
        // candidate the restored source can offer and require an exact length
        // and hash match, so neither a passage nor a legacy head citation is
        // rejected or silently rebound.
        let head = |text: &str| {
            let end = text.char_indices().nth(record_chars).map_or(text.len(), |(offset, _)| offset);
            text[..end].to_owned()
        };
        let mut candidates = Vec::new();
        if let Some(passage) = passage {
            candidates.push(passage.content.clone());
        }
        if let Some(chapter) = chapter
            && let Some(body) = crate::epub_chapters::chapter_text(source.original, chapter)
        {
            candidates.push(head(body));
        }
        candidates.push(head(source.original));
        let matched = candidates
            .iter()
            .any(|record| record.chars().count() == record_chars && excerpt_matches(citation, record));
        if !matched {
            return Err(invalid());
        }
    }
    Ok(json!(source_hash))
}
