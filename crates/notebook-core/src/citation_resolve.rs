//! Resolving one citation from a saved answer against the workspace as it is now.
//!
//! The snapshot is always readable. Opening the *current* material is a separate,
//! replayable server-side check: the note, the notebook, the label and the
//! original answer must belong together, and the cited material must still be
//! visible and byte-for-byte the text the answer cited. Nothing here upgrades a
//! citation on the strength of a matching ID, title, text prefix or page number.
//!
//! The locator is a claim about the current page only. When that page's own glyph
//! boxes carry the cited words, the answer names the phrase and which occurrence
//! of it and where that lands (`exact`); otherwise it says it is inexact and why.
//! An exact box never upgrades the citation itself: whether the original bytes
//! are the ones the answer was written against stays a separate question.
use crate::{
    ApiError, Result, anchors, epub_chapters, evidence, retrieval, store,
    source_imports::raw_digest,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// The three honest outcomes, plus "not visible any more".
/// The largest a managed original can legitimately be, in bytes.
const ORIGINAL_CEILING: u64 = 50 * 1024 * 1024;
/// The longest phrase `anchors::PageGeometry::locate` accepts.
const MAX_PHRASE_CHARS: usize = 200;
/// Below this a phrase pins too little to be worth calling a location.
const MIN_PHRASE_CHARS: usize = 4;
/// A page geometry whose runs cannot carry the cited words is a different answer
/// from a page that has no geometry at all, so the reasons are distinct.
const NO_PAGE: &str = "引用没有页码，无法给出页内位置";
const NO_GEOMETRY: &str = "该页没有可用的页内定位信息";
const NO_MATCH: &str = "该页的字形无法唯一定位引用片段";

pub(crate) const SNAPSHOT_ONLY: &str = "snapshot_only";
pub(crate) const CURRENT_TEXT_MATCH: &str = "current_text_match";
pub(crate) const VERIFIED_ORIGINAL: &str = "verified_original";
pub(crate) const UNAVAILABLE: &str = "unavailable";

/// An honest locator that names no position, and says why.
fn inexact(page: Option<i64>, reason: &str) -> Value {
    json!({
        "page": page,
        "exact": false,
        "phrase": null,
        "occurrence": null,
        "box": null,
        "reason": reason,
    })
}

/// The page's glyph text, joined in the order the extractor stored the runs —
/// the same text `anchors::PageGeometry` reads, so a phrase found here is a
/// phrase that geometry can locate. Runs without coordinates are dropped,
/// because the geometry cannot place them either.
fn glyph_text(geometry: &Value) -> String {
    geometry["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item["x"].as_f64().is_some()
                        && item["y"].as_f64().is_some()
                        && item["width"].as_f64().is_some()
                        && item["height"].as_f64().is_some()
                })
                .filter_map(|item| item["text"].as_str())
                .collect()
        })
        .unwrap_or_default()
}

/// The non-whitespace characters of `text`, in order. A citation and a
/// slide-plan quote are both compared on this form, because extractors place
/// line breaks and run separators differently on the two sides.
pub(crate) fn squash(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

/// How many times `phrase` occurs in the glyph text before `before`. Matches are
/// counted the way `locate` searches them, one character at a time, so the two
/// agree even when a phrase overlaps itself.
fn occurrences_before(glyph: &str, phrase: &str, before: usize) -> usize {
    let step = phrase.chars().next().map_or(1, char::len_utf8);
    let mut count = 0;
    let mut from = 0;
    while from <= glyph.len() {
        let Some(found) = glyph[from..].find(phrase) else {
            break;
        };
        let at = from + found;
        if at >= before {
            break;
        }
        count += 1;
        from = at + step;
    }
    count
}

/// The start of the cited passage inside the page's glyph text, as a phrase and
/// which occurrence of it that is.
///
/// The cited chunk carries the page text, whose separators sit between and inside
/// the glyph runs, so the two sides are compared on their non-whitespace
/// characters. What comes back is a phrase the page really writes — the first
/// line of the citation, whitespace as the glyphs have it — and the occurrence it
/// was found at, so a page holding the same words twice can still be pinned to
/// one of them. If the matching passage itself occurs twice, neither occurrence
/// can be attributed to this citation from the geometry alone.
fn pin_citation(
    geometry: &Value,
    content: &str,
    position_for_repeat: impl Fn(&str) -> Option<usize>,
) -> Option<(String, usize)> {
    let glyph = glyph_text(geometry);
    let content = content.trim();
    if glyph.is_empty() || content.is_empty() {
        return None;
    }
    // Every glyph character that is not whitespace, with the byte offset it came
    // from, so a match can be mapped back onto the page's own text.
    let placed = glyph
        .char_indices()
        .filter(|(_, c)| !c.is_whitespace())
        .collect::<Vec<_>>();
    if placed.is_empty() {
        return None;
    }
    let squashed = squash(&glyph);
    let cited = content
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<Vec<_>>();
    let total = cited.len();
    let floor = total.min(MIN_PHRASE_CHARS);
    let mut width = total;
    // The whole cited passage first, then progressively less of it: a page whose
    // text layer carries OCR text the chunk was merged with can still be pinned
    // by the part of it the glyphs really contain.
    let start = loop {
        let needle = cited[..width].iter().collect::<String>();
        if let Some(at) = squashed.find(&needle) {
            // Include overlapping occurrences when checking for ambiguity.
            let at = if squashed[at + cited[0].len_utf8()..].contains(&needle) {
                let position = position_for_repeat(&squashed)?;
                if !squashed.get(position..)?.starts_with(&needle) {
                    return None;
                }
                position
            } else {
                at
            };
            break placed[squashed[..at].chars().count()].0;
        }
        if width <= floor {
            return None;
        }
        width = (width / 2).max(floor);
    };
    // Read the phrase off the glyph text from that offset: as many non-whitespace
    // characters as the citation's first line has, but never more than the anchor
    // locator accepts.
    let wanted = content
        .split('\n')
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_whitespace())
        .count()
        .clamp(1, MAX_PHRASE_CHARS)
        .min(width);
    let mut non_whitespace = 0usize;
    let mut end = start;
    for c in glyph[start..].chars().take(MAX_PHRASE_CHARS) {
        end += c.len_utf8();
        if !c.is_whitespace() {
            non_whitespace += 1;
        }
        if non_whitespace == wanted {
            break;
        }
    }
    let phrase = glyph[start..end].to_string();
    let occurrence = occurrences_before(&glyph, &phrase, start);
    Some((phrase, occurrence))
}

/// Where the cited text sits on its page, normalized to the page as it is shown.
///
/// The page's own glyph boxes are the authority: `anchors` is asked to locate
/// the phrase, and it does the `/Rotate` normalization and the box arithmetic.
/// This function only decides which phrase and which occurrence to ask about, so
/// a page whose boxes cannot carry the cited words stays inexact with a reason
/// instead of being guessed at from the page number.
fn page_locator(
    db: &Connection,
    source_id: &str,
    page: Option<i64>,
    content: &str,
    absolute_start: Option<usize>,
) -> Value {
    let Some(page) = page else {
        return inexact(None, NO_PAGE);
    };
    let Some(geometry) = store::page_geometry(db, source_id, page).ok().flatten() else {
        return inexact(Some(page), NO_GEOMETRY);
    };
    let position_for_repeat = |glyph: &str| {
        let start = absolute_start?;
        // chunk_pages measures Unicode characters and leaves two characters
        // between pages. The importer rejects NUL, so SQLite length uses the
        // same units. Only a repeated match needs the stored page text.
        let (text, base): (String, i64) = db.query_row(
            "WITH pages AS (
                SELECT p.key AS pos, json_extract(p.value,'$.page') AS num,
                       json_extract(p.value,'$.text') AS body
                FROM sources s, json_each(s.pages) p WHERE s.id=?1
             ) SELECT body, (SELECT COALESCE(SUM(length(prev.body)+2),0) FROM pages prev WHERE prev.pos<pages.pos)
               FROM pages WHERE num=?2",
            rusqlite::params![source_id, page],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).ok()?;
        let local = start.checked_sub(usize::try_from(base).ok()?)?;
        let (byte, _) = text.char_indices().nth(local)?;
        if !text[byte..].starts_with(content)
            || !text.chars().filter(|c| !c.is_whitespace()).eq(glyph.chars())
        {
            return None;
        }
        Some(text[..byte].chars().filter(|c| !c.is_whitespace()).map(char::len_utf8).sum())
    };
    let Some((phrase, occurrence)) = pin_citation(&geometry, content, position_for_repeat) else {
        return inexact(Some(page), NO_MATCH);
    };
    match anchors::PageGeometry::from_json(page, &geometry)
        .and_then(|geometry| geometry.locate(&phrase, occurrence))
    {
        Ok(found) => json!({
            "page": page,
            "exact": true,
            "phrase": phrase,
            "occurrence": occurrence,
            "box": {"x": found.x, "y": found.y, "width": found.width, "height": found.height},
        }),
        // The geometry refused to place the phrase: report that, do not fall back
        // to a page-level claim.
        Err(_) => inexact(Some(page), NO_MATCH),
    }
}

/// The figure or table reference inside the cited excerpt, resolved against the
/// same current parse the locator reads. Two files can both say "图 2", so only
/// the cited source's own blocks may place the number; a page without a text
/// layer, or a number the parse does not carry, is stated as not found instead
/// of borrowing another file's caption.
fn figure_resolution(db: &Connection, source_id: &str, page: Option<i64>, content: &str) -> Option<Value> {
    let reference = anchors::figures::parse_reference(content)?;
    let found = page.and_then(|page| {
        let geometry = store::page_geometry(db, source_id, page).ok().flatten()?;
        let blocks = anchors::page_blocks(page, &geometry, None).ok()?;
        Some(anchors::figures::resolve(&blocks, &reference))
    });
    Some(match found {
        Some(resolution) => anchors::figures::json(&resolution),
        None => json!({
            "kind": reference.kind.as_str(),
            "number": reference.number,
            "panel": reference.panel,
            "status": "not_found",
            "scope": null,
            "page": page,
            "box": null,
            "label": reference.label(),
            "unit": null,
            "footnotes": [],
            "reason": "当前解析版本没有可核对该编号的页内结构",
        }),
    })
}

/// The cue window of a caption source that covers the cited excerpt. Consecutive
/// matched cues collapse to their union; a citation that matches no cue, or
/// only non-consecutive cues, says so and carries no millisecond value.
fn media_timecode(db: &Connection, source_id: &str, content: &str) -> Option<Value> {
    let (kind, raw): (Option<String>, Option<String>) = db
        .query_row(
            "SELECT media_kind, media_cues FROM sources WHERE id=?1",
            [source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .ok()??;
    let kind = kind?;
    let cues: Vec<(i64, i64, String)> = raw
        .and_then(|encoded| serde_json::from_str::<Vec<Value>>(&encoded).ok())
        .map(|items| {
            items
                .iter()
                .filter_map(|cue| {
                    Some((
                        cue["start_ms"].as_i64()?,
                        cue["end_ms"].as_i64()?,
                        cue["text"].as_str()?.to_owned(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    if cues.is_empty() {
        return Some(json!({
            "status": "no_timing", "kind": kind, "start_ms": null, "end_ms": null,
            "cue_count": 0, "reason": "该版本的转写没有可核对的时间码",
        }));
    }
    let cited = squash(content);
    let matched: Vec<usize> = cues
        .iter()
        .enumerate()
        .filter(|(_, (_, _, text))| {
            let cue = squash(text);
            !cue.is_empty() && (cited.contains(&cue) || cue.contains(&cited))
        })
        .map(|(index, _)| index)
        .collect();
    if matched.is_empty() {
        return Some(json!({
            "status": "unmatched", "kind": kind, "start_ms": null, "end_ms": null,
            "cue_count": 0, "reason": "该版本的转写里没有可核对的时间码",
        }));
    }
    if matched.windows(2).any(|pair| pair[1] != pair[0] + 1) {
        return Some(json!({
            "status": "ambiguous", "kind": kind, "start_ms": null, "end_ms": null,
            "cue_count": matched.len(), "reason": "正文对应多条不相邻的字幕，无法确定一条时间码",
        }));
    }
    let first = cues[*matched.first().expect("checked above")].clone();
    let last = cues[*matched.last().expect("checked above")].1;
    Some(json!({
        "status": "matched", "kind": kind, "start_ms": first.0, "end_ms": last,
        "cue_count": matched.len(), "reason": null,
    }))
}

fn unavailable(reason: &str, citation: &Value) -> Result<Value> {
    Ok(json!({
        "status": UNAVAILABLE,
        "open_current": false,
        "reason": reason,
        "citation": citation,
    }))
}

fn snapshot_only(reason: &str, citation: &Value, generation_proven: bool) -> Result<Value> {
    Ok(json!({
        "status": SNAPSHOT_ONLY,
        "open_current": false,
        "generation_proven": generation_proven,
        "reason": reason,
        "citation": citation,
    }))
}

/// Whether the answer's recorded scope still covers this material with the same
/// revision. Without a live origin message there is no stamp, so the membership
/// generation the answer was written against cannot be proven.
/// Whether the membership and version the answer was written against still
/// match the live workspace. Merely appearing in the recorded scope is not
/// enough: a source that was edited afterwards is still named there, but its
/// revision has moved, so the generation can no longer be proven.
fn generation_proven(
    db: &Connection,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    cited_id: &str,
    is_note: bool,
) -> bool {
    let Some(message_id) = origin_message_id else {
        return false;
    };
    let Ok(Some(scope)) = evidence::message_scope(db, message_id) else {
        return false;
    };
    if scope.notebook_id() != notebook_id {
        return false;
    }
    if is_note {
        let Some(recorded) = scope.note_revision(cited_id) else {
            return false;
        };
        matches!(evidence::live_note_revision(db, cited_id), Ok(Some(live)) if live == recorded)
    } else {
        let Some(recorded) = scope.source_revision(cited_id) else {
            return false;
        };
        matches!(
            evidence::live_source_revision(db, notebook_id, cited_id),
            Ok(Some(live)) if live == recorded
        )
    }
}

/// Proves the physical original: the source must carry a verified byte identity
/// and the managed file must still hash to it. A legacy row whose identity was
/// never verified stays unproven, however well its text matches.
fn verified_original(db: &Connection, assets: &std::path::Path, source_id: &str) -> bool {
    let Ok(identity) = db.query_row(
        "SELECT identity_key FROM sources WHERE id=?1",
        [source_id],
        |r| r.get::<_, String>(0),
    ) else {
        return false;
    };
    let Some((digest, extension)) = identity
        .strip_prefix(store::PDF_BYTES_PREFIX)
        .map(|digest| (digest, "pdf"))
        .or_else(|| identity.strip_prefix(store::EPUB_BYTES_PREFIX).map(|digest| (digest, "epub")))
    else {
        return false;
    };
    let file = assets.join(format!("{source_id}.{extension}"));
    match std::fs::symlink_metadata(&file) {
        // A managed original can never exceed the import ceiling, so anything
        // larger is not the file this source published and must not be hashed.
        Ok(meta) if meta.file_type().is_file() && meta.len() <= ORIGINAL_CEILING => {
            raw_digest(&file).is_ok_and(|actual| actual == digest)
        }
        _ => false,
    }
}

/// Chat source and insight citations cover the full record. An Ask citation can
/// cover a window inside it, and pins both the record and that window.
pub(crate) fn excerpt_matches(citation: &Value, record: &str) -> bool {
    let Some(excerpt) = citation["content"].as_str() else {
        return false;
    };
    if citation["content_hash"].as_str() != Some(retrieval::hash(excerpt).as_str()) {
        return false;
    }
    let Some(anchor) = citation.get("excerpt_anchor") else {
        return excerpt == record;
    };
    let Some(start) = anchor["start_char"].as_u64().and_then(|n| usize::try_from(n).ok()) else {
        return false;
    };
    !excerpt.is_empty()
        && anchor["record_hash"].as_str() == Some(retrieval::hash(record).as_str())
        && record.char_indices().nth(start).is_some_and(|(offset, _)| {
            record[offset..].starts_with(excerpt)
        })
}

fn record_text<'a>(title: &'a str, body: &'a str) -> &'a str {
    if body.trim().is_empty() { title } else { body }
}

fn resolve_source(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    citation: &Value,
) -> Result<Value> {
    let Some(source_id) = citation["source_id"].as_str() else {
        return snapshot_only("引用没有可核对的资料 ID", citation, false);
    };
    let Some(chunk_id) = citation["chunk_id"].as_str() else {
        return snapshot_only("引用没有可核对的片段 ID", citation, false);
    };
    // The source must still be a member of this notebook.
    let version: Option<Option<String>> = db
        .query_row(
            "SELECT s.version_id FROM notebook_sources ns JOIN sources s ON s.id=ns.source_id
             WHERE ns.notebook_id=?1 AND ns.source_id=?2",
            [notebook_id, source_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(current_version) = version else {
        return unavailable("资料已不在当前笔记本中", citation);
    };
    let proven = generation_proven(db, notebook_id, origin_message_id, source_id, false);
    if !citation["version_id"].is_null()
        && citation["version_id"].as_str().is_none_or(|id| current_version.as_deref() != Some(id))
    {
        let mut result = snapshot_only("资料当前的解析版本与回答时不同", citation, proven)?;
        result["source_id"] = json!(source_id);
        return Ok(result);
    }
    // The chunk must still exist, still belong to that source, and still be the
    // exact text the answer cited.
    let current: Option<(String, String, Option<i64>, i64)> = db
        .query_row(
            "SELECT content,content_hash,page,start_char FROM chunks WHERE id=?1 AND source_id=?2",
            [chunk_id, source_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((content, content_hash, page, chunk_start)) = current else {
        return snapshot_only("原片段已不存在", citation, proven);
    };
    if content_hash != retrieval::hash(&content) || !excerpt_matches(citation, &content) {
        return snapshot_only("当前原文与回答时的引用不同", citation, proven);
    }
    if json!(page) != citation["page"] {
        return snapshot_only("当前页码与回答时的引用不同", citation, proven);
    }
    let original = verified_original(db, assets, source_id);
    let status = if original {
        VERIFIED_ORIGINAL
    } else {
        CURRENT_TEXT_MATCH
    };
    // A page number is a real locator on its own. When the page's glyph boxes
    // really carry the cited words, the locator names the phrase and which
    // occurrence of it, and the box says where: normalized to the page as shown,
    // so a renderer can hit it at any zoom.
    let relative = citation["excerpt_anchor"]["start_char"].as_u64().unwrap_or(0);
    let start = usize::try_from(chunk_start).ok().and_then(|offset| {
        offset.checked_add(usize::try_from(relative).ok()?)
    });
    let excerpt = citation["content"].as_str().unwrap_or_default();
    let mut locator = page_locator(db, source_id, page, excerpt, start);
    let figure = figure_resolution(db, source_id, page, excerpt);
    if let Some(figure) = &figure {
        match figure["status"].as_str() {
            // A caption or a real panel is a proven region: the locator adopts
            // its box. A group union or a whole page is not one phrase, so the
            // locator says it is inexact and the figure object carries the box.
            Some("caption" | "panel") => {
                locator["exact"] = json!(true);
                locator["box"] = figure["box"].clone();
                locator["scope"] = figure["scope"].clone();
                locator["kind"] = figure["kind"].clone();
                locator["number"] = figure["number"].clone();
                locator["label"] = figure["label"].clone();
                locator["reason"] = Value::Null;
            }
            Some("group" | "whole_page") => {
                locator = inexact(page, figure["reason"].as_str().unwrap_or("该图组无法逐字定位"));
            }
            _ => {}
        }
    }
    let media = media_timecode(db, source_id, excerpt);
    let mut result = json!({
        "status": status,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": original,
        "source_id": source_id,
        "chunk_id": chunk_id,
        "locator": locator,
        "citation": citation,
    });
    if let Some(figure) = figure {
        result["figure"] = figure;
    }
    if let Some(media) = media {
        result["media_timecode"] = media;
    }
    // For a book, the place to open is a chapter. The chapter is read from the
    // same current parse the excerpt was matched against.
    if let (Some(version_id), Some(start)) = (&current_version, start) {
        if let Some(chapter) = epub_chapters::at(&epub_chapters::list(db, version_id)?, start) {
            result["epub_chapter"] = chapter.json();
            result["source_start_char"] = json!(start);
            result["current_version_id"] = json!(version_id);
        }
    }
    Ok(result)
}

/// A chapter citation from a source conversation names the chapter and the
/// position of its excerpt in the source. It can be opened while the source
/// is still in this notebook, its current parse is the one the citation was
/// written for, and the excerpt really stands at that position of that chapter.
fn resolve_chapter_excerpt(
    db: &Connection,
    notebook_id: &str,
    citation: &Value,
) -> Result<Value> {
    let unreadable = |reason: &str| snapshot_only(reason, citation, false);
    let version_id = match citation["version_id"].as_str() {
        Some(version) => version.to_owned(),
        None => return unreadable("资料对话保存了原文摘录，没有可核对的独立片段"),
    };
    let Some(source_id) = citation["source_id"].as_str() else {
        return unreadable("引用没有可核对的资料 ID");
    };
    let Some(chapter) = citation.get("epub_chapter").filter(|value| value.is_object()) else {
        return unreadable("资料对话保存了原文摘录，没有可核对的章节");
    };
    let Some(start) = citation["source_start_char"].as_u64() else {
        return unreadable("引用没有可核对的章节位置");
    };
    let member_version: Option<Option<String>> = db
        .query_row(
            "SELECT s.version_id FROM notebook_sources ns JOIN sources s ON s.id=ns.source_id
             WHERE ns.notebook_id=?1 AND ns.source_id=?2",
            [notebook_id, source_id],
            |r| r.get(0),
        )
        .optional()?;
    match member_version {
        None => unavailable("资料已不在当前笔记本中", citation),
        Some(current) if current.as_deref() != Some(version_id.as_str()) => {
            unreadable("资料当前的解析版本与回答时不同")
        }
        Some(Some(current)) => {
            let Ok(chapter) = epub_chapters::decode_one(chapter) else {
                return unreadable("引用中的章节无效");
            };
            if !epub_chapters::list(db, &current)?.contains(&chapter) {
                return unreadable("资料当前的章节与回答时不同");
            }
            let excerpt = citation["content"].as_str().unwrap_or_default();
            let standing: String = db.query_row(
                "SELECT substr(content,?1,?2) FROM sources WHERE id=?3",
                params![i64::try_from(start).map_err(|_| ApiError::validation("引用没有可核对的章节位置"))? + 1,
                    excerpt.chars().count() as i64, source_id],
                |r| r.get(0),
            )?;
            if excerpt.is_empty() || standing != excerpt || citation["content_hash"] != json!(retrieval::hash(excerpt)) {
                return unreadable("当前原文与回答时的引用不同");
            }
            Ok(json!({
                "status": CURRENT_TEXT_MATCH,
                "open_current": true,
                "generation_proven": false,
                "verified_original": false,
                "source_id": source_id,
                "epub_chapter": chapter.json(),
                "source_start_char": start,
                "current_version_id": current,
                "locator": inexact(None, "章节没有页内位置"),
                "citation": citation,
            }))
        }
        Some(None) => unreadable("资料当前的解析版本与回答时不同"),
    }
}

fn resolve_note(
    db: &Connection,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    citation: &Value,
) -> Result<Value> {
    let Some(note_id) = citation["note_id"].as_str() else {
        return snapshot_only("引用没有可核对的笔记 ID", citation, false);
    };
    let note: Option<(String, String)> = db
        .query_row(
            "SELECT title,content FROM notes WHERE id=?1 AND notebook_id=?2",
            [note_id, notebook_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((title, content)) = note else {
        return unavailable("笔记已删除或不在当前笔记本中", citation);
    };
    let proven = generation_proven(db, notebook_id, origin_message_id, note_id, true);
    let anchored = citation.get("excerpt_anchor").is_some();
    let revision_matches = match citation["note_revision"].as_str() {
        Some(recorded) => evidence::live_note_revision(db, note_id)?.as_deref() == Some(recorded),
        None => anchored && citation["note_revision"].is_null(),
    };
    if !revision_matches || (anchored && !excerpt_matches(citation, record_text(&title, &content))) {
        return snapshot_only("笔记内容已与回答时不同", citation, proven);
    }
    Ok(json!({
        "status": CURRENT_TEXT_MATCH,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": false,
        "locator": inexact(None, "笔记没有页内位置"),
        "citation": citation,
    }))
}

fn resolve_insight(
    db: &Connection,
    notebook_id: &str,
    origin_message_id: Option<&str>,
    citation: &Value,
) -> Result<Value> {
    let Some(source_id) = citation["source_id"].as_str() else {
        return snapshot_only("引用没有可核对的资料 ID", citation, false);
    };
    let Some(insight_id) = citation["insight_id"].as_str() else {
        return snapshot_only("引用没有可核对的洞见 ID", citation, false);
    };
    let member: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
        [notebook_id, source_id],
        |r| r.get(0),
    )?;
    if !member {
        return unavailable("资料已不在当前笔记本中", citation);
    }
    let proven = generation_proven(db, notebook_id, origin_message_id, source_id, false);
    let current: Option<(String, String)> = db
        .query_row(
            "SELECT title,content FROM source_insights WHERE id=?1 AND source_id=?2",
            [insight_id, source_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((title, content)) = current else {
        return snapshot_only("洞见已不存在", citation, proven);
    };
    let record = if citation.get("excerpt_anchor").is_some() {
        record_text(&title, &content)
    } else {
        &content
    };
    if !excerpt_matches(citation, record) {
        return snapshot_only("洞见内容已与回答时不同", citation, proven);
    }
    Ok(json!({
        "status": CURRENT_TEXT_MATCH,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": false,
        "source_id": source_id,
        "insight_id": insight_id,
        "locator": inexact(None, "洞见没有页内位置"),
        "citation": citation,
    }))
}

/// Only a linked source can supply more text than the note's saved excerpt.
fn historical_chunk(db: &Connection, notebook_id: &str, citation: &Value) -> Result<Option<Value>> {
    let (Some(source_id), Some(version_id), Some(chunk_id)) = (
        citation["source_id"].as_str(),
        citation["version_id"].as_str(),
        citation["chunk_id"].as_str(),
    ) else {
        return Ok(None);
    };
    let version: Option<(String, String)> = db.query_row(
        "SELECT v.kind,v.chunks FROM source_versions v
         JOIN notebook_sources ns ON ns.source_id=v.source_id
         WHERE ns.notebook_id=?1 AND v.source_id=?2 AND v.id=?3",
        [notebook_id, source_id, version_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    let Some((kind, raw)) = version else {
        return Ok(None);
    };
    let Ok(chunks) = serde_json::from_str::<Vec<Value>>(&raw) else {
        return Ok(None);
    };
    Ok(matching_archived_chunk(&chunks, &kind, source_id, chunk_id, citation).cloned())
}

fn matching_archived_chunk<'a>(
    chunks: &'a [Value],
    kind: &str,
    source_id: &str,
    chunk_id: &str,
    citation: &Value,
) -> Option<&'a Value> {
    let matches = |chunk: &Value| {
        chunk["source_id"].as_str() == Some(source_id)
            && chunk["page"] == citation["page"]
            && chunk["content"].as_str().is_some_and(|record| {
                chunk["content_hash"].as_str() == Some(retrieval::hash(record).as_str())
                    && excerpt_matches(citation, record)
            })
    };
    if let Some(chunk) = chunks.iter().find(|chunk| chunk["id"].as_str() == Some(chunk_id)) {
        return matches(chunk).then_some(chunk);
    }
    // Older web refreshes could reuse this exact parse while publishing fresh
    // live chunk IDs. A unique, fully verified chunk in the named parse is the
    // only safe recovery for an orphaned ID.
    if kind != "web" {
        return None;
    }
    let mut candidates = chunks.iter().filter(|chunk| matches(chunk));
    let only = candidates.next()?;
    candidates.next().is_none().then_some(only)
}

pub(crate) enum Owner {
    Note(String),
    Message(String),
}

fn saved_note_origin(db: &Connection, notebook_id: &str, note_id: &str) -> Result<Value> {
    let owner: Option<String> = db
        .query_row("SELECT notebook_id FROM notes WHERE id=?1", [note_id], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(owner) = owner else {
        return Err(ApiError::missing("笔记"));
    };
    if owner != notebook_id {
        return Err(ApiError::validation("该笔记不属于当前笔记本"));
    }
    store::note_origin(db, note_id)?
        .ok_or_else(|| ApiError::validation("该笔记不是从回答保存的，没有可核对的引用"))
}

/// Resolves one citation of a committed Ask result. Ask can span several
/// notebooks (or the whole library), so every citation is checked against the
/// notebook that actually holds its record; a record that is no longer linked
/// anywhere in the scope resolves as unavailable rather than being replaced by
/// a lookalike from the current view.
pub(crate) fn resolve_ask(
    db: &Connection,
    assets: &std::path::Path,
    scope: &[String],
    citation: &Value,
) -> Result<Value> {
    let mut citation = citation.clone();
    // The committed citation names its record through `id`; the shared
    // resolver spells the same fact note_id/insight_id.
    match citation["kind"].as_str() {
        Some("note") if citation.get("note_id").is_none() => {
            citation["note_id"] = citation["id"].clone();
        }
        Some("insight") if citation.get("insight_id").is_none() => {
            citation["insight_id"] = citation["id"].clone();
        }
        _ if citation.get("source_id").is_none() => {
            citation["source_id"] = citation["id"].clone();
        }
        _ => {}
    }
    // The excerpt is the snapshot, so its hash is the hash the lookup compares
    // against; the pre-excerpt passage's hash would fail every unchanged record.
    if let Some(content) = citation["content"].as_str() {
        citation["content_hash"] = json!(retrieval::hash(content));
    }
    let owner = ask_owner(db, scope, &citation)?;
    resolve_snapshot(db, assets, &owner, &citation)
}

fn ask_owner(db: &Connection, scope: &[String], citation: &Value) -> Result<String> {
    let fallback = scope.first().cloned().unwrap_or_default();
    let owner: Option<String> = match citation["kind"].as_str() {
        Some("note") => match citation["note_id"].as_str() {
            None => None,
            Some(note_id) => db
                .query_row("SELECT notebook_id FROM notes WHERE id=?1", [note_id], |row| {
                    row.get(0)
                })
                .optional()?,
        },
        _ => match citation["source_id"].as_str() {
            None => None,
            Some(source_id) if scope.is_empty() => db
                .query_row(
                    "SELECT notebook_id FROM notebook_sources WHERE source_id=?1 LIMIT 1",
                    [source_id],
                    |row| row.get(0),
                )
                .optional()?,
            Some(source_id) => {
                let scope_json = serde_json::to_string(scope)?;
                db.query_row(
                    "SELECT notebook_id FROM notebook_sources
                     WHERE source_id=?1 AND notebook_id IN (SELECT value FROM json_each(?2)) LIMIT 1",
                    params![source_id, scope_json],
                    |row| row.get(0),
                )
                .optional()?
            }
        },
    };
    Ok(owner
        .filter(|notebook| scope.is_empty() || scope.contains(notebook))
        .unwrap_or(fallback))
}

pub(crate) fn resolve(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    owner: Owner,
    label: u64,
) -> Result<Value> {
    // The author, recorded label, current membership and parse share one read snapshot.
    let tx = db.unchecked_transaction()?;
    let db: &Connection = &tx;
    let (snapshots, origin_message_id) = match &owner {
        Owner::Note(id) => {
            let mut origin = saved_note_origin(db, notebook_id, id)?;
            (origin["snapshots"].take(), origin["origin_message_id"].as_str().map(str::to_owned))
        }
        Owner::Message(id) => {
            let raw: String = db.query_row(
                "SELECT m.citations FROM messages m JOIN sessions s ON s.id=m.session_id
                 WHERE s.notebook_id=?1 AND m.id=?2 AND m.role='assistant'",
                [notebook_id, id.as_str()],
                |row| row.get(0),
            ).optional()?.ok_or_else(|| ApiError::missing("已提交的回答"))?;
            (serde_json::from_str(&raw)?, Some(id.clone()))
        }
    };
    let snapshots = snapshots.as_array().ok_or_else(|| ApiError::internal("引用快照无效"))?;
    let Some(citation) = snapshots
        .iter()
        .find(|item| item["label"].as_u64() == Some(label))
    else {
        return Err(ApiError::missing("引用"));
    };
    let mut result = resolve_snapshot_with_origin(db, assets, notebook_id, citation, origin_message_id.as_deref())?;
    match owner {
        Owner::Note(id) => result["note_id"] = json!(id),
        Owner::Message(id) => result["message_id"] = json!(id),
    }
    tx.commit()?;
    Ok(result)
}

/// The caller reads the identified owner's stored citation and checks its
/// notebook in the same transaction used here.
pub(crate) fn resolve_snapshot(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    citation: &Value,
) -> Result<Value> {
    resolve_snapshot_with_origin(db, assets, notebook_id, citation, None)
}

fn resolve_snapshot_with_origin(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    citation: &Value,
    origin_message_id: Option<&str>,
) -> Result<Value> {
    let mut result = match citation["kind"].as_str() {
        Some("note") => resolve_note(db, notebook_id, origin_message_id, citation)?,
        Some("insight") => resolve_insight(db, notebook_id, origin_message_id, citation)?,
        Some("source_excerpt") if citation.get("epub_chapter").is_some_and(|value| value.is_object()) => {
            resolve_chapter_excerpt(db, notebook_id, citation)?
        }
        Some("source_excerpt") => snapshot_only("资料对话保存了原文摘录，没有可核对的独立片段", citation, false)?,
        _ => resolve_source(db, assets, notebook_id, origin_message_id, citation)?,
    };
    let version_chunk = match citation["kind"].as_str() {
        None | Some("source") => historical_chunk(db, notebook_id, citation)?,
        _ => None,
    };
    result["open_version"] = json!(version_chunk.is_some());
    result["version_id"] = citation["version_id"].clone();
    if let Some(chunk) = version_chunk {
        result["version_chunk"] = chunk;
    }
    result["label"] = citation["label"].clone();
    Ok(result)
}

#[cfg(test)]
mod locator_tests {
    use super::*;

    #[test]
    fn an_excerpt_is_pinned_to_its_unicode_offset_and_unchanged_record() {
        let record = "🧪甲测量乙测量";
        let excerpt = "测量";
        let mut citation = json!({
            "content": excerpt, "content_hash": retrieval::hash(excerpt),
            "excerpt_anchor": {"start_char": 5, "record_hash": retrieval::hash(record)},
        });
        assert!(excerpt_matches(&citation, record));
        assert!(!excerpt_matches(&citation, "🧪丙测量乙测量"));
        citation["excerpt_anchor"]["start_char"] = json!(4);
        assert!(!excerpt_matches(&citation, record));
        citation["excerpt_anchor"]["start_char"] = json!(5);
        citation["content_hash"] = json!(retrieval::hash("别处"));
        assert!(!excerpt_matches(&citation, record));
    }

    fn page(items: &[(&str, f64, f64)]) -> Value {
        json!({
            "rotate": 0,
            "width": 200.0,
            "height": 200.0,
            "items": items.iter().map(|(text, x, y)| json!({
                "text": text, "x": x, "y": y, "width": 60.0, "height": 12.0,
            })).collect::<Vec<_>>(),
        })
    }

    #[test]
    fn a_repeated_pdf_phrase_uses_the_chunk_offset_only_when_the_whole_page_matches() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = store::create_notebook(&db, "b", "").unwrap();
        let first_page = "🧪序";
        let source = store::insert_source(
            &mut db, book["id"].as_str().unwrap(), "PDF", "pdf", vec![
                store::Page { page: Some(1), text: first_page.into() },
                store::Page { page: Some(2), text: "signal\nsignal".into() },
            ], None,
        ).unwrap();
        let source_id = source["id"].as_str().unwrap();
        let geometry = page(&[("signal", 10.0, 120.0), ("signal", 10.0, 60.0)]);
        store::replace_page_geometry(&db, source_id, &[(2, geometry)]).unwrap();
        let start = first_page.chars().count() + 2 + "signal\n".chars().count();
        let locate = |start| page_locator(&db, source_id, Some(2), "signal", start);
        assert_eq!(locate(Some(start))["occurrence"], 1);
        assert_eq!(locate(None)["exact"], false);
        assert_eq!(locate(Some(start + 1))["exact"], false);
        let different = page(&[("signal", 10.0, 120.0), ("extra signal", 10.0, 60.0)]);
        store::replace_page_geometry(&db, source_id, &[(2, different)]).unwrap();
        assert_eq!(locate(Some(start))["exact"], false);
    }

    #[test]
    fn an_old_web_chunk_id_can_recover_only_one_verified_sibling_in_its_linked_parse() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = store::create_notebook(&db, "web", "").unwrap();
        let book_id = book["id"].as_str().unwrap();
        let source = store::insert_source(
            &mut db, book_id, "Web", "web", vec![store::Page { page: None, text: "导入时的正文".into() }],
            Some("https://example.com/report".into()),
        ).unwrap();
        let source_id = source["id"].as_str().unwrap();
        let tx = db.transaction().unwrap();
        let prior = crate::source_library::web_revision(&tx, source_id).unwrap();
        assert!(
            crate::source_library::apply_web_snapshot(
                &tx,
                source_id,
                &prior,
                crate::source_library::WebSnapshot {
                    text: "甲🧪旧报乙".into(),
                    final_url: None,
                    media: crate::source_library::WebMedia::default(),
                },
            )
            .unwrap()
        );
        tx.commit().unwrap();
        let version: String = db.query_row("SELECT version_id FROM sources WHERE id=?1", [source_id], |r| r.get(0)).unwrap();
        assert_eq!(store::source_version(&db, &version).unwrap().unwrap()["kind"], "web");
        let old_id = store::source_chunks(&db, source_id).unwrap()[0].id.clone();
        let orphan = crate::id();
        db.execute("UPDATE chunks SET id=?1 WHERE id=?2", [&orphan, &old_id]).unwrap();
        let new_chunk = &store::source_chunks(&db, source_id).unwrap()[0];
        let mut citation = retrieval::source_citation_in_version(1, new_chunk, Some(&version));
        let original = historical_chunk(&db, book_id, &citation).unwrap().unwrap();
        assert_eq!(original["id"], old_id);
        citation["content"] = json!("旧报");
        citation["content_hash"] = json!(retrieval::hash("旧报"));
        citation["excerpt_anchor"] = json!({"start_char": 2, "record_hash": new_chunk.content_hash});
        assert_eq!(historical_chunk(&db, book_id, &citation).unwrap(), Some(original.clone()));
        assert!(historical_chunk(&db, "other-notebook", &citation).unwrap().is_none());
        let mut duplicate = original.clone();
        duplicate["id"] = json!(crate::id());
        let mut rows = vec![original, duplicate];
        assert!(matching_archived_chunk(&rows, "web", source_id, &orphan, &citation).is_none());
        rows[1]["id"] = json!(orphan);
        rows[1]["content"] = json!("different");
        assert!(matching_archived_chunk(&rows, "web", source_id, &orphan, &citation).is_none());
        assert!(matching_archived_chunk(&rows[..1], "pdf", source_id, &orphan, &citation).is_none());
        citation["excerpt_anchor"]["start_char"] = json!(1);
        assert!(historical_chunk(&db, book_id, &citation).unwrap().is_none());
    }

    #[test]
    fn a_repeated_leading_phrase_is_counted_to_the_right_occurrence() {
        // The cited chunk starts at the second run, and the page writes the same
        // opening word earlier, so naming occurrence 0 would put the box on the
        // wrong line.
        let geometry = page(&[("signal one", 10.0, 120.0), ("signal two", 10.0, 60.0)]);
        let (phrase, occurrence) = pin_citation(&geometry, "signal\ntwo", |_| None).unwrap();
        assert_eq!(phrase, "signal");
        assert_eq!(occurrence, 1);
        let located = anchors::PageGeometry::from_json(1, &geometry).unwrap();
        let first = located.locate(&phrase, 0).unwrap();
        let second = located.locate(&phrase, occurrence).unwrap();
        assert_ne!(first.y, second.y, "both occurrences share one box");
        assert!(second.y > first.y, "the second run sits below the first: {} {}", first.y, second.y);
    }

    #[test]
    fn whitespace_between_runs_does_not_hide_the_citation() {
        // The page text separates the two runs; the glyph text has nothing
        // between them, and the phrase still comes back as the page writes it.
        let geometry = page(&[("signal", 10.0, 120.0), ("signal", 10.0, 60.0)]);
        let (phrase, occurrence) = pin_citation(&geometry, "signal\nsignal", |_| None).unwrap();
        assert_eq!(phrase, "signal");
        assert_eq!(occurrence, 0);
    }

    #[test]
    fn a_page_that_cannot_carry_the_cited_words_pins_nothing() {
        let geometry = page(&[("a different caption", 10.0, 20.0)]);
        assert!(pin_citation(&geometry, "signal signal", |_| None).is_none());
        assert!(pin_citation(&geometry, "   ", |_| None).is_none());
    }

    #[test]
    fn a_phrase_longer_than_the_anchor_limit_still_locates() {
        // 300 characters with no whitespace: the phrase has to be cut to what the
        // anchor locator accepts, or a pinnable page would be reported as
        // unpinnable.
        let long = "あ".repeat(300);
        let geometry = page(&[(long.as_str(), 10.0, 120.0), ("tail", 10.0, 60.0)]);
        let (phrase, occurrence) = pin_citation(&geometry, &long, |_| None).unwrap();
        assert!(phrase.chars().count() <= MAX_PHRASE_CHARS, "{} chars", phrase.chars().count());
        assert_eq!(occurrence, 0);
        assert!(anchors::PageGeometry::from_json(1, &geometry)
            .unwrap()
            .locate(&phrase, occurrence)
            .is_ok());
    }
}
