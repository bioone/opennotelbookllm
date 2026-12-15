//! Saving a committed answer as a note, together with the evidence that answer
//! actually carried.
//!
//! The snapshots describe only what the original answer attached. They are never
//! rebuilt from `[n]` markers in the body, from text similarity, or from the
//! caller's request, so a later edit cannot silently re-point an old citation.
use crate::{ApiError, Result, id, now, retrieval, store};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(crate) const MAX_SNAPSHOTS: usize = retrieval::MAX_CITATIONS_PER_TURN;
const MAX_ANSWER: usize = 1_000_000;
pub(crate) const MAX_EXCERPT: usize = 1400;
const MAX_TITLE: usize = 500;

fn conflict(message: &str) -> ApiError {
    ApiError {
        status: axum::http::StatusCode::CONFLICT,
        code: "conflict",
        message: message.into(),
    }
}

fn valid_request_id(value: &str) -> Result<()> {
    if !uuid::Uuid::parse_str(value).is_ok_and(|uuid| {
        uuid.get_variant() == uuid::Variant::RFC4122
            && uuid.get_version() == Some(uuid::Version::Random)
            && uuid.to_string() == value
    }) {
        return Err(ApiError::validation("request_id 必须是标准小写 v4 UUID"));
    }
    Ok(())
}

/// Validates one persisted citation snapshot. The stored content hash must match
/// the stored excerpt, so a tampered bundle cannot present invented evidence.
fn validate_snapshot(citation: &Value, seen: &mut std::collections::HashSet<u64>) -> Result<()> {
    let label = citation["label"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or_else(|| ApiError::validation("引用编号无效"))?;
    if !seen.insert(label) {
        return Err(ApiError::validation("引用编号重复"));
    }
    let text = citation["content"]
        .as_str()
        .ok_or_else(|| ApiError::validation("引用快照内容无效"))?;
    // Source Chat previously cited the actual UTF-8 prefix it sent, which
    // can be larger than a notebook-chat chunk. It has no page or chunk ID.
    let valid = match citation["kind"].as_str() {
        Some("source_excerpt") => !text.trim().is_empty()
            && !text.contains('\0')
            && text.len() <= crate::source_chat::INPUT_CEILING
            && citation["page"].is_null()
            && citation["chunk_id"].is_null(),
        Some("insight") => text.chars().count() <= retrieval::CONTEXT_CHAR_BUDGET,
        _ => text.chars().count() <= MAX_EXCERPT,
    };
    if !valid {
        return Err(ApiError::validation("引用快照内容无效"));
    }
    let digest = citation["content_hash"]
        .as_str()
        .ok_or_else(|| ApiError::validation("引用快照缺少内容摘要"))?;
    if digest != retrieval::hash(text) {
        return Err(ApiError::validation("引用快照校验失败，未保存笔记"));
    }
    let page = &citation["page"];
    if !(page.is_null() || page.as_i64().is_some_and(|p| (1..=100_000).contains(&p))) {
        return Err(ApiError::validation("引用页码无效"));
    }
    Ok(())
}

pub(crate) struct SaveRequest {
    pub notebook_id: String,
    pub message_id: String,
    pub title: String,
    pub edited_content: Option<String>,
    pub request_id: String,
}

/// Reads the committed assistant message and its notebook, refusing anything
/// that is not a committed answer in the requested notebook.
fn committed_answer(
    db: &Connection,
    notebook_id: &str,
    message_id: &str,
) -> Result<(String, Value)> {
    let row: Option<(String, String, String, String)> = db
        .query_row(
            "SELECT m.role,m.content,m.citations,s.notebook_id
             FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.id=?1",
            [message_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((role, content, citations, owner)) = row else {
        return Err(ApiError::missing("消息"));
    };
    if role != "assistant" {
        return Err(ApiError::validation("只能保存已提交的回答，不能保存用户提问"));
    }
    if owner != notebook_id {
        return Err(ApiError::validation("该回答不属于当前笔记本，未保存笔记"));
    }
    if content.chars().count() > MAX_ANSWER {
        return Err(ApiError::validation("回答过长，无法保存为笔记"));
    }
    let parsed: Value = serde_json::from_str(&citations)?;
    Ok((content, parsed))
}

pub(crate) fn save(db: &mut Connection, request: SaveRequest) -> Result<Value> {
    valid_request_id(&request.request_id)?;
    let title = request.title.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE {
        return Err(ApiError::validation("笔记标题须为 1 至 500 个字符"));
    }
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

    // A retried save reuses its request ID. The same key with different input is
    // a conflict rather than a silent overwrite.
    if let Some(existing) = tx
        .query_row(
            "SELECT o.note_id,o.origin_message_id,o.original_answer,n.notebook_id,n.title,n.content
             FROM note_origins o JOIN notes n ON n.id=o.note_id WHERE o.save_request_id=?1",
            [&request.request_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?
    {
        let (note_id, origin_message, original_answer, notebook, stored_title, stored_body) =
            existing;
        // Compare the resolved body: omitting `content` means "save the original
        // answer", so a plain retry must still replay.
        let wanted = request
            .edited_content
            .clone()
            .unwrap_or_else(|| original_answer.clone());
        let same = origin_message.as_deref() == Some(request.message_id.as_str())
            && notebook == request.notebook_id
            && stored_title == title
            && stored_body == wanted;
        if !same {
            return Err(conflict("该保存请求已用于不同的内容；请重新保存并使用新的 request_id"));
        }
        let detail = store::note_detail(&tx, &note_id)?;
        tx.commit()?;
        return Ok(json!({"note": detail, "replayed": true}));
    }

    let (original_answer, citations) =
        committed_answer(&tx, &request.notebook_id, &request.message_id)?;
    let citations = citations
        .as_array()
        .cloned()
        .ok_or_else(|| ApiError::validation("回答的引用记录无效"))?;
    if citations.len() > MAX_SNAPSHOTS {
        return Err(ApiError::validation("回答的引用数量超出本版上限"));
    }
    let mut seen = std::collections::HashSet::new();
    for citation in &citations {
        validate_snapshot(citation, &mut seen)?;
    }

    let body = request
        .edited_content
        .clone()
        .unwrap_or_else(|| original_answer.clone());
    let note_id = id();
    let timestamp = now();
    tx.execute(
        "INSERT INTO notes(id,notebook_id,title,content,kind,created_at,updated_at)
         VALUES(?1,?2,?3,?4,'answer',?5,?5)",
        params![note_id, request.notebook_id, title, body, timestamp],
    )?;
    tx.execute(
        "INSERT INTO note_origins(note_id,origin_message_id,original_answer,original_answer_hash,snapshots,save_request_id,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            note_id,
            request.message_id,
            original_answer,
            retrieval::hash(&original_answer),
            serde_json::to_string(&citations)?,
            request.request_id,
            timestamp
        ],
    )?;
    store::touch(&tx, &request.notebook_id)?;
    // This path writes its own note row, so it records the revision too: the
    // body still is the committed answer, and the evidence that answer carried
    // belongs to that revision.
    crate::note_revisions::record(&tx, &note_id)?;
    crate::note_revisions::attach_origin(
        &tx,
        &note_id,
        crate::note_revisions::ORIGIN_ANSWER,
        &origin_snapshot(&original_answer, &citations, &request.request_id, None),
    )?;
    let detail = store::note_detail(&tx, &note_id)?;
    tx.commit()?;
    Ok(json!({"note": detail, "replayed": false}))
}

/// Drops the message link when a session is deleted. The saved note, its
/// original answer and its snapshots all survive. This app deletes chats by
/// session, which cascades to their messages.
pub(crate) fn unlink_session(db: &Connection, session_id: &str) -> Result<()> {
    db.execute(
        "UPDATE note_origins SET origin_message_id=NULL
         WHERE origin_message_id IN (SELECT id FROM messages WHERE session_id=?1)",
        [session_id],
    )?;
    Ok(())
}

/// Records provenance for an Ask note or restores it from a bundle. The
/// original answer and the initially generated note body have separate hashes.
pub(crate) fn insert(
    db: &Connection,
    note_id: &str,
    message_id: Option<&str>,
    original_answer: &str,
    snapshots: &[Value],
    request_id: &str,
    saved_body_hash: Option<&str>,
) -> Result<()> {
    if original_answer.chars().count() > MAX_ANSWER {
        return Err(ApiError::validation("原始回答过长"));
    }
    if saved_body_hash.is_some_and(|hash| {
        hash.len() != 64
            || !hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) {
        return Err(ApiError::validation("初次保存笔记的摘要无效"));
    }
    validate_snapshots(snapshots)?;
    db.query_row("SELECT id FROM notes WHERE id=?1", [note_id], |r| {
        r.get::<_, String>(0)
    })?;
    db.execute(
        "INSERT INTO note_origins(note_id,origin_message_id,original_answer,original_answer_hash,snapshots,save_request_id,created_at,saved_body_hash)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            note_id,
            message_id,
            original_answer,
            retrieval::hash(original_answer),
            serde_json::to_string(snapshots)?,
            request_id,
            now(),
            saved_body_hash
        ],
    )?;
    // The note this provenance belongs to records it on its current revision, so
    // an export of that revision can carry the evidence it was written from.
    crate::note_revisions::record(db, note_id)?;
    crate::note_revisions::attach_origin(
        db,
        note_id,
        crate::note_revisions::ORIGIN_ANSWER,
        &origin_snapshot(original_answer, snapshots, request_id, saved_body_hash),
    )?;
    Ok(())
}

/// The provenance of one revision, in the shape both a bundle and a note
/// revision keep: the original answer, its hash, the evidence snapshots that
/// answer actually carried, and the save request that produced it.
pub(crate) fn origin_snapshot(
    original_answer: &str,
    snapshots: &[Value],
    request_id: &str,
    saved_body_hash: Option<&str>,
) -> Value {
    let mut origin = json!({
        "original_answer": original_answer,
        "original_answer_hash": retrieval::hash(original_answer),
        "snapshots": snapshots,
        "save_request_id": request_id,
    });
    if let Some(saved) = saved_body_hash {
        origin["saved_body_hash"] = json!(saved);
    }
    origin
}

// ---------------------------------------------------------------------------
// Reading selections.
//
// A passage selected while reading is captured as a note whose origin is the
// selection itself: the exact quote, the source, the pinned parse version and a
// locator the server verified against the current parse before storing it. A
// selection that cannot be pinned uniquely degrades to what is really known
// (page, or whole-source char range) instead of inventing a position.
// ---------------------------------------------------------------------------

const SELECTION_KINDS: [&str; 3] = ["epub", "pdf", "text"];

pub(crate) struct SelectionSave {
    pub notebook_id: String,
    pub title: String,
    pub content: String,
    pub request_id: String,
    pub selection: Value,
}

/// A selection is stored as evidence, never as a client-supplied locator: the
/// source must be in the notebook, the parse must still be current, and the
/// quote must really stand where the selection says it does. Anything the
/// server cannot verify degrades to the page or the whole source.
fn selection_snapshot(
    db: &Connection,
    notebook_id: &str,
    selection: &Value,
    quote: &str,
) -> Result<Value> {
    let kind = selection["kind"]
        .as_str()
        .filter(|kind| SELECTION_KINDS.contains(kind))
        .ok_or_else(|| ApiError::validation("选段类型无效"))?;
    let source_id = selection["source_id"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 80)
        .ok_or_else(|| ApiError::validation("选段缺少资料 ID"))?;
    let version_id = selection["version_id"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 80)
        .ok_or_else(|| ApiError::validation("选段缺少解析版本"))?;
    let linked: Option<(String, Option<String>, String, String)> = db
        .query_row(
            "SELECT s.title,s.version_id,s.content_hash,s.content FROM sources s
             JOIN notebook_sources ns ON ns.source_id=s.id
             WHERE s.id=?1 AND ns.notebook_id=?2",
            params![source_id, notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((source_title, current_version, source_hash, _content)) = linked else {
        return Err(ApiError::validation("所选资料不在当前笔记本里，未保存选段"));
    };
    if current_version.as_deref() != Some(version_id) {
        return Err(conflict("资料已重新解析，选段没有保存"));
    }
    if quote.trim().is_empty() || quote.chars().count() > MAX_EXCERPT {
        return Err(ApiError::validation("选段文字须为 1 至 1400 个字符"));
    }
    if kind == "epub" {
        let chapter = selection
            .get("chapter")
            .filter(|value| value.is_object())
            .ok_or_else(|| ApiError::validation("章节选段缺少章节位置"))?;
        let chapter = crate::epub_chapters::decode_one(chapter)?;
        let chapters = crate::epub_chapters::list(db, version_id)?;
        if !chapters.contains(&chapter) {
            return Err(ApiError::validation("选段章节与当前解析不一致，未保存"));
        }
        let start = usize::try_from(
            selection["source_start_char"]
                .as_u64()
                .ok_or_else(|| ApiError::validation("章节选段缺少字符位置"))?,
        )
        .map_err(|_| ApiError::validation("章节选段位置超出范围"))?;
        let length = quote.chars().count();
        if start < chapter.start_char
            || start
                .checked_add(length)
                .is_none_or(|end| end > chapter.end_char)
        {
            return Err(ApiError::validation("选段位置不在所选章节内，未保存"));
        }
        let standing: String = db.query_row(
            "SELECT substr(content,?1,?2) FROM sources WHERE id=?3",
            params![start as i64 + 1, length as i64, source_id],
            |row| row.get(0),
        )?;
        if standing != quote {
            return Err(ApiError::validation("选段与当前原文不一致，未保存"));
        }
        return Ok(json!({
            "label": 1,
            "kind": "source_excerpt",
            "source_id": source_id,
            "source_title": source_title,
            "page": null,
            "content": quote,
            "content_hash": retrieval::hash(quote),
            "source_content_hash": source_hash,
            "version_id": version_id,
            "epub_chapter": chapter.json(),
            "source_start_char": start,
            "reading_selection": true,
            "selection_kind": kind,
        }));
    }
    // A PDF selection names the page the reader was on; a flat document has no
    // page at all and must not be handed one.
    let page = if kind == "pdf" {
        let page = selection["page"]
            .as_i64()
            .filter(|page| (1..=100_000).contains(page))
            .ok_or_else(|| ApiError::validation("PDF 选段缺少有效页码"))?;
        Some(page)
    } else {
        if selection["page"].as_i64().is_some() {
            return Err(ApiError::validation("这段资料没有页码，选段不能带页码"));
        }
        None
    };
    let box_value = selection_box(selection);
    // The quote must stand exactly once in one current chunk of the same page.
    // Overlapping chunks make a repeated match ambiguous, and ambiguity is
    // reported instead of guessed.
    let mut found: Option<(String, String, usize, usize)> = None;
    let mut matches = 0usize;
    let mut statement = db.prepare(
        "SELECT id,content,page FROM chunks WHERE source_id=?1 ORDER BY ordinal",
    )?;
    let rows = statement.query_map([source_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<i64>>(2)?,
        ))
    })?;
    for row in rows {
        let (chunk_id, chunk_content, chunk_page) = row?;
        if chunk_page != page {
            continue;
        }
        if let Some((start, end)) = squash_locate(&chunk_content, quote) {
            matches += 1;
            found = Some((chunk_id, chunk_content, start, end));
        }
    }
    if matches == 1 {
        let (chunk_id, chunk_content, start, end) = found.expect("one match exists");
        let raw = slice_chars(&chunk_content, start, end)
            .ok_or_else(|| ApiError::internal("选段位置无效"))?;
        if raw.chars().count() <= MAX_EXCERPT {
            let mut snapshot = json!({
                "label": 1,
                "kind": "source",
                "chunk_id": chunk_id,
                "source_id": source_id,
                "source_title": source_title,
                "page": page,
                "content": raw,
                "content_hash": retrieval::hash(raw),
                "version_id": version_id,
                "excerpt_anchor": {
                    "start_char": start,
                    "record_hash": retrieval::hash(&chunk_content),
                },
                "reading_selection": true,
                "selection_kind": kind,
            });
            if let Some(value) = box_value {
                snapshot["selection_box"] = value;
            }
            return Ok(snapshot);
        }
    }
    // No unique chunk position: keep what is actually known. A page is real
    // for a PDF; a verified char range is real for a flat document; nothing
    // else is invented, and no timecode is ever made up.
    let mut snapshot = json!({
        "label": 1,
        "kind": "reading_selection",
        "source_id": source_id,
        "source_title": source_title,
        "page": if kind == "pdf" { json!(page) } else { Value::Null },
        "content": quote,
        "content_hash": retrieval::hash(quote),
        "version_id": version_id,
        "reading_selection": true,
        "selection_kind": kind,
    });
    if let Some(value) = box_value {
        snapshot["selection_box"] = value;
    }
    if kind == "pdf" {
        snapshot["selection_degraded"] = json!("page_only");
    } else if let Some(start) = selection["source_start_char"].as_u64().and_then(|start| usize::try_from(start).ok()) {
        let length = quote.chars().count();
        let standing: Option<String> = db
            .query_row(
                "SELECT substr(content,?1,?2) FROM sources WHERE id=?3",
                params![start as i64 + 1, length as i64, source_id],
                |row| row.get(0),
            )
            .optional()?;
        if standing.as_deref() == Some(quote) {
            snapshot["source_start_char"] = json!(start);
            snapshot["selection_degraded"] = json!("char_only");
        } else {
            snapshot["selection_degraded"] = json!("whole_source");
        }
    } else {
        snapshot["selection_degraded"] = json!("whole_source");
    }
    Ok(snapshot)
}

/// A selected box is a client measurement. It is kept only when it is a real
/// fraction of a page; an unreadable one is dropped rather than stored.
fn selection_box(selection: &Value) -> Option<Value> {
    let raw = selection.get("box")?.as_object()?;
    let number = |key: &str| raw.get(key)?.as_f64().filter(|value| value.is_finite());
    let (x, y) = (number("x")?, number("y")?);
    let (width, height) = (number("width")?, number("height")?);
    if !(0.0..=1.0).contains(&x)
        || !(0.0..=1.0).contains(&y)
        || width <= 0.0
        || height <= 0.0
        || x + width > 1.001
        || y + height > 1.001
    {
        return None;
    }
    Some(json!({"x": x, "y": y, "width": width, "height": height}))
}

fn slice_chars(text: &str, start: usize, end: usize) -> Option<&str> {
    if end < start {
        return None;
    }
    let start_byte = text.char_indices().nth(start)?.0;
    let end_byte = text.char_indices().nth(end).map_or(text.len(), |(at, _)| at);
    text.get(start_byte..end_byte)
}

/// The `occurrence`-th consecutive run of `quote`'s non-whitespace characters
/// in `record`, as a raw char range. Whitespace is not trustworthy across the
/// extracted text and the selected text, so the comparison ignores it; two
/// possible ranges make the answer ambiguous and return `None`.
pub(crate) fn squash_locate(record: &str, quote: &str) -> Option<(usize, usize)> {
    let needle = quote
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect::<Vec<_>>();
    if needle.is_empty() {
        return None;
    }
    let mut squashed = Vec::new();
    let mut positions = Vec::new();
    for (index, character) in record.chars().enumerate() {
        if !character.is_whitespace() {
            squashed.push(character);
            positions.push(index);
        }
    }
    if needle.len() > squashed.len() {
        return None;
    }
    let mut found = None;
    for start in 0..=squashed.len() - needle.len() {
        if squashed[start..start + needle.len()] == needle[..] {
            if found.is_some() {
                return None;
            }
            found = Some(start);
        }
    }
    let start = found?;
    Some((positions[start], positions[start + needle.len() - 1] + 1))
}

/// Saves one reading selection as its own note. The note body is the user's to
/// edit; the excerpt, the parse and the locator are stored once and never
/// rebuilt from the body. A retried request ID replays its saved note.
pub(crate) fn save_selection(db: &Connection, request: SelectionSave) -> Result<Value> {
    valid_request_id(&request.request_id)?;
    let title = request.title.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE {
        return Err(ApiError::validation("笔记标题须为 1 至 500 个字符"));
    }
    if request.content.trim().is_empty() || request.content.chars().count() > MAX_ANSWER {
        return Err(ApiError::validation("笔记正文须为 1 至 1000000 个字符"));
    }
    let quote = request.selection["quote"]
        .as_str()
        .ok_or_else(|| ApiError::validation("选段缺少引文"))?;
    if let Some((note_id, stored_title, stored_body, original_answer, stored_notebook)) = db
        .query_row(
            "SELECT o.note_id,n.title,n.content,o.original_answer,n.notebook_id
             FROM note_origins o JOIN notes n ON n.id=o.note_id WHERE o.save_request_id=?1",
            [&request.request_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?
    {
        let same = stored_notebook == request.notebook_id
            && stored_title == title
            && stored_body == request.content
            && original_answer == quote;
        if !same {
            return Err(conflict("该保存请求已用于不同的内容；请重新保存并使用新的 request_id"));
        }
        return store::note_detail(db, &note_id);
    }
    let snapshot = selection_snapshot(db, &request.notebook_id, &request.selection, quote)?;
    validate_snapshots(std::slice::from_ref(&snapshot))?;
    let note_id = id();
    let timestamp = now();
    db.execute(
        "INSERT INTO notes(id,notebook_id,title,content,kind,created_at,updated_at)
         VALUES(?1,?2,?3,?4,'manual',?5,?5)",
        params![note_id, request.notebook_id, title, request.content, timestamp],
    )?;
    db.execute(
        "INSERT INTO note_origins(note_id,origin_message_id,original_answer,original_answer_hash,snapshots,save_request_id,created_at,saved_body_hash)
         VALUES(?1,NULL,?2,?3,?4,?5,?6,NULL)",
        params![
            note_id,
            quote,
            retrieval::hash(quote),
            serde_json::to_string(&vec![snapshot.clone()])?,
            request.request_id,
            timestamp
        ],
    )?;
    // The note's first revision records the selection as its provenance, so an
    // edit inherits the excerpt instead of losing it.
    crate::note_revisions::record(db, &note_id)?;
    crate::note_revisions::attach_origin(
        db,
        &note_id,
        crate::note_revisions::ORIGIN_USER,
        &origin_snapshot(quote, std::slice::from_ref(&snapshot), &request.request_id, None),
    )?;
    store::touch(db, &request.notebook_id)?;
    store::note_detail(db, &note_id)
}

pub(crate) fn validate_snapshots(citations: &[Value]) -> Result<()> {
    if citations.len() > MAX_SNAPSHOTS {
        return Err(ApiError::validation("导入的引用快照数量超出本版上限"));
    }
    let source_excerpts = citations.iter().filter(|item| item["kind"] == "source_excerpt").count();
    if source_excerpts > 1 || (source_excerpts == 1
        && citations.iter().filter_map(|item| item["content"].as_str())
            .map(str::len).sum::<usize>() > crate::source_chat::INPUT_CEILING)
    {
        return Err(ApiError::validation("资料对话的引用快照超过原问答的证据范围"));
    }
    let mut seen = std::collections::HashSet::new();
    for citation in citations {
        validate_snapshot(citation, &mut seen)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(kind: &str, text: &str) -> Value {
        json!({"kind":kind,"label":1,"page":null,"content":text,"content_hash":retrieval::hash(text)})
    }

    #[test]
    fn a_quote_is_located_by_its_non_whitespace_characters_but_only_uniquely() {
        assert_eq!(squash_locate("甲 乙\n丙", "乙丙"), Some((2, 5)));
        // Two possible spans mean no span: ambiguity is reported, not guessed.
        assert_eq!(squash_locate("同一句。中间。同一句。", "同一句。"), None);
        assert_eq!(squash_locate("🧪 测量", "测量"), Some((2, 4)));
        assert_eq!(squash_locate("text", "   "), None);
        assert_eq!(squash_locate("短", "更长的引文"), None);
    }

    #[test]
    fn a_source_chat_excerpt_obeys_the_original_utf8_bound() {
        let limit = crate::source_chat::INPUT_CEILING;
        let mut text = "潮".repeat(limit / 3);
        text.push_str(&"x".repeat(limit % 3));
        assert_eq!(text.len(), limit);
        validate_snapshots(&[snapshot("source_excerpt", &text)]).unwrap();
        text.push('x');
        assert!(validate_snapshots(&[snapshot("source_excerpt", &text)]).is_err());
        assert!(validate_snapshots(&[snapshot("source", &"x".repeat(MAX_EXCERPT + 1))]).is_err());
    }
}
