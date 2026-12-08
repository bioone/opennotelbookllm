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
    ApiError, Result, anchors, evidence, retrieval, store,
    source_imports::raw_digest,
};
use rusqlite::{Connection, OptionalExtension};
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
const NO_MATCH: &str = "该页的文字与引用片段无法逐字对应，无法给出页内位置";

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
/// one of them. The first place the cited text occurs on the page is the place
/// reported: this never guesses between two copies of an identical passage.
fn pin_citation(geometry: &Value, content: &str) -> Option<(String, usize)> {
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
    let squashed = placed.iter().map(|(_, c)| *c).collect::<String>();
    let cited = content
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<Vec<_>>();
    let total = cited.len();
    let floor = total.min(MIN_PHRASE_CHARS);
    let mut width = total.min(MAX_PHRASE_CHARS);
    // The whole cited passage first, then progressively less of it: a page whose
    // text layer carries OCR text the chunk was merged with can still be pinned
    // by the part of it the glyphs really contain.
    let start = loop {
        let needle = cited[..width].iter().collect::<String>();
        if let Some(at) = squashed.find(&needle) {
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
        .clamp(1, MAX_PHRASE_CHARS);
    let mut non_whitespace = 0usize;
    let mut end = glyph.len();
    for (offset, c) in glyph[start..].char_indices() {
        let consumed = offset + c.len_utf8();
        if !c.is_whitespace() {
            non_whitespace += 1;
        }
        if non_whitespace == wanted || consumed >= MAX_PHRASE_CHARS {
            end = start + consumed;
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
fn page_locator(db: &Connection, source_id: &str, page: Option<i64>, content: &str) -> Value {
    let Some(page) = page else {
        return inexact(None, NO_PAGE);
    };
    let Some(geometry) = store::page_geometry(db, source_id, page).ok().flatten() else {
        return inexact(Some(page), NO_GEOMETRY);
    };
    let Some((phrase, occurrence)) = pin_citation(&geometry, content) else {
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
    let Some(digest) = identity.strip_prefix(store::PDF_BYTES_PREFIX) else {
        return false;
    };
    let file = assets.join(format!("{source_id}.pdf"));
    match std::fs::symlink_metadata(&file) {
        // A managed original can never exceed the import ceiling, so anything
        // larger is not the file this source published and must not be hashed.
        Ok(meta) if meta.file_type().is_file() && meta.len() <= ORIGINAL_CEILING => {
            raw_digest(&file).is_ok_and(|actual| actual == digest)
        }
        _ => false,
    }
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
    let member: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
        [notebook_id, source_id],
        |r| r.get(0),
    )?;
    if !member {
        return unavailable("资料已不在当前笔记本中", citation);
    }
    let proven = generation_proven(db, notebook_id, origin_message_id, source_id, false);
    // The chunk must still exist, still belong to that source, and still be the
    // exact text the answer cited.
    let current: Option<(String, String, Option<i64>)> = db
        .query_row(
            "SELECT content,content_hash,page FROM chunks WHERE id=?1 AND source_id=?2",
            [chunk_id, source_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((content, content_hash, page)) = current else {
        return snapshot_only("原片段已不存在", citation, proven);
    };
    if content_hash != citation["content_hash"].as_str().unwrap_or_default()
        || content != citation["content"].as_str().unwrap_or_default()
    {
        return snapshot_only("当前原文与回答时的引用不同", citation, proven);
    }
    if page != citation["page"].as_i64() {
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
    let locator = page_locator(db, source_id, page, citation["content"].as_str().unwrap_or_default());
    Ok(json!({
        "status": status,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": original,
        "source_id": source_id,
        "chunk_id": chunk_id,
        "locator": locator,
        "citation": citation,
    }))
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
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1 AND notebook_id=?2)",
        [note_id, notebook_id],
        |r| r.get(0),
    )?;
    if !exists {
        return unavailable("笔记已删除或不在当前笔记本中", citation);
    }
    let proven = generation_proven(db, notebook_id, origin_message_id, note_id, true);
    let recorded = citation["note_revision"].as_str().unwrap_or_default();
    let live = evidence::live_note_revision(db, note_id)?;
    if live.as_deref() != Some(recorded) {
        return snapshot_only("笔记内容已与回答时不同", citation, proven);
    }
    Ok(json!({
        "status": CURRENT_TEXT_MATCH,
        "open_current": true,
        "generation_proven": proven,
        "verified_original": false,
        "note_id": note_id,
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
    let current: Option<String> = db
        .query_row(
            "SELECT content FROM source_insights WHERE id=?1 AND source_id=?2",
            [insight_id, source_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(content) = current else {
        return snapshot_only("洞见已不存在", citation, proven);
    };
    if retrieval::hash(&content) != citation["content_hash"].as_str().unwrap_or_default()
        || content != citation["content"].as_str().unwrap_or_default()
    {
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

/// Resolves one label of a saved answer. The note must belong to the requested
/// notebook and must actually have been saved from an answer.
pub(crate) fn resolve(
    db: &Connection,
    assets: &std::path::Path,
    notebook_id: &str,
    note_id: &str,
    label: u64,
) -> Result<Value> {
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
    let Some(origin) = store::note_origin(db, note_id)? else {
        return Err(ApiError::validation("该笔记不是从回答保存的，没有可核对的引用"));
    };
    let snapshots = origin["snapshots"]
        .as_array()
        .ok_or_else(|| ApiError::internal("笔记来源快照无效"))?;
    let Some(citation) = snapshots
        .iter()
        .find(|item| item["label"].as_u64() == Some(label))
    else {
        return Err(ApiError::missing("引用"));
    };
    let origin_message_id = origin["origin_message_id"].as_str();
    let mut result = match citation["kind"].as_str() {
        Some("note") => resolve_note(db, notebook_id, origin_message_id, citation)?,
        Some("insight") => resolve_insight(db, notebook_id, origin_message_id, citation)?,
        _ => resolve_source(db, assets, notebook_id, origin_message_id, citation)?,
    };
    // T03-C. The exact immutable parse the answer was written against is
    // readable on its own, independent of whatever the source looks like now.
    // A version ID must name a parse of the source this citation actually cites.
    // A tampered snapshot must not be able to borrow another source's text.
    let version = match citation["version_id"].as_str() {
        Some(id) => store::source_version(db, id)?.filter(|version| {
            citation["source_id"].as_str() == version["source_id"].as_str()
        }),
        None => None,
    };
    let version_chunk = version.as_ref().and_then(|version| {
        version["chunks"].as_array().and_then(|chunks| {
            chunks
                .iter()
                .find(|chunk| chunk["id"] == citation["chunk_id"])
                .cloned()
        })
    });
    result["open_version"] = json!(version_chunk.is_some());
    result["version_id"] = citation["version_id"].clone();
    if let Some(chunk) = version_chunk {
        result["version_chunk"] = chunk;
    }
    result["label"] = json!(label);
    result["note_id"] = json!(note_id);
    Ok(result)
}

#[cfg(test)]
mod locator_tests {
    use super::*;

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
    fn a_repeated_leading_phrase_is_counted_to_the_right_occurrence() {
        // The cited chunk starts at the second run, and the page writes the same
        // opening word earlier, so naming occurrence 0 would put the box on the
        // wrong line.
        let geometry = page(&[("signal one", 10.0, 120.0), ("signal two", 10.0, 60.0)]);
        let (phrase, occurrence) = pin_citation(&geometry, "signal\ntwo").unwrap();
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
        let (phrase, occurrence) = pin_citation(&geometry, "signal\nsignal").unwrap();
        assert_eq!(phrase, "signal");
        assert_eq!(occurrence, 0);
    }

    #[test]
    fn a_page_that_cannot_carry_the_cited_words_pins_nothing() {
        let geometry = page(&[("a different caption", 10.0, 20.0)]);
        assert!(pin_citation(&geometry, "signal signal").is_none());
        assert!(pin_citation(&geometry, "   ").is_none());
    }

    #[test]
    fn a_phrase_longer_than_the_anchor_limit_still_locates() {
        // 300 characters with no whitespace: the phrase has to be cut to what the
        // anchor locator accepts, or a pinnable page would be reported as
        // unpinnable.
        let long = "あ".repeat(300);
        let geometry = page(&[(long.as_str(), 10.0, 120.0), ("tail", 10.0, 60.0)]);
        let (phrase, occurrence) = pin_citation(&geometry, &long).unwrap();
        assert!(phrase.chars().count() <= MAX_PHRASE_CHARS, "{} chars", phrase.chars().count());
        assert_eq!(occurrence, 0);
        assert!(anchors::PageGeometry::from_json(1, &geometry)
            .unwrap()
            .locate(&phrase, occurrence)
            .is_ok());
    }
}
