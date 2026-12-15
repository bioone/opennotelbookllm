//! Two phase slide decks: an outline first, then the rendered pages.
//!
//! Phase one is the outline, stored in `slide_decks.outline_json`: one entry per
//! page with a title, its bullets, the numbers with their units, and the source
//! evidence each number rests on. Phase two renders that outline into
//! `slide_pages` and `slide_objects`. The number, unit and citation stay separate
//! objects, so changing the unit text cannot rewrite the value or another page.
//!
//! Every page stores a `content_hash` over exactly its own outline entry and
//! objects, so editing one page leaves every other page's hash byte identical.
//! Every object records the source cell and the parse version its number came
//! from in `evidence_json`. When the source table is republished with different
//! numbers, the affected page flips to `needs_review` and reports the old → new
//! difference; the page itself is never rewritten behind the user's back.
use crate::{ApiError, AppState, Result, id, now, optional_text, required, retrieval, store};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, patch, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::io::{Cursor, Write};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const UNIT_BOX_EMU: i64 = 18_000 * 16;

mod content_plan;
mod draft;
mod export_evidence;
mod page_sync;
mod plan_check;

/// The rendered shape of an outline entry. A change here means the stored hashes
/// of untouched pages are no longer comparable, so it travels in the hash input.
const OUTLINE_VERSION: i64 = 1;
/// Plan-driven decks store the plan and its revisions in the same outline JSON.
/// Version 1 decks keep their two-page demo shape.
const PLAN_OUTLINE_VERSION: i64 = 2;
const READY: &str = "ready";
const NEEDS_REVIEW: &str = "needs_review";
const NOTE_TEXT: &str = "这页只保留备注，不随单位修改。";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/slides", get(list_decks).post(create_deck))
        .route("/api/slides/{id}", get(deck_detail))
        .route(
            "/api/slides/{deck_id}/objects/{object_id}",
            patch(edit_object),
        )
        .route(
            "/api/slides/{deck_id}/pages/{page_id}",
            patch(edit_page).delete(delete_page),
        )
        .route("/api/slides/{id}/pptx", get(export_pptx))
        .route("/api/notebooks/{notebook_id}/slide-plans", post(create_plan))
        .route("/api/notebooks/{notebook_id}/slide-plans/draft", post(draft::draft_plan))
        .route("/api/slides/{deck_id}/plan", patch(edit_plan))
        .route("/api/slides/{deck_id}/plan/review", post(review_plan))
        .route("/api/slides/{deck_id}/generate", post(generate_deck))
        .route("/api/slides/{deck_id}/pages/order", patch(reorder_pages))
        .route("/api/slides/{deck_id}/pages/{page_id}/restore", post(restore_page))
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS slide_decks(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS slide_pages(
            id TEXT PRIMARY KEY,
            deck_id TEXT NOT NULL REFERENCES slide_decks(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            UNIQUE(deck_id, position)
         );
         CREATE TABLE IF NOT EXISTS slide_objects(
            id TEXT PRIMARY KEY,
            page_id TEXT NOT NULL REFERENCES slide_pages(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            value TEXT,
            citation TEXT,
            box_width INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_slide_objects_page ON slide_objects(page_id);
         UPDATE schema_meta SET version=22;",
    )?;
    Ok(())
}

/// v42 → v43. The deck becomes two phases instead of one:
///
/// * `slide_decks.outline_json` keeps the reviewed outline (per page: title,
///   bullets, numbers with units, evidence);
/// * `slide_pages` gains `content_hash` and `review_state` so one page can be
///   edited and delivered without touching the others;
/// * `slide_objects` gains `evidence_json` naming the source cell coordinate and
///   the source parse version the object's number came from.
///
/// Decks written by earlier versions are backfilled from their objects. Their
/// evidence is recorded from the table as it stands at the migration, which
/// makes the migration instant the baseline: a number that changes afterwards
/// flags that page, an older change does not.
pub(crate) fn migrate_outline(tx: &Connection) -> Result<()> {
    for (table, column, alter) in [
        (
            "slide_decks",
            "outline_json",
            "ALTER TABLE slide_decks ADD COLUMN outline_json TEXT",
        ),
        (
            "slide_pages",
            "content_hash",
            "ALTER TABLE slide_pages ADD COLUMN content_hash TEXT",
        ),
        (
            "slide_pages",
            "review_state",
            "ALTER TABLE slide_pages ADD COLUMN review_state TEXT NOT NULL DEFAULT 'ready'",
        ),
        (
            "slide_objects",
            "evidence_json",
            "ALTER TABLE slide_objects ADD COLUMN evidence_json TEXT",
        ),
    ] {
        let present: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
            params![table, column],
            |row| row.get(0),
        )?;
        if !present {
            tx.execute(alter, [])?;
        }
    }
    tx.execute("UPDATE schema_meta SET version=43", [])?;
    backfill_outline(tx)?;
    Ok(())
}

fn text_width(text: &str) -> i64 {
    text.chars().map(|ch| if ch.is_ascii() { 9_000 } else { 18_000 }).sum()
}

fn number_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let end = trimmed.find(|ch: char| !(ch.is_ascii_digit() || matches!(ch, '.' | '+' | '-'))).unwrap_or(trimmed.len());
    let number = trimmed[..end].trim_matches(|ch| matches!(ch, '+' | '-'));
    if number.chars().any(|ch| ch.is_ascii_digit()) { Some(trimmed[..end].trim().to_owned()) } else { None }
}

/// One rendered object, as stored. `evidence` is the raw `evidence_json`.
struct ObjectRow {
    id: String,
    kind: String,
    text: String,
    value: Option<String>,
    citation: Option<String>,
    evidence: Option<String>,
}

fn deck_head(db: &Connection, deck_id: &str) -> Result<(String, String, String)> {
    db.query_row(
        "SELECT notebook_id, source_id, title FROM slide_decks WHERE id=?1",
        [deck_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("幻灯片"))
}

fn page_rows(db: &Connection, deck_id: &str) -> Result<Vec<(String, i64)>> {
    let mut stmt = db.prepare("SELECT id, position FROM slide_pages WHERE deck_id=?1 ORDER BY position")?;
    Ok(stmt
        .query_map([deck_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?)
}

fn object_rows(db: &Connection, page_id: &str) -> Result<Vec<ObjectRow>> {
    let mut stmt = db.prepare("SELECT id, kind, text, value, citation, evidence_json FROM slide_objects WHERE page_id=?1 ORDER BY rowid")?;
    Ok(stmt
        .query_map([page_id], |row| {
            Ok(ObjectRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                text: row.get(2)?,
                value: row.get(3)?,
                citation: row.get(4)?,
                evidence: row.get(5)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?)
}

/// The cell a source holds *now*, or `None` when the coordinate is gone.
fn current_cell(db: &Connection, source_id: &str, sheet: &str, coordinate: &str) -> Result<Option<Value>> {
    Ok(db
        .query_row(
            "SELECT raw_value,unit,missing FROM source_cells WHERE source_id=?1 AND sheet=?2 AND coordinate=?3",
            params![source_id, sheet, coordinate],
            |row| {
                Ok(json!({
                    "raw": row.get::<_, String>(0)?,
                    "unit": row.get::<_, Option<String>>(1)?,
                    "missing": row.get::<_, bool>(2)?,
                }))
            },
        )
        .optional()?)
}

/// The evidence one object rests on: the source cell coordinate and the source
/// parse version it was read from, next to the value that was read.
fn evidence_entry(db: &Connection, source_id: &str, reference: &str) -> Result<Value> {
    let (sheet, coordinate) = reference.rsplit_once('!').unwrap_or(("", reference));
    let cell = current_cell(db, source_id, sheet, coordinate)?;
    let version_id: Option<String> = db
        .query_row("SELECT version_id FROM sources WHERE id=?1", [source_id], |row| row.get(0))
        .optional()?
        .flatten();
    let (raw, unit, missing) = match &cell {
        Some(cell) => (cell["raw"].clone(), cell["unit"].clone(), cell["missing"].clone()),
        None => (Value::Null, Value::Null, Value::Bool(true)),
    };
    Ok(json!({
        "source_cell": reference,
        "source_id": source_id,
        "sheet": sheet,
        "coordinate": coordinate,
        "version_id": version_id,
        "raw": raw,
        "unit": unit,
        "missing": missing,
        "value": raw.as_str().and_then(number_prefix),
    }))
}

/// The outline entry for a page, rebuilt from the objects it already has. Used by
/// the v43 backfill and whenever a stored outline is missing.
fn outline_page_from_objects(db: &Connection, source_id: &str, deck_title: &str, page_id: &str, position: i64, objects: &[ObjectRow]) -> Result<Value> {
    let title = objects
        .iter()
        .find(|object| object.kind == "title")
        .map(|object| object.text.clone())
        .unwrap_or_else(|| if position == 1 { deck_title.to_owned() } else { String::new() });
    let unit_for = |reference: Option<&str>| {
        objects
            .iter()
            .find(|object| object.kind == "unit" && reference.is_some_and(|value| object.citation.as_deref() == Some(value)))
            .or_else(|| objects.iter().find(|object| object.kind == "unit"))
            .map(|object| object.text.clone())
            .unwrap_or_default()
    };
    let mut references: Vec<String> = Vec::new();
    for object in objects {
        if matches!(object.kind.as_str(), "chart" | "unit" | "citation")
            && let Some(reference) = object.citation.as_deref()
            && !references.iter().any(|existing| existing == reference)
        {
            references.push(reference.to_owned());
        }
    }
    let numbers = objects
        .iter()
        .filter(|object| object.kind == "chart")
        .map(|object| {
            let value = object.value.clone().or_else(|| number_prefix(&object.text)).unwrap_or_default();
            json!({
                "label": "数值",
                "value": value,
                "unit": unit_for(object.citation.as_deref()),
                "source_cell": object.citation.clone().unwrap_or_default(),
            })
        })
        .collect::<Vec<_>>();
    let bullets = objects
        .iter()
        .filter(|object| object.kind == "note")
        .map(|object| json!(object.text))
        .collect::<Vec<_>>();
    let evidence = references
        .iter()
        .map(|reference| evidence_entry(db, source_id, reference))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({
        "page_id": page_id,
        "position": position,
        "layout": if objects.iter().any(|object| matches!(object.kind.as_str(), "chart" | "unit")) { "metric" } else { "note" },
        "title": title,
        "bullets": bullets,
        "instruction": "",
        "numbers": numbers,
        "evidence": evidence,
    }))
}

fn outline_from_rows(db: &Connection, source_id: &str, deck_title: &str, deck_id: &str) -> Result<Value> {
    let mut pages = Vec::new();
    for (page_id, position) in page_rows(db, deck_id)? {
        let objects = object_rows(db, &page_id)?;
        pages.push(outline_page_from_objects(db, source_id, deck_title, &page_id, position, &objects)?);
    }
    Ok(json!({"version": OUTLINE_VERSION, "deck_title": deck_title, "pages": pages}))
}

/// Give a deck written before v43 a stored outline, a page hash and the cell
/// evidence its objects already imply. The evidence is read from the table as it
/// stands now, so the migration instant is the comparison baseline.
fn backfill_outline(tx: &Connection) -> Result<()> {
    let decks = {
        let mut stmt = tx.prepare("SELECT id, source_id FROM slide_decks")?;
        stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?
    };
    for (deck_id, source_id) in decks {
        let mut outline = load_outline(tx, &deck_id)?;
        for (page_id, position) in page_rows(tx, &deck_id)? {
            let page = outline_page_mut(&mut outline, &page_id)?;
            page["position"] = json!(position);
            write_page(tx, &source_id, &page_id, page)?;
        }
        save_outline(tx, &deck_id, &outline)?;
    }
    Ok(())
}

fn load_outline(db: &Connection, deck_id: &str) -> Result<Value> {
    let (_, source_id, title) = deck_head(db, deck_id)?;
    let stored: Option<String> = db
        .query_row("SELECT outline_json FROM slide_decks WHERE id=?1", [deck_id], |row| row.get(0))
        .optional()?
        .flatten();
    if let Some(outline) = stored
        .as_deref()
        .filter(|raw| !raw.trim().is_empty())
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
    {
        return Ok(outline);
    }
    outline_from_rows(db, &source_id, &title, deck_id)
}

fn save_outline(db: &Connection, deck_id: &str, outline: &Value) -> Result<()> {
    db.execute("UPDATE slide_decks SET outline_json=?1 WHERE id=?2", params![outline.to_string(), deck_id])?;
    Ok(())
}

fn outline_page_mut<'a>(outline: &'a mut Value, page_id: &str) -> Result<&'a mut Value> {
    outline["pages"]
        .as_array_mut()
        .and_then(|pages| pages.iter_mut().find(|page| page["page_id"].as_str() == Some(page_id)))
        .ok_or_else(|| ApiError::missing("幻灯片页"))
}

/// The outline entry rendered into the objects a page shows. The title, the
/// number and the unit are separate objects, and the citation object names the
/// source cell the number came from.
fn render_objects(page: &Value) -> Vec<Value> {
    let evidence = page["evidence"].as_array().cloned().unwrap_or_default();
    let evidence_for = |reference: &str| {
        evidence
            .iter()
            .find(|entry| entry["source_cell"].as_str() == Some(reference))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let object = |kind: &str, text: &str, value: Option<&str>, citation: Option<&str>, evidence: Value| {
        json!({
            "kind": kind,
            "text": text,
            "value": value,
            "citation": citation,
            "evidence": evidence,
        })
    };
    let mut objects = Vec::new();
    let title = page["title"].as_str().unwrap_or_default();
    if !title.is_empty() {
        objects.push(object("title", title, None, None, Value::Null));
    }
    for number in page["numbers"].as_array().into_iter().flatten() {
        let reference = number["source_cell"].as_str().unwrap_or_default();
        let value = number["value"].as_str().unwrap_or_default();
        let unit = number["unit"].as_str().unwrap_or_default();
        objects.push(object("chart", value, Some(value), Some(reference), evidence_for(reference)));
        objects.push(object("unit", unit, None, Some(reference), evidence_for(reference)));
    }
    for fact in page["facts"].as_array().into_iter().flatten() {
        let text = fact["quote"]
            .as_str()
            .filter(|value| !value.is_empty())
            .or_else(|| fact["text"].as_str())
            .unwrap_or_default();
        let citation = match (fact["source_id"].as_str(), fact["page"].as_i64()) {
            (Some(source), Some(page)) => Some(format!("{source}!{page}")),
            (Some(source), None) => Some(source.to_owned()),
            _ => None,
        };
        objects.push(object("fact", text, None, citation.as_deref(), fact.clone()));
    }
    for entry in &evidence {
        let reference = entry["source_cell"].as_str().unwrap_or_default();
        objects.push(object("citation", reference, None, Some(reference), entry.clone()));
    }
    for bullet in page["bullets"].as_array().into_iter().flatten() {
        objects.push(object("note", bullet.as_str().unwrap_or_default(), None, None, Value::Null));
    }
    objects
}

/// The page's own fingerprint: its outline entry plus the objects it renders to.
/// Nothing from another page and nothing from the deck (no timestamps) is part
/// of it, so editing one page cannot move another page's hash.
fn page_content_hash(page: &Value, objects: &[Value]) -> Result<String> {
    let canonical = json!({
        "version": OUTLINE_VERSION,
        "layout": page["layout"],
        "title": page["title"],
        "bullets": page["bullets"],
        "numbers": page["numbers"],
        "evidence": page["evidence"],
        "objects": objects
            .iter()
            .map(|object| json!({
                "kind": object["kind"],
                "text": object["text"],
                "value": object["value"],
                "citation": object["citation"],
            }))
            .collect::<Vec<_>>(),
    });
    Ok(retrieval::hash(&serde_json::to_string(&canonical)?))
}

/// The evidence a page recorded, compared against the cells the source holds
/// now. `None` means every recorded number is still the current number;
/// otherwise the differences read `old → new` per field.
fn evidence_review(db: &Connection, source_id: &str, recorded: &[Value]) -> Result<Option<Value>> {
    let mut differences = Vec::new();
    let mut missing_cell = false;
    let mut stale_version = false;
    for entry in recorded {
        let reference = entry["source_cell"].as_str().unwrap_or_default();
        let entry_source = entry["source_id"].as_str().filter(|value| !value.is_empty()).unwrap_or(source_id);
        if reference.is_empty() {
            // A document-level fact: the parse version is its evidence.
            let current: Option<Option<String>> = db
                .query_row("SELECT version_id FROM sources WHERE id=?1", [entry_source], |row| row.get(0))
                .optional()?;
            match current {
                None => {
                    missing_cell = true;
                    differences.push(json!({"field": "source_id", "old": entry_source, "new": Value::Null}));
                }
                Some(current_version) => {
                    let recorded_version = entry["version_id"].as_str();
                    if recorded_version.is_some() && recorded_version != current_version.as_deref() {
                        stale_version = true;
                        differences.push(json!({"field": "version_id", "old": entry["version_id"].clone(), "new": current_version}));
                    }
                }
            }
            continue;
        }
        let sheet = entry["sheet"].as_str().unwrap_or_default();
        let coordinate = entry["coordinate"].as_str().unwrap_or_default();
        match current_cell(db, entry_source, sheet, coordinate)? {
            None => {
                missing_cell = true;
                differences.push(json!({"field": "source_cell", "old": reference, "new": Value::Null}));
            }
            Some(cell) => {
                if entry["raw"] != cell["raw"] {
                    differences.push(json!({"field": "raw", "old": entry["raw"].clone(), "new": cell["raw"].clone()}));
                }
                if entry["unit"] != cell["unit"] {
                    differences.push(json!({"field": "unit", "old": entry["unit"].clone(), "new": cell["unit"].clone()}));
                }
            }
        }
    }
    if differences.is_empty() {
        return Ok(None);
    }
    Ok(Some(json!({
        "reason": if missing_cell { "source_cell_missing" } else if stale_version { "source_version_changed" } else { "source_value_changed" },
        "differences": differences,
    })))
}

/// Every distinct source cell a page's objects recorded, in page order.
fn recorded_evidence(db: &Connection, page_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT evidence_json FROM slide_objects
         WHERE page_id=?1 AND evidence_json IS NOT NULL AND evidence_json<>'' ORDER BY rowid",
    )?;
    let rows = stmt
        .query_map([page_id], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut seen = std::collections::HashSet::new();
    let mut evidence = Vec::new();
    for row in rows {
        let Ok(entry) = serde_json::from_str::<Value>(&row) else { continue };
        let reference = entry["source_cell"].as_str().unwrap_or_default();
        let key = if reference.is_empty() {
            format!(
                "fact|{}|{}|{}",
                entry["source_id"].as_str().unwrap_or_default(),
                entry["version_id"].as_str().unwrap_or_default(),
                entry["text"].as_str().unwrap_or_default(),
            )
        } else {
            reference.to_owned()
        };
        if seen.insert(key) {
            evidence.push(entry);
        }
    }
    Ok(evidence)
}

/// Refresh the stored review state of every page of one deck from the evidence
/// its objects recorded. Called where a deck is read for a person to review it
/// and after a source table is replaced; never on a read-only connection.
pub(crate) fn reconcile_deck(db: &Connection, deck_id: &str) -> Result<usize> {
    let (_, source_id, _) = deck_head(db, deck_id)?;
    let mut moved = 0usize;
    for (page_id, _) in page_rows(db, deck_id)? {
        let recorded = recorded_evidence(db, &page_id)?;
        let state = if evidence_review(db, &source_id, &recorded)?.is_none() { READY } else { NEEDS_REVIEW };
        moved += db.execute(
            "UPDATE slide_pages SET review_state=?1 WHERE id=?2 AND COALESCE(review_state,'')<>?1",
            params![state, page_id],
        )?;
    }
    Ok(moved)
}

/// Re-flag every deck built from one source. `store::replace_source_cells` calls
/// this the moment a table is republished, so the flag is durable even if nobody
/// reads the deck again in this session.
pub(crate) fn reconcile_source(db: &Connection, source_id: &str) -> Result<usize> {
    let decks = {
        let mut stmt = db.prepare("SELECT id FROM slide_decks WHERE source_id=?1")?;
        stmt.query_map([source_id], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?
    };
    let mut moved = 0usize;
    for deck_id in decks {
        moved += reconcile_deck(db, &deck_id)?;
    }
    Ok(moved)
}

/// Render one outline entry into the page's objects, then store the page's new
/// content hash and review state. Objects keep their identity per kind, so a
/// reader who followed an object ID still lands on the same object.
fn write_page(db: &Connection, source_id: &str, page_id: &str, page: &Value) -> Result<(String, String)> {
    let planned = render_objects(page);
    let existing = {
        let mut stmt = db.prepare("SELECT id, kind FROM slide_objects WHERE page_id=?1 ORDER BY rowid")?;
        stmt.query_map([page_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?
    };
    let mut used = vec![false; existing.len()];
    for object in &planned {
        let kind = object["kind"].as_str().unwrap_or_default();
        let text = object["text"].as_str().unwrap_or_default();
        let value = object["value"].as_str();
        let citation = object["citation"].as_str();
        let evidence = if object["evidence"].is_null() { None } else { Some(object["evidence"].to_string()) };
        match existing.iter().enumerate().position(|(index, (_, existing_kind))| !used[index] && existing_kind == kind) {
            Some(index) => {
                used[index] = true;
                db.execute(
                    "UPDATE slide_objects SET text=?1, value=?2, citation=?3, evidence_json=?4 WHERE id=?5",
                    params![text, value, citation, evidence, existing[index].0],
                )?;
            }
            None => {
                db.execute(
                    "INSERT INTO slide_objects(id,page_id,kind,text,value,citation,box_width,evidence_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                    params![id(), page_id, kind, text, value, citation, UNIT_BOX_EMU, evidence],
                )?;
            }
        }
    }
    for (index, (object_id, _)) in existing.iter().enumerate() {
        if !used[index] {
            db.execute("DELETE FROM slide_objects WHERE id=?1", [object_id])?;
        }
    }
    let mut seen = std::collections::HashSet::new();
    let evidence = planned
        .iter()
        .map(|object| object["evidence"].clone())
        .filter(|entry| !entry.is_null())
        .filter(|entry| seen.insert(entry["source_cell"].as_str().unwrap_or_default().to_owned()))
        .collect::<Vec<_>>();
    let state = if evidence_review(db, source_id, &evidence)?.is_none() { READY } else { NEEDS_REVIEW };
    let hash = page_content_hash(page, &planned)?;
    db.execute("UPDATE slide_pages SET content_hash=?1, review_state=?2 WHERE id=?3", params![hash, state, page_id])?;
    Ok((hash, state.to_owned()))
}

fn create_page(db: &Connection, deck_id: &str, source_id: &str, position: i64, page: &Value) -> Result<Value> {
    let page_id = id();
    db.execute("INSERT INTO slide_pages(id, deck_id, position) VALUES(?1,?2,?3)", params![page_id, deck_id, position])?;
    let mut page = page.clone();
    page["page_id"] = json!(page_id);
    let (hash, state) = write_page(db, source_id, &page_id, &page)?;
    // The generated revision carries the review conclusion and the fingerprint
    // of the page as it was rendered, so a pinned export can judge history from
    // its own record instead of the current source.
    page["content_hash"] = json!(hash);
    page["review_state"] = json!(state);
    Ok(page)
}

fn insert_deck(db: &Connection, notebook_id: &str, source_id: &str, title: &str) -> Result<String> {
    let deck_id = id();
    let ts = now();
    db.execute(
        "INSERT INTO slide_decks(id, notebook_id, source_id, title, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
        params![deck_id, notebook_id, source_id, title, ts],
    )?;
    Ok(deck_id)
}

/// Phase one: the outline a reviewer reads before anything is rendered.
fn outline_pages(title: &str, reference: &str, value: &str, unit: &str, evidence: Value) -> Vec<Value> {
    vec![
        json!({
            "position": 1,
            "page_id": Value::Null,
            "layout": "metric",
            "title": title,
            "bullets": [],
            "instruction": "",
            "numbers": [{"label": "数值", "value": value, "unit": unit, "source_cell": reference}],
            "evidence": [evidence],
        }),
        json!({
            "position": 2,
            "page_id": Value::Null,
            "layout": "note",
            "title": "备注",
            "bullets": [NOTE_TEXT],
            "instruction": "",
            "numbers": [],
            "evidence": [],
        }),
    ]
}

/// Read a deck. This never writes: a pool reader is opened read only, so the
/// stored review state is reported as it stands and the live comparison travels
/// next to it. A stored `ready` is never reported over a mismatch.
pub(crate) fn load_deck(db: &Connection, deck_id: &str) -> Result<Value> {
    let (notebook_id, source_id, title) = deck_head(db, deck_id)?;
    let outline = load_outline(db, deck_id)?;
    let mut pages = Vec::new();
    for (page_id, position, content_hash, review_state) in {
        let mut stmt = db.prepare("SELECT id, position, content_hash, review_state FROM slide_pages WHERE deck_id=?1 ORDER BY position")?;
        let rows = stmt
            .query_map([deck_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows
    } {
        let objects = object_rows(db, &page_id)?
            .into_iter()
            .map(|object| {
                json!({
                    "id": object.id,
                    "kind": object.kind,
                    "text": object.text,
                    "value": object.value,
                    "citation": object.citation,
                    "evidence": object.evidence.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok()),
                })
            })
            .collect::<Vec<_>>();
        let recorded = recorded_evidence(db, &page_id)?;
        let review = evidence_review(db, &source_id, &recorded)?;
        let stored = review_state.unwrap_or_else(|| READY.to_owned());
        let summary = outline["pages"]
            .as_array()
            .and_then(|pages| pages.iter().find(|page| page["page_id"].as_str() == Some(page_id.as_str())))
            .cloned()
            .unwrap_or(Value::Null);
        pages.push(json!({
            "id": page_id,
            "position": position,
            "title": if summary["title"].is_null() { json!(summary_title(&objects, &title)) } else { summary["title"].clone() },
            "content_hash": content_hash,
            "review_state": if review.is_some() { NEEDS_REVIEW } else { stored.as_str() },
            "review": review,
            "outline": summary,
            "objects": objects,
        }));
    }
    let video_id: Option<String> = db
        .query_row(
            "SELECT render_id FROM explainer_videos WHERE deck_id=?1 ORDER BY updated_at DESC LIMIT 1",
            [deck_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(json!({
        "id": deck_id,
        "notebook_id": notebook_id,
        "source_id": source_id,
        "title": title,
        "outline": outline,
        "plan": if outline["plan"].is_null() { Value::Null } else { outline["plan"].clone() },
        "plan_revision": outline["plan"]["plan_revision"].clone(),
        "plan_review_state": outline["plan"]["review_state"].clone(),
        "pages": pages,
        // The render that narrates this deck, so reopening it can show the
        // same film instead of starting from nothing.
        "video_id": video_id,
    }))
}

fn summary_title(objects: &[Value], deck_title: &str) -> String {
    objects
        .iter()
        .find(|object| object["kind"] == "title")
        .and_then(|object| object["text"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| deck_title.to_owned())
}

/// The decks of one notebook, newest first, with the render that narrates
/// each one when it exists. Another notebook's decks never appear here.
pub(crate) fn list_for_notebook(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT d.id, d.source_id, d.title, d.updated_at,
                (SELECT count(*) FROM slide_pages p WHERE p.deck_id=d.id),
                (SELECT e.render_id FROM explainer_videos e WHERE e.deck_id=d.id ORDER BY e.updated_at DESC LIMIT 1)
         FROM slide_decks d WHERE d.notebook_id=?1 ORDER BY d.updated_at DESC, d.id DESC",
    )?;
    let rows = statement
        .query_map([notebook_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "source_id": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "updated_at": row.get::<_, String>(3)?,
                "page_count": row.get::<_, i64>(4)?,
                "video_id": row.get::<_, Option<String>>(5)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

async fn list_decks(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| {
        store::notebook(db, &notebook_id)?;
        Ok(json!(list_for_notebook(db, &notebook_id)?))
    }).await?))
}

async fn create_deck(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let source_id = required(&body, "source_id", 100)?;
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        store::notebook(&tx, &notebook_id)?;
        let linked: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
            params![notebook_id, source_id],
            |row| row.get(0),
        )?;
        if !linked {
            return Err(ApiError::validation("这张表不在当前笔记本里"));
        }
        let source = store::source(&tx, &source_id)?;
        let cells = store::list_source_cells(&tx, &source_id)?;
        let measurement = cells.iter().find(|cell| cell["unit"].as_str().is_some() && cell["missing"] != true)
            .ok_or_else(|| ApiError::validation("这张表没有带单位的测量值"))?;
        let raw = measurement["raw"].as_str().unwrap_or_default();
        let value = number_prefix(raw).ok_or_else(|| ApiError::validation("测量值缺少可保留的数字"))?;
        let unit = measurement["unit"].as_str().unwrap_or_default().to_owned();
        let citation = format!("{}!{}", measurement["sheet"].as_str().unwrap_or_default(), measurement["coordinate"].as_str().unwrap_or_default());
        let title = source["title"].as_str().unwrap_or("研究表").to_owned();
        let evidence = evidence_entry(&tx, &source_id, &citation)?;
        let deck_id = insert_deck(&tx, &notebook_id, &source_id, &title)?;
        // Phase one is reviewed as stored; phase two renders each outline entry.
        let mut outline = json!({"version": OUTLINE_VERSION, "deck_title": title.clone(), "pages": Vec::<Value>::new()});
        let mut stored = Vec::new();
        for (index, page) in outline_pages(&title, &citation, &value, &unit, evidence).into_iter().enumerate() {
            stored.push(create_page(&tx, &deck_id, &source_id, index as i64 + 1, &page)?);
        }
        outline["pages"] = json!(stored);
        save_outline(&tx, &deck_id, &outline)?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

async fn deck_detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| {
        // Reviewing a deck is the moment its stored state is brought up to date.
        let tx = db.transaction()?;
        reconcile_deck(&tx, &id)?;
        reconcile_plan(&tx, &id)?;
        let deck = load_deck(&tx, &id)?;
        tx.commit()?;
        Ok(deck)
    }).await?))
}

async fn edit_object(
    State(state): State<AppState>,
    Path((deck_id, object_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let text = required(&body, "text", 80)?;
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let (kind, box_width, page_id): (String, i64, String) = tx.query_row(
            "SELECT o.kind, o.box_width, o.page_id FROM slide_objects o JOIN slide_pages p ON p.id=o.page_id WHERE o.id=?1 AND p.deck_id=?2",
            params![object_id, deck_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?.ok_or_else(|| ApiError::missing("幻灯片对象"))?;
        if kind != "unit" {
            return Err(ApiError::validation("这一页只能修改单位文字，数值和引文保持原样"));
        }
        if text_width(&text) > box_width {
            return Err(ApiError::validation("单位文字超出文本框，未保存"));
        }
        let (_, source_id, _) = deck_head(&tx, &deck_id)?;
        // The outline is the source of the page's content, so the unit edit is
        // written back into it and the page is rendered again from there.
        let mut outline = load_outline(&tx, &deck_id)?;
        let page = outline_page_mut(&mut outline, &page_id)?;
        let number = page["numbers"]
            .as_array_mut()
            .and_then(|numbers| numbers.first_mut())
            .ok_or_else(|| ApiError::validation("这一页没有可修改的单位"))?;
        number["unit"] = json!(text);
        write_page(&tx, &source_id, &page_id, page)?;
        save_outline(&tx, &deck_id, &outline)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

fn bullets_from(body: &Value) -> Result<Vec<String>> {
    let values = body
        .get("bullets")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError::validation("bullets 必须是文本列表"))?;
    if values.len() > 12 {
        return Err(ApiError::validation("一页最多 12 条要点"));
    }
    values
        .iter()
        .map(|value| {
            let text = value.as_str().map(str::trim).ok_or_else(|| ApiError::validation("bullets 必须是文本列表"))?;
            if text.is_empty() || text.chars().count() > 300 || text.contains('\0') {
                return Err(ApiError::validation("要点不能为空、包含空字符或超过 300 个字符"));
            }
            Ok(text.to_owned())
        })
        .collect()
}

/// Re-read one page's numbers from the source table. This is the only path that
/// rewrites a page's number, and it has to be asked for by name.
fn adopt_current_value(db: &Connection, source_id: &str, page: &mut Value) -> Result<()> {
    let references = page["evidence"]
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry["source_cell"].as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if references.is_empty() {
        return Err(ApiError::validation("这一页没有来自来源表的数字，没有可重新核对的依据"));
    }
    let mut evidence = Vec::new();
    for reference in &references {
        let (sheet, coordinate) = reference.rsplit_once('!').unwrap_or(("", reference.as_str()));
        let cell = current_cell(db, source_id, sheet, coordinate)?
            .ok_or_else(|| ApiError::validation(format!("来源表里已经没有单元格 {reference}，无法按最新数值重写这一页")))?;
        let raw = cell["raw"].as_str().unwrap_or_default();
        let value = number_prefix(raw).ok_or_else(|| ApiError::validation(format!("单元格 {reference} 没有可保留的数字")))?;
        evidence.push((reference.clone(), raw.to_owned(), cell["unit"].clone(), value));
    }
    if let Some(numbers) = page["numbers"].as_array_mut() {
        for number in numbers.iter_mut() {
            let reference = number["source_cell"].as_str().unwrap_or_default();
            if let Some((_, _, unit, value)) = evidence.iter().find(|(existing, _, _, _)| existing == reference) {
                number["value"] = json!(value);
                number["unit"] = json!(unit.as_str().unwrap_or_default());
            }
        }
    }
    page["evidence"] = json!(references
        .iter()
        .map(|reference| evidence_entry(db, source_id, reference))
        .collect::<Result<Vec<_>>>()?);
    Ok(())
}

async fn edit_page(
    State(state): State<AppState>,
    Path((deck_id, page_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let (_, source_id, _) = deck_head(&tx, &deck_id)?;
        let mut outline = load_outline(&tx, &deck_id)?;
        let adopt = body.get("adopt_source_value").and_then(Value::as_bool).unwrap_or(false);
        let page = outline_page_mut(&mut outline, &page_id)?;
        if let Some(title) = optional_text(&body, "title", 120)? {
            page["title"] = json!(title);
        }
        if body.get("bullets").is_some() {
            page["bullets"] = json!(bullets_from(&body)?);
        }
        if let Some(instruction) = optional_text(&body, "instruction", 500)? {
            page["instruction"] = json!(instruction);
        }
        if adopt {
            adopt_current_value(&tx, &source_id, page)?;
        }
        // Only this page is rendered again; every other page keeps its objects,
        // its stored hash and its review state.
        write_page(&tx, &source_id, &page_id, page)?;
        save_outline(&tx, &deck_id, &outline)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

/// Drop one page and close the gap in its positions and in the outline. Every
/// statement has to leave `UNIQUE(deck_id, position)` satisfied, so the pages
/// after the hole are parked outside the positive range before the gap is closed.
fn remove_page(tx: &Connection, deck_id: &str, page_id: &str) -> Result<()> {
    let position: i64 = tx.query_row(
        "SELECT position FROM slide_pages WHERE id=?1 AND deck_id=?2",
        params![page_id, deck_id],
        |row| row.get(0),
    ).optional()?.ok_or_else(|| ApiError::missing("幻灯片页"))?;
    tx.execute("DELETE FROM slide_pages WHERE id=?1", [page_id])?;
    tx.execute("UPDATE slide_pages SET position=-position WHERE deck_id=?1 AND position>?2", params![deck_id, position])?;
    tx.execute("UPDATE slide_pages SET position=(-position)-1 WHERE deck_id=?1 AND position<0", [deck_id])?;
    let mut outline = load_outline(tx, deck_id)?;
    let positions = page_rows(tx, deck_id)?;
    if let Some(pages) = outline["pages"].as_array_mut() {
        pages.retain(|page| page["page_id"].as_str() != Some(page_id));
        for page in pages.iter_mut() {
            if let Some((_, position)) = positions
                .iter()
                .find(|(existing, _)| page["page_id"].as_str() == Some(existing.as_str()))
            {
                page["position"] = json!(position);
            }
        }
    }
    // Remember the deletion so a later generate cannot resurrect the page. The
    // plan binding stays, which is what a manual restore re-materialises from.
    let mut deleted = outline["deleted_pages"].as_array().cloned().unwrap_or_default();
    if !deleted.iter().any(|existing| existing.as_str() == Some(page_id)) {
        deleted.push(json!(page_id));
    }
    outline["deleted_pages"] = json!(deleted);
    save_outline(tx, deck_id, &outline)
}

/// Persist one page order without touching identity, hashes or review state.
/// Callers park the existing rows outside the assigned range first; this
/// assigns the final 1..n positions and renumbers the stored summaries so the
/// plan view, the rendered list and their position fields stay in step.
fn apply_page_order(tx: &Connection, deck_id: &str, outline: &mut Value, order: &[String]) -> Result<()> {
    for (index, page_id) in order.iter().enumerate() {
        tx.execute(
            "UPDATE slide_pages SET position=?1 WHERE id=?2 AND deck_id=?3",
            params![index as i64 + 1, page_id, deck_id],
        )?;
    }
    if let Some(pages) = outline["pages"].as_array_mut() {
        pages.sort_by_key(|page| {
            order
                .iter()
                .position(|page_id| page["page_id"].as_str() == Some(page_id.as_str()))
                .unwrap_or(usize::MAX)
        });
        for (index, page) in pages.iter_mut().enumerate() {
            page["position"] = json!(index as i64 + 1);
        }
    }
    Ok(())
}

/// Bring a deleted page back under its original identity: the plan entry it
/// was generated from is re-materialised at its plan position. Deletion,
/// overwrite and restore stay three distinct operations — a generate can never
/// resurrect by itself, and only this route clears a tombstone.
async fn restore_page(State(state): State<AppState>, Path((deck_id, page_id)): Path<(String, String)>) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let mut outline = load_outline(&tx, &deck_id)?;
        if outline["plan"].is_null() {
            return Err(ApiError::validation("只有内容计划模式的幻灯片可以恢复页面"));
        }
        let mut deleted = outline["deleted_pages"].as_array().cloned().unwrap_or_default();
        if !deleted.iter().any(|existing| existing.as_str() == Some(page_id.as_str())) {
            return Err(ApiError::validation("这一页没有被删除，不需要恢复"));
        }
        let plan_pages = outline["plan"]["pages"].as_array().cloned().unwrap_or_default();
        let index = plan_pages
            .iter()
            .position(|page| page["page_id"].as_str() == Some(page_id.as_str()))
            .ok_or_else(|| ApiError::validation("计划的这一页已经不存在，无法恢复"))?;
        let (_, deck_source_id, _) = deck_head(&tx, &deck_id)?;
        // Park the rendered pages, insert the restored one under its original
        // id, then hand the plan order to the shared renumbering.
        tx.execute("UPDATE slide_pages SET position = position + 100000 WHERE deck_id=?1", [&deck_id])?;
        tx.execute(
            "INSERT INTO slide_pages(id, deck_id, position) VALUES(?1,?2,-1)",
            params![page_id, deck_id],
        )?;
        let mut page = materialize_plan_page(&tx, &deck_source_id, index as i64 + 1, &plan_pages[index])?;
        page["page_id"] = json!(page_id);
        let (hash, state) = write_page(&tx, &deck_source_id, &page_id, &page)?;
        page["content_hash"] = json!(hash);
        page["review_state"] = json!(state);
        let mut summaries = outline["pages"].as_array().cloned().unwrap_or_default();
        summaries.retain(|entry| entry["page_id"].as_str() != Some(page_id.as_str()));
        summaries.push(page);
        outline["pages"] = json!(summaries);
        deleted.retain(|existing| existing.as_str() != Some(page_id.as_str()));
        outline["deleted_pages"] = json!(deleted);
        let head_ids = page_rows(&tx, &deck_id)?.into_iter().map(|(id, _)| id).collect::<Vec<_>>();
        let mut order = Vec::new();
        for plan_page in &plan_pages {
            if let Some(binding) = plan_page["page_id"].as_str()
                && head_ids.iter().any(|id| id == binding)
            {
                order.push(binding.to_owned());
            }
        }
        for id in &head_ids {
            if !order.contains(id) {
                order.push(id.clone());
            }
        }
        apply_page_order(&tx, &deck_id, &mut outline, &order)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

async fn delete_page(State(state): State<AppState>, Path((deck_id, page_id)): Path<(String, String)>) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        remove_page(&tx, &deck_id, &page_id)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

async fn export_pptx(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>> {
    let revision = query.get("revision").and_then(|value| value.parse::<i64>().ok());
    let deck = state.db(move |db| {
        let outline = load_outline(db, &id)?;
        if let Some(revision) = revision {
            // A pinned export reads the snapshot stored when that revision was
            // generated; the current head is never rewritten to serve history.
            let snapshot = outline["revisions"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|item| item["revision"].as_i64() == Some(revision))
                .cloned()
                .ok_or_else(|| ApiError::missing("历史修订"))?;
            let pages = snapshot["pages"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|mut page| {
                    page["objects"] = json!(render_objects(&page));
                    page
                })
                .collect::<Vec<_>>();
            let (_, _, title) = deck_head(db, &id)?;
            // History is judged from its own record: the review conclusion saved
            // with the revision and the evidence each page was rendered from.
            // The current source is never consulted for eligibility, so a cell
            // repaired later cannot legitimise an old unverified revision.
            for page in &pages {
                if let Some(state) = page["review_state"].as_str()
                    && state != READY
                {
                    return Err(crate::jobs::conflict("历史修订里有页面在生成时未通过来源核对，不能导出"));
                }
                let objects = page["objects"].as_array().cloned().unwrap_or_default();
                if !export_evidence::numbers_admissible(&objects) {
                    return Err(crate::jobs::conflict("历史修订的数值缺少生成时核实过的来源单元格，不能作为已核验事实导出"));
                }
            }
            // A pinned revision is history, but its facts still have to exist
            // in the parse they cited: an old snapshot must not smuggle the
            // same invented evidence out through the back door.
            if !outline["plan"].is_null() {
                let scope = plan_check::scopes_of_pages(&outline["plan"], &pages);
                let materials = plan_check::load_materials(db, &scope)?;
                let snapshot_plan = json!({
                    "source_ids": outline["plan"]["source_ids"],
                    "sources": outline["plan"]["sources"],
                    "pages": &pages,
                });
                if let Err(error) = plan_check::validate(snapshot_plan, &materials) {
                    return Err(crate::jobs::conflict(&format!("历史修订的证据无法在资料中核对：{}", error.message)));
                }
            }
            return Ok(json!({"title": title, "pages": pages}));
        }
        let deck = load_deck(db, &id)?;
        gate_export(db, &outline, &deck)?;
        Ok(deck)
    }).await?;
    let bytes = write_pptx(&deck)?;
    Ok(Json(json!({
        "filename": format!("{}.pptx", deck["title"].as_str().unwrap_or("slides")),
        "media_type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "base64": BASE64.encode(bytes),
    })))
}

/// The linked sources of one notebook with their current parse versions.
fn notebook_scope(db: &Connection, notebook_id: &str) -> Result<Vec<content_plan::SourceScope>> {
    let mut stmt = db.prepare(
        "SELECT s.id, s.version_id FROM sources s
         JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 ORDER BY s.id",
    )?;
    let rows = stmt
        .query_map([notebook_id], |row| {
            Ok(content_plan::SourceScope::new(row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Current parse versions of the sources one plan selected, for the notebook
/// that owns the deck. A source that is missing or was unlinked is left out, so
/// `scope_moved` reports the plan's evidence as moved instead of trusting it.
fn plan_scope(db: &Connection, notebook_id: &str, plan: &Value) -> Result<Vec<content_plan::SourceScope>> {
    let mut scope = Vec::new();
    for source_id in plan["source_ids"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        let version: Option<Option<String>> = db
            .query_row(
                "SELECT s.version_id FROM sources s
                 JOIN notebook_sources ns ON ns.source_id=s.id
                 WHERE ns.notebook_id=?1 AND s.id=?2",
                params![notebook_id, source_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(version) = version {
            scope.push(content_plan::SourceScope::new(source_id, version));
        }
    }
    Ok(scope)
}

/// The pinned materials a plan cites, loaded from the parse each fact recorded.
fn plan_materials(db: &Connection, plan: &Value) -> Result<Vec<plan_check::SourceMaterial>> {
    plan_check::load_materials(db, &plan_check::scopes_of_plan(plan))
}

/// Content-check a stored plan against the parse its facts recorded. A failure
/// at creation is a validation error; at approval or export it becomes a
/// conflict, because the plan already exists and must not be stamped as read.
fn plan_evidence_error(db: &Connection, plan: &Value) -> Option<ApiError> {
    plan_materials(db, plan)
        .and_then(|materials| plan_check::validate(plan.clone(), &materials).map(|_| ()))
        .err()
}

fn notebook_of(db: &Connection, deck_id: &str) -> Result<String> {
    db.query_row("SELECT notebook_id FROM slide_decks WHERE id=?1", [deck_id], |row| row.get(0))
        .optional()?
        .ok_or_else(|| ApiError::missing("幻灯片"))
}

fn annotated_plan(plan: Value, revision: i64, review_state: &str, reviewed_revision: Value) -> Value {
    let mut plan = plan;
    plan["plan_revision"] = json!(revision);
    plan["review_state"] = json!(review_state);
    plan["reviewed_revision"] = reviewed_revision;
    plan
}

/// Recompute the plan's review state against the sources it recorded. A plan
/// whose evidence cannot be checked against the pinned parse is stale too: an
/// approval must not survive its own facts going missing. Saves the outline only
/// when the state moved, so reading a healthy plan writes nothing.
fn mark_plan_stale(db: &Connection, deck_id: &str, outline: &mut Value) -> Result<bool> {
    if outline["plan"].is_null() {
        return Ok(false);
    }
    // Once stale, only a fresh review can clear it; re-checking would rewrite
    // the same state on every read.
    if outline["plan"]["review_state"].as_str() == Some("stale") {
        return Ok(false);
    }
    let (notebook_id, _, _) = deck_head(db, deck_id)?;
    let scope = plan_scope(db, &notebook_id, &outline["plan"])?;
    let invalid = content_plan::scope_moved(&outline["plan"], &scope)
        || plan_evidence_error(db, &outline["plan"]).is_some();
    if invalid {
        outline["plan"]["review_state"] = json!("stale");
        save_outline(db, deck_id, outline)?;
        return Ok(true);
    }
    Ok(false)
}

fn reconcile_plan(db: &Connection, deck_id: &str) -> Result<()> {
    let mut outline = load_outline(db, deck_id)?;
    mark_plan_stale(db, deck_id, &mut outline)?;
    Ok(())
}

/// Final media is created only from a reviewed revision whose sources still
/// match. Legacy two-page decks have no plan and keep exporting as before.
fn gate_export(db: &Connection, outline: &Value, deck: &Value) -> Result<()> {
    if outline["plan"].is_null() {
        return Ok(());
    }
    let plan = &outline["plan"];
    // A reparsed source is the more specific reason: report it before the
    // generic "not reviewed" state, which a stale plan also carries.
    let scope = plan_scope(db, deck["notebook_id"].as_str().unwrap_or_default(), plan)?;
    if content_plan::scope_moved(plan, &scope) {
        return Err(crate::jobs::conflict("来源资料版本已变化，请重新核对后再导出"));
    }
    // Facts are checked against the parse they recorded, so a plan approved
    // before content checks existed cannot export invented evidence.
    if let Some(error) = plan_evidence_error(db, plan) {
        return Err(crate::jobs::conflict(&format!("内容计划的证据无法在资料中核对：{}", error.message)));
    }
    if plan["review_state"].as_str() != Some("reviewed") {
        return Err(crate::jobs::conflict("内容计划尚未审核通过，暂不生成最终媒体"));
    }
    if plan["reviewed_revision"] != plan["plan_revision"] {
        return Err(crate::jobs::conflict("内容计划已有新修订，请重新审核后再导出"));
    }
    let revision = plan["plan_revision"].as_i64().unwrap_or(1);
    let generated = outline["revisions"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|item| item["revision"].as_i64() == Some(revision));
    if !generated {
        return Err(crate::jobs::conflict("当前修订尚未生成页面"));
    }
    for page in deck["pages"].as_array().into_iter().flatten() {
        if page["review_state"].as_str() != Some(READY) {
            return Err(crate::jobs::conflict("有页面需要重新核对来源后才能导出"));
        }
        // The head export checks the evidence the rendered objects hold now;
        // a pinned revision checks the same rule against its own snapshot.
        let objects = page["objects"].as_array().cloned().unwrap_or_default();
        if !export_evidence::numbers_admissible(&objects) {
            return Err(crate::jobs::conflict("有数值没有当时核实过的来源单元格，不能作为已核验事实导出"));
        }
    }
    Ok(())
}

/// One plan page becomes one rendered outline entry. Cell numbers read their
/// current value and evidence; facts keep the version they were reviewed at.
fn materialize_plan_page(db: &Connection, deck_source_id: &str, position: i64, plan_page: &Value) -> Result<Value> {
    let mut numbers = Vec::new();
    let mut evidence = Vec::new();
    for number in plan_page["numbers"].as_array().into_iter().flatten() {
        let source_id = number["source_id"].as_str().filter(|value| !value.is_empty()).unwrap_or(deck_source_id);
        let reference = number["source_cell"].as_str().unwrap_or_default();
        let entry = evidence_entry(db, source_id, reference)?;
        let value = entry["value"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| number["value"].as_str().map(str::to_owned))
            .unwrap_or_default();
        let unit = entry["unit"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| number["unit"].as_str().map(str::to_owned))
            .unwrap_or_default();
        numbers.push(json!({
            "label": number["label"].as_str().unwrap_or("数值"),
            "value": value,
            "unit": unit,
            "source_cell": reference,
        }));
        evidence.push(entry);
    }
    Ok(json!({
        "page_id": Value::Null,
        "position": position,
        "layout": plan_page["layout"].as_str().unwrap_or("note"),
        "title": plan_page["title"],
        "bullets": plan_page["bullets"],
        "instruction": plan_page["instruction"],
        "creative": plan_page["creative"].as_bool().unwrap_or(false),
        "numbers": numbers,
        "facts": plan_page["facts"],
        "evidence": evidence,
    }))
}

/// Create a draft plan inside a new deck row. Nothing is rendered yet: the plan
/// is reviewed first, and pages are generated from the reviewed revision.
async fn create_plan(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        store::notebook(&tx, &notebook_id)?;
        let scope = notebook_scope(&tx, &notebook_id)?;
        let plan_body = if body["plan"].is_null() { body.clone() } else { body["plan"].clone() };
        let plan = content_plan::validate(&plan_body, &scope)?;
        let materials = plan_check::load_materials(&tx, &plan_check::scopes_of_plan(&plan))?;
        let plan = plan_check::validate(plan, &materials)?;
        let source_id = plan["source_ids"][0].as_str().unwrap_or_default().to_owned();
        let title = body["title"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| plan["goal"].as_str().unwrap_or("内容计划").chars().take(60).collect::<String>());
        let deck_id = insert_deck(&tx, &notebook_id, &source_id, &title)?;
        let plan = annotated_plan(plan, 1, "draft", Value::Null);
        let outline = json!({
            "version": PLAN_OUTLINE_VERSION,
            "deck_title": title,
            "plan": plan,
            "revisions": [],
            "pages": [],
        });
        save_outline(&tx, &deck_id, &outline)?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

/// Replace the plan and bump its revision. `base_revision` is optimistic
/// concurrency: a stale editor gets a 409 instead of overwriting a newer plan.
async fn edit_plan(State(state): State<AppState>, Path(deck_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let mut outline = load_outline(&tx, &deck_id)?;
        if outline["plan"].is_null() {
            return Err(ApiError::validation("这张幻灯片不是内容计划模式"));
        }
        let base = body["base_revision"].as_i64().ok_or_else(|| ApiError::validation("缺少 base_revision"))?;
        let current = outline["plan"]["plan_revision"].as_i64().unwrap_or(0);
        if base != current {
            return Err(crate::jobs::conflict("内容计划已被更新，请刷新后重试"));
        }
        let notebook_id = notebook_of(&tx, &deck_id)?;
        let scope = notebook_scope(&tx, &notebook_id)?;
        let plan = content_plan::validate(&body, &scope)?;
        let materials = plan_check::load_materials(&tx, &plan_check::scopes_of_plan(&plan))?;
        let plan = plan_check::validate(plan, &materials)?;
        outline["plan"] = annotated_plan(plan, current + 1, "draft", Value::Null);
        save_outline(&tx, &deck_id, &outline)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

/// Approve one exact plan revision. Approval names the revision the reviewer
/// saw: a window that was open when someone else saved gets a conflict instead
/// of stamping their revision. A source whose parse moved makes the review fail
/// with a conflict and records `stale` instead of silently approving it, and a
/// plan whose facts cannot be found in the pinned parse cannot be approved at
/// all.
async fn review_plan(State(state): State<AppState>, Path(deck_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let mut outline = load_outline(&tx, &deck_id)?;
        if outline["plan"].is_null() {
            return Err(ApiError::validation("这张幻灯片不是内容计划模式"));
        }
        let base = body["base_revision"]
            .as_i64()
            .ok_or_else(|| ApiError::validation("缺少 base_revision：审核必须说明用户看到的计划修订"))?;
        let revision = outline["plan"]["plan_revision"].as_i64().unwrap_or(0);
        if base != revision {
            return Err(crate::jobs::conflict("内容计划已有新修订，请刷新后重新审核"));
        }
        let notebook_id = notebook_of(&tx, &deck_id)?;
        let scope = plan_scope(&tx, &notebook_id, &outline["plan"])?;
        if content_plan::scope_moved(&outline["plan"], &scope) {
            outline["plan"]["review_state"] = json!("stale");
            save_outline(&tx, &deck_id, &outline)?;
            tx.commit()?;
            return Err(crate::jobs::conflict("来源资料版本已变化，请刷新并重新引用后再审核"));
        }
        if let Some(error) = plan_evidence_error(&tx, &outline["plan"]) {
            return Err(crate::jobs::conflict(&format!("内容计划的证据与资料不符，不能审核：{}", error.message)));
        }
        // A drafted page with no evidence stays a template until a person
        // edits and confirms it; an unfilled template never passes review.
        let placeholders = outline["plan"]["pages"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter(|(_, page)| page["placeholder"].as_bool() == Some(true))
            .map(|(index, _)| (index + 1).to_string())
            .collect::<Vec<_>>();
        if !placeholders.is_empty() {
            return Err(crate::jobs::conflict(&format!(
                "第 {} 页仍是未填写的模板；请逐页编辑并保存，补充引用或确认保留创作说明后再确认计划。",
                placeholders.join("、")
            )));
        }
        outline["plan"]["review_state"] = json!("reviewed");
        outline["plan"]["reviewed_revision"] = json!(revision);
        save_outline(&tx, &deck_id, &outline)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

/// Render the reviewed plan into pages and store that revision as a snapshot.
async fn generate_deck(State(state): State<AppState>, Path(deck_id): Path<String>) -> Result<Json<Value>> {
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let mut outline = load_outline(&tx, &deck_id)?;
        if outline["plan"].is_null() {
            return Err(ApiError::validation("这张幻灯片不是内容计划模式"));
        }
        let reviewed = outline["plan"]["review_state"].as_str() == Some("reviewed")
            && outline["plan"]["reviewed_revision"] == outline["plan"]["plan_revision"];
        if !reviewed {
            return Err(crate::jobs::conflict("内容计划尚未审核通过，暂不生成页面"));
        }
        let scope = plan_scope(&tx, &notebook_of(&tx, &deck_id)?, &outline["plan"])?;
        if content_plan::scope_moved(&outline["plan"], &scope) {
            outline["plan"]["review_state"] = json!("stale");
            save_outline(&tx, &deck_id, &outline)?;
            tx.commit()?;
            return Err(crate::jobs::conflict("来源资料版本已变化，请重新引用后再生成"));
        }
        if let Some(error) = plan_evidence_error(&tx, &outline["plan"]) {
            return Err(crate::jobs::conflict(&format!("内容计划的证据与资料不符，不能生成页面：{}", error.message)));
        }
        let revision = outline["plan"]["plan_revision"].as_i64().unwrap_or(1);
        // Re-generating an already generated revision is a read, not a new
        // render: page ids and hashes must not churn under a bound narration.
        let already = outline["revisions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| item["revision"].as_i64() == Some(revision))
            && outline["pages"].as_array().is_some_and(|pages| !pages.is_empty());
        if already {
            let deck = load_deck(&tx, &deck_id)?;
            tx.commit()?;
            return Ok(deck);
        }
        let (_, deck_source_id, deck_title) = deck_head(&tx, &deck_id)?;
        // Merge by stable page identity instead of rebuilding the deck. The
        // page ids the plan bound at its last generation are the join key: a
        // rendered edit or deletion is kept, an unrelated plan change is
        // applied, and a page edited on both sides becomes a shown conflict.
        let head_rows: Vec<(String, Option<String>, Option<String>)> = {
            let mut stmt = tx.prepare("SELECT id, content_hash, review_state FROM slide_pages WHERE deck_id=?1 ORDER BY position")?;
            stmt.query_map([&deck_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        let head_summaries = outline["pages"].as_array().cloned().unwrap_or_default();
        let mut deleted: Vec<String> = outline["deleted_pages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let latest_snapshot = outline["revisions"]
            .as_array()
            .and_then(|revisions| revisions.iter().max_by_key(|item| item["revision"].as_i64().unwrap_or(0)))
            .cloned();
        let mut plan_pages = outline["plan"]["pages"].as_array().cloned().unwrap_or_default();
        let mut output: Vec<Value> = Vec::new();
        let mut conflicts: Vec<Value> = Vec::new();
        // Park every rendered page outside the positive range so new pages can
        // be inserted before the merged order is assigned.
        tx.execute("UPDATE slide_pages SET position = position + 100000 WHERE deck_id=?1", [&deck_id])?;
        for (index, plan_page) in plan_pages.iter_mut().enumerate() {
            let Some(page_id) = plan_page["page_id"].as_str().map(str::to_owned) else {
                // A plan page that never generated: render it under a fresh id.
                let page = materialize_plan_page(&tx, &deck_source_id, index as i64 + 1, plan_page)?;
                let created = create_page(&tx, &deck_id, &deck_source_id, -(output.len() as i64) - 1, &page)?;
                plan_page["page_id"] = created["page_id"].clone();
                output.push(created);
                continue;
            };
            if deleted.iter().any(|existing| existing == &page_id) {
                // A deleted page stays deleted; a later plan edit must not revive it.
                continue;
            }
            let Some((_, head_hash, head_state)) = head_rows.iter().find(|(id, _, _)| id == &page_id) else {
                // Bound to a page that is not in the head (deleted before
                // tombstones existed): record the deletion, never resurrect it.
                deleted.push(page_id.clone());
                continue;
            };
            let head_summary = match head_summaries.iter().find(|page| page["page_id"].as_str() == Some(page_id.as_str())) {
                Some(page) if !page.is_null() => page.clone(),
                _ => {
                    let objects = object_rows(&tx, &page_id)?;
                    outline_page_from_objects(&tx, &deck_source_id, &deck_title, &page_id, index as i64 + 1, &objects)?
                }
            };
            let snapshot = latest_snapshot
                .as_ref()
                .and_then(|item| item["pages"].as_array())
                .and_then(|pages| pages.iter().find(|page| page["page_id"].as_str() == Some(page_id.as_str())));
            let plan_hash = page_sync::plan_hash(plan_page)?;
            let mut carry = |page: &mut Value| {
                page["page_id"] = json!(page_id);
                page["content_hash"] = json!(head_hash);
                page["review_state"] = json!(head_state);
                page["plan_hash"] = json!(plan_hash.as_str());
            };
            match snapshot {
                None => {
                    // No recorded baseline: keep the head, so no local work is
                    // overwritten on a guess. Recording the fingerprint now lets
                    // later plan edits be detected exactly.
                    let mut page = head_summary;
                    carry(&mut page);
                    output.push(page);
                }
                Some(snapshot) => {
                    let plan_moved = page_sync::plan_drifted(plan_page, snapshot);
                    let local_moved = page_sync::locally_changed(head_hash.as_deref(), snapshot);
                    if plan_moved && local_moved {
                        conflicts.push(page_sync::conflict_note(index as i64 + 1, plan_page, &head_summary));
                    } else if plan_moved {
                        // Only the plan moved: overwrite this page in place, the
                        // identity and the narration binding stay.
                        let page = materialize_plan_page(&tx, &deck_source_id, index as i64 + 1, plan_page)?;
                        let (hash, state) = write_page(&tx, &deck_source_id, &page_id, &page)?;
                        let mut stored = page;
                        stored["page_id"] = json!(page_id);
                        stored["content_hash"] = json!(hash);
                        stored["review_state"] = json!(state);
                        stored["plan_hash"] = json!(plan_hash);
                        output.push(stored);
                    } else {
                        // The plan did not move: whatever the person edited on
                        // the rendered page stays.
                        let mut page = head_summary;
                        carry(&mut page);
                        output.push(page);
                    }
                }
            }
        }
        if !conflicts.is_empty() {
            let notes = conflicts
                .iter()
                .map(|conflict| {
                    format!(
                        "第 {} 页（计划“{}” / 本地“{}”）",
                        conflict["position"].as_i64().unwrap_or(0),
                        conflict["plan_title"].as_str().unwrap_or_default(),
                        conflict["local_title"].as_str().unwrap_or_default(),
                    )
                })
                .collect::<Vec<_>>()
                .join("；");
            return Err(crate::jobs::conflict(&format!(
                "有 {} 页被计划与本地同时修改，未生成任何页面：{}。请先核对差异：把计划改回原样可以保留本地修改，或手动恢复被删的页面后再生成。",
                conflicts.len(),
                notes,
            )));
        }
        if output.is_empty() {
            return Err(ApiError::validation("所有页面都已被删除；请先恢复至少一页再生成"));
        }
        // Rendered pages the current plan no longer binds (a client dropped the
        // binding, or the plan list shrank) are carried over unchanged instead
        // of deleted: a generate must never remove a page by omission.
        for (page_id, head_hash, head_state) in &head_rows {
            if output.iter().any(|page| page["page_id"].as_str() == Some(page_id.as_str())) {
                continue;
            }
            if deleted.iter().any(|existing| existing == page_id) {
                continue;
            }
            let summary = match head_summaries.iter().find(|page| page["page_id"].as_str() == Some(page_id.as_str())) {
                Some(page) if !page.is_null() => page.clone(),
                _ => {
                    let objects = object_rows(&tx, page_id)?;
                    outline_page_from_objects(&tx, &deck_source_id, &deck_title, page_id, 0, &objects)?
                }
            };
            let mut page = summary;
            page["page_id"] = json!(page_id);
            page["content_hash"] = json!(head_hash);
            page["review_state"] = json!(head_state);
            output.push(page);
        }
        outline["plan"]["pages"] = json!(plan_pages);
        outline["deleted_pages"] = json!(deleted);
        outline["pages"] = json!(output);
        let order = outline["pages"]
            .as_array()
            .map(|pages| pages.iter().filter_map(|page| page["page_id"].as_str().map(str::to_owned)).collect::<Vec<_>>())
            .unwrap_or_default();
        apply_page_order(&tx, &deck_id, &mut outline, &order)?;
        let mut revisions = outline["revisions"].as_array().cloned().unwrap_or_default();
        revisions.retain(|item| item["revision"].as_i64() != Some(revision));
        revisions.push(json!({"revision": revision, "saved_at": now(), "pages": outline["pages"].clone()}));
        if revisions.len() > 20 {
            let excess = revisions.len() - 20;
            revisions.drain(0..excess);
        }
        outline["revisions"] = json!(revisions);
        save_outline(&tx, &deck_id, &outline)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

/// Reorder pages without touching their identity or content hashes. Narration
/// binds to `page_id`, so the story keeps following the same page.
async fn reorder_pages(State(state): State<AppState>, Path(deck_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let order = body["order"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>())
        .ok_or_else(|| ApiError::validation("order 必须是页 ID 列表"))?;
    let deck = state.db(move |db| {
        let tx = db.transaction()?;
        let current = page_rows(&tx, &deck_id)?;
        let mut wanted = order.clone();
        wanted.sort();
        wanted.dedup();
        let mut existing = current.iter().map(|(page_id, _)| page_id.clone()).collect::<Vec<_>>();
        existing.sort();
        if wanted != existing {
            return Err(ApiError::validation("order 必须正好包含当前全部页面且不重复"));
        }
        tx.execute("UPDATE slide_pages SET position=-position WHERE deck_id=?1", [&deck_id])?;
        for (index, page_id) in order.iter().enumerate() {
            tx.execute(
                "UPDATE slide_pages SET position=?1 WHERE id=?2 AND deck_id=?3",
                params![index as i64 + 1, page_id, deck_id],
            )?;
        }
        let mut outline = load_outline(&tx, &deck_id)?;
        // The plan view must move with the rendered pages, or page N of the
        // plan would point at the page that used to sit at position N. Plan
        // pages carry the page id they generated; a plan written before that
        // binding existed can only be reordered positionally, which is valid
        // while the two lists were never moved apart.
        let current_order = current.iter().map(|(page_id, _)| page_id.as_str()).collect::<Vec<_>>();
        if let Some(plan_pages) = outline["plan"]["pages"].as_array_mut() {
            for (index, page) in plan_pages.iter_mut().enumerate() {
                if page["page_id"].is_null() && current_order.get(index).is_some() {
                    page["page_id"] = json!(current_order[index]);
                }
            }
            plan_pages.sort_by_key(|page| {
                order
                    .iter()
                    .position(|page_id| page["page_id"].as_str() == Some(page_id.as_str()))
                    .unwrap_or(usize::MAX)
            });
            for (index, page) in plan_pages.iter_mut().enumerate() {
                page["position"] = json!(index as i64 + 1);
            }
        }
        if let Some(pages) = outline["pages"].as_array_mut() {
            pages.sort_by_key(|page| {
                order
                    .iter()
                    .position(|page_id| Some(page_id.as_str()) == page["page_id"].as_str())
                    .unwrap_or(usize::MAX)
            });
            for (index, page) in pages.iter_mut().enumerate() {
                page["position"] = json!(index as i64 + 1);
            }
        }
        save_outline(&tx, &deck_id, &outline)?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

fn write_pptx(deck: &Value) -> Result<Vec<u8>> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let pages = deck["pages"].as_array().cloned().unwrap_or_default();
    let mut files = vec![
        ("[Content_Types].xml".into(), content_types(pages.len())),
        ("_rels/.rels".into(), root_rels()),
        ("ppt/presentation.xml".into(), presentation_xml(pages.len())),
        ("ppt/_rels/presentation.xml.rels".into(), presentation_rels(pages.len())),
    ];
    for (index, page) in pages.iter().enumerate() {
        files.push((format!("ppt/slides/slide{}.xml", index + 1), slide_xml(page)));
    }
    for (name, body) in files {
        zip.start_file(name, options).map_err(|_| ApiError::internal("无法写入幻灯片文件"))?;
        zip.write_all(body.as_bytes()).map_err(|_| ApiError::internal("无法写入幻灯片文件"))?;
    }
    Ok(zip.finish().map_err(|_| ApiError::internal("无法完成幻灯片文件"))?.into_inner())
}

fn content_types(pages: usize) -> String {
    let overrides = (1..=pages).map(|n| format!(r#"<Override PartName="/ppt/slides/slide{n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>"#)).collect::<String>();
    format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>{overrides}</Types>"#)
}

fn root_rels() -> String {
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>"#.into()
}

fn presentation_xml(pages: usize) -> String {
    let ids = (1..=pages).map(|n| format!(r#"<p:sldId id="{}" r:id="rId{n}"/>"#, 255 + n)).collect::<String>();
    format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst>{ids}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>"#)
}

fn presentation_rels(pages: usize) -> String {
    let rels = (1..=pages).map(|n| format!(r#"<Relationship Id="rId{n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{n}.xml"/>"#)).collect::<String>();
    format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{rels}</Relationships>"#)
}

const SLIDE_WIDTH_EMU: i64 = 12_192_000;
const SLIDE_HEIGHT_EMU: i64 = 6_858_000;
const SLIDE_MARGIN_EMU: i64 = 400_000;

/// A rough rendered box for one shape. Text is not measured; the per-character
/// advances are deliberately generous for CJK and long lines, because a shape
/// that leaves the slide or overlaps its neighbour is worse than a loose fit.
struct SlideBox {
    x: i64,
    y: i64,
    cx: i64,
    cy: i64,
}

fn estimated_lines(text: &str, width: i64, ascii: i64, cjk: i64) -> i64 {
    let mut lines = 1;
    let mut used = 0;
    for ch in text.chars() {
        let advance = if ch.is_ascii() { ascii } else { cjk };
        if used + advance > width && used > 0 {
            lines += 1;
            used = 0;
        }
        used += advance;
    }
    lines
}

/// Stack the shapes top to bottom with a height derived from the text. A stack
/// taller than the slide is scaled down uniformly: order and non-overlap are
/// preserved, and nothing leaves the 16:9 canvas.
fn layout_boxes(page: &Value) -> Vec<SlideBox> {
    let width = SLIDE_WIDTH_EMU - 2 * SLIDE_MARGIN_EMU;
    let top = 260_000;
    let bottom = SLIDE_HEIGHT_EMU - SLIDE_MARGIN_EMU;
    let objects = page["objects"].as_array().cloned().unwrap_or_default();
    let mut boxes = Vec::with_capacity(objects.len());
    let mut y = top;
    for object in &objects {
        let kind = object["kind"].as_str().unwrap_or("object");
        let text = object["text"].as_str().unwrap_or_default();
        let (ascii, cjk, line_height) = match kind {
            "title" => (150_000, 300_000, 480_000),
            "chart" => (260_000, 520_000, 760_000),
            _ => (96_000, 192_000, 340_000),
        };
        let lines = estimated_lines(text, width, ascii, cjk).min(6);
        let height = lines * line_height + 100_000;
        boxes.push(SlideBox { x: SLIDE_MARGIN_EMU, y, cx: width, cy: height });
        y += height;
    }
    let needed = y - top;
    let available = bottom - top;
    if needed > available && needed > 0 {
        for item in boxes.iter_mut() {
            item.y = top + (item.y - top) * available / needed;
            item.cy = (item.cy * available / needed).max(80_000);
        }
    }
    boxes
}

fn slide_xml(page: &Value) -> String {
    let boxes = layout_boxes(page);
    let mut shapes = String::new();
    for (index, (placement, object)) in boxes.iter().zip(page["objects"].as_array().into_iter().flatten()).enumerate() {
        let name = format!("{}:{}", object["kind"].as_str().unwrap_or("object"), object["id"].as_str().unwrap_or_default());
        let text = xml_escape(object["text"].as_str().unwrap_or_default());
        shapes.push_str(&format!(
            r#"<p:sp><p:nvSpPr><p:cNvPr id="{}" name="{}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="{}" y="{}"/><a:ext cx="{}" cy="{}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"#,
            index + 2,
            xml_escape(&name),
            placement.x,
            placement.y,
            placement.cx,
            placement.cy,
        ));
    }
    format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{shapes}</p:spTree></p:cSld></p:sld>"#)
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cell(sheet: &str, coordinate: &str, raw: &str, unit: Option<&str>) -> store::ImportedCell {
        store::ImportedCell {
            sheet: sheet.into(),
            coordinate: coordinate.into(),
            raw: raw.into(),
            unit: unit.map(str::to_owned),
            missing: false,
        }
    }

    fn stored_page(db: &Connection, page_id: &str) -> (Option<String>, String) {
        db.query_row(
            "SELECT content_hash, COALESCE(review_state,'') FROM slide_pages WHERE id=?1",
            [page_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
    }

    /// One deck with a stored outline, built from a single measured cell.
    fn fixture() -> (Connection, String, String, Vec<String>) {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "幻灯片", "").unwrap()["id"].as_str().unwrap().to_owned();
        let (source, _) = store::insert_library_source_with_identity(
            &db,
            Some(&notebook),
            "浓度比较",
            "document",
            vec![store::Page { page: None, text: "浓度比较\n42 mM".into() }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        let source_id = source["id"].as_str().unwrap().to_owned();
        store::replace_source_cells(&db, &source_id, &[cell("测量", "B1", "42 mM", Some("mM"))]).unwrap();
        let evidence = evidence_entry(&db, &source_id, "测量!B1").unwrap();
        let deck_id = insert_deck(&db, &notebook, &source_id, "浓度比较").unwrap();
        let mut stored = Vec::new();
        for (index, page) in outline_pages("浓度比较", "测量!B1", "42", "mM", evidence).into_iter().enumerate() {
            stored.push(create_page(&db, &deck_id, &source_id, index as i64 + 1, &page).unwrap());
        }
        let pages = stored.iter().map(|page| page["page_id"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        save_outline(&db, &deck_id, &json!({"version": OUTLINE_VERSION, "deck_title": "浓度比较", "pages": stored})).unwrap();
        (db, source_id, deck_id, pages)
    }

    #[test]
    fn editing_one_page_leaves_every_other_page_hash_byte_identical() {
        let (db, source_id, deck_id, pages) = fixture();
        let (first, _) = stored_page(&db, &pages[0]);
        let (second, _) = stored_page(&db, &pages[1]);
        let first = first.unwrap();
        let second = second.unwrap();
        assert_eq!(first.len(), 64, "a page hash is a sha256 digest");
        assert_ne!(first, second, "two different pages do not share a hash");

        let mut outline = load_outline(&db, &deck_id).unwrap();
        {
            let page = outline_page_mut(&mut outline, &pages[0]).unwrap();
            page["title"] = json!("浓度比较 B");
            page["bullets"] = json!(["补一条要点"]);
            page["instruction"] = json!("这一页只写结论");
            write_page(&db, &source_id, &pages[0], page).unwrap();
        }
        save_outline(&db, &deck_id, &outline).unwrap();

        let (edited, _) = stored_page(&db, &pages[0]);
        let (untouched, _) = stored_page(&db, &pages[1]);
        assert_ne!(edited.unwrap(), first, "the edited page gets its new hash");
        assert_eq!(untouched.unwrap(), second, "the other page's hash is byte identical");
        let deck = load_deck(&db, &deck_id).unwrap();
        assert_eq!(deck["pages"][1]["objects"][1]["text"], NOTE_TEXT);
    }

    #[test]
    fn the_number_the_unit_and_the_citation_stay_separate_objects() {
        let (db, source_id, deck_id, pages) = fixture();
        let deck = load_deck(&db, &deck_id).unwrap();
        let page = &deck["pages"][0];
        let kinds = page["objects"].as_array().unwrap().iter().map(|object| object["kind"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(kinds, ["title", "chart", "unit", "citation"]);
        assert_eq!(page["objects"][1]["text"], "42");
        assert_eq!(page["objects"][1]["value"], "42");
        assert_eq!(page["objects"][2]["text"], "mM");
        assert_eq!(page["objects"][3]["text"], "测量!B1");
        // Every object that carries a number names the cell and the parse it came from.
        let version: Option<String> = db
            .query_row("SELECT version_id FROM sources WHERE id=?1", [&source_id], |row| row.get(0))
            .unwrap();
        assert!(version.as_deref().is_some_and(|id| id.len() == 36), "a parse version is recorded");
        for index in [1usize, 2, 3] {
            assert_eq!(page["objects"][index]["evidence"]["source_cell"], "测量!B1");
            assert_eq!(page["objects"][index]["evidence"]["raw"], "42 mM");
            assert_eq!(page["objects"][index]["evidence"]["version_id"].as_str(), version.as_deref());
        }
        assert_eq!(page["outline"]["numbers"][0]["unit"], "mM");
        assert_eq!(deck["outline"]["pages"][0]["title"], "浓度比较");
        assert_eq!(deck["outline"]["pages"][1]["bullets"][0], NOTE_TEXT);
        assert_eq!(pages.len(), 2);
    }

    #[test]
    fn a_reprocessed_table_flags_the_page_and_reports_old_to_new() {
        let (db, source_id, deck_id, pages) = fixture();
        let before = stored_page(&db, &pages[0]).0;
        assert_eq!(stored_page(&db, &pages[0]).1, READY);
        store::replace_source_cells(&db, &source_id, &[cell("测量", "B1", "99 mM", Some("mM"))]).unwrap();
        assert_eq!(stored_page(&db, &pages[0]).1, NEEDS_REVIEW, "the page whose number moved is flagged");
        assert_eq!(stored_page(&db, &pages[1]).1, READY, "the page that rests on no cell stays ready");
        let deck = load_deck(&db, &deck_id).unwrap();
        assert_eq!(deck["pages"][0]["review_state"], NEEDS_REVIEW);
        assert_eq!(deck["pages"][0]["review"]["reason"], "source_value_changed");
        assert_eq!(
            deck["pages"][0]["review"]["differences"][0],
            json!({"field": "raw", "old": "42 mM", "new": "99 mM"}),
        );
        // The page is not rewritten behind the user's back.
        assert_eq!(deck["pages"][0]["objects"][1]["text"], "42");
        assert_eq!(deck["pages"][0]["objects"][2]["text"], "mM");
        // Flagging is a comparison, not a rewrite: the page's own fingerprint
        // stays until the user adopts the new value below.
        assert_eq!(stored_page(&db, &pages[0]).0, before, "flagging alone must not move the page's content hash");

        // Re-reading the page from the table is the only way back to ready.
        let mut outline = load_outline(&db, &deck_id).unwrap();
        {
            let page = outline_page_mut(&mut outline, &pages[0]).unwrap();
            adopt_current_value(&db, &source_id, page).unwrap();
            write_page(&db, &source_id, &pages[0], page).unwrap();
        }
        save_outline(&db, &deck_id, &outline).unwrap();
        assert_ne!(stored_page(&db, &pages[0]).0, before, "adopting the new value moves the page's hash");
        assert_eq!(stored_page(&db, &pages[0]).1, READY);
        let deck = load_deck(&db, &deck_id).unwrap();
        assert_eq!(deck["pages"][0]["objects"][1]["text"], "99");
        assert_eq!(deck["pages"][0]["objects"][1]["value"], "99");
        assert_eq!(deck["pages"][0]["review"], Value::Null);
        assert_eq!(stored_page(&db, &pages[1]).1, READY, "the other page is still untouched");
    }

    #[test]
    fn a_gone_cell_flags_the_page_and_its_objects_stay_editable() {
        let (db, source_id, deck_id, pages) = fixture();
        store::replace_source_cells(&db, &source_id, &[cell("测量", "B2", "7 mM", Some("mM"))]).unwrap();
        let deck = load_deck(&db, &deck_id).unwrap();
        assert_eq!(deck["pages"][0]["review_state"], NEEDS_REVIEW);
        assert_eq!(deck["pages"][0]["review"]["reason"], "source_cell_missing");
        assert_eq!(
            deck["pages"][0]["review"]["differences"][0],
            json!({"field": "source_cell", "old": "测量!B1", "new": Value::Null}),
        );
        assert_eq!(deck["pages"][0]["objects"][1]["text"], "42", "the object keeps the number the page was built with");

        // Editing the flagged page still works and does not pretend the source was checked.
        let mut outline = load_outline(&db, &deck_id).unwrap();
        {
            let page = outline_page_mut(&mut outline, &pages[0]).unwrap();
            page["numbers"][0]["unit"] = json!("µM");
            write_page(&db, &source_id, &pages[0], page).unwrap();
        }
        save_outline(&db, &deck_id, &outline).unwrap();
        let deck = load_deck(&db, &deck_id).unwrap();
        assert_eq!(deck["pages"][0]["objects"][2]["text"], "µM");
        assert_eq!(deck["pages"][0]["objects"][1]["text"], "42");
        assert_eq!(deck["pages"][0]["review_state"], NEEDS_REVIEW, "an edit is not a source check");
        // Asking for the current value fails while the cell is gone, instead of inventing one.
        let mut outline = load_outline(&db, &deck_id).unwrap();
        let page = outline_page_mut(&mut outline, &pages[0]).unwrap();
        assert!(adopt_current_value(&db, &source_id, page).is_err());
    }

    #[test]
    fn deleting_a_page_closes_the_position_gap() {
        let (db, source_id, deck_id, pages) = fixture();
        let mut outline = load_outline(&db, &deck_id).unwrap();
        for (index, page) in outline_pages("浓度比较", "测量!B1", "42", "mM", evidence_entry(&db, &source_id, "测量!B1").unwrap())
            .into_iter()
            .enumerate()
        {
            let mut page = page;
            page["position"] = json!(index as i64 + 3);
            let stored = create_page(&db, &deck_id, &source_id, index as i64 + 3, &page).unwrap();
            outline["pages"].as_array_mut().unwrap().push(stored);
        }
        save_outline(&db, &deck_id, &outline).unwrap();
        assert_eq!(page_rows(&db, &deck_id).unwrap().len(), 4);

        remove_page(&db, &deck_id, &pages[0]).unwrap();
        let positions = page_rows(&db, &deck_id).unwrap().iter().map(|(_, position)| *position).collect::<Vec<_>>();
        assert_eq!(positions, vec![1, 2, 3], "the gap is closed and UNIQUE(deck_id, position) still holds");
        let outline = load_outline(&db, &deck_id).unwrap();
        let drafted = outline["pages"].as_array().unwrap();
        assert_eq!(drafted.len(), 3, "the outline drops the deleted page too");
        assert!(drafted.iter().all(|page| page["page_id"].as_str() != Some(pages[0].as_str())));
        assert_eq!(drafted.iter().map(|page| page["position"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 3]);
    }

    #[test]
    fn the_outline_migration_backfills_an_older_deck() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "幻灯片", "").unwrap()["id"].as_str().unwrap().to_owned();
        let (source, _) = store::insert_library_source_with_identity(
            &db,
            Some(&notebook),
            "浓度比较",
            "document",
            vec![store::Page { page: None, text: "浓度比较\n42 mM".into() }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        let source_id = source["id"].as_str().unwrap().to_owned();
        store::replace_source_cells(&db, &source_id, &[cell("测量", "B1", "42 mM", Some("mM"))]).unwrap();
        // A deck in the v42 shape: no outline, no hash, no evidence. The unit was
        // edited by hand, which the backfill has to keep.
        let deck_id = crate::id();
        db.execute(
            "INSERT INTO slide_decks(id,notebook_id,source_id,title,created_at,updated_at) VALUES(?1,?2,?3,'浓度比较','t','t')",
            params![deck_id, notebook, source_id],
        ).unwrap();
        let page_id = crate::id();
        db.execute("INSERT INTO slide_pages(id,deck_id,position) VALUES(?1,?2,1)", params![page_id, deck_id]).unwrap();
        let legacy = [
            ("title", "浓度比较", None, None),
            ("chart", "42", Some("42"), Some("测量!B1")),
            ("unit", "mmol/L", None, Some("测量!B1")),
            ("citation", "测量!B1", None, Some("测量!B1")),
        ];
        for (kind, text, value, citation) in legacy {
            db.execute(
                "INSERT INTO slide_objects(id,page_id,kind,text,value,citation,box_width) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![crate::id(), page_id, kind, text, value, citation, UNIT_BOX_EMU],
            ).unwrap();
        }
        migrate_outline(&db).unwrap();

        let (hash, state) = stored_page(&db, &page_id);
        assert_eq!(hash.unwrap().len(), 64);
        assert_eq!(state, READY);
        let deck = load_deck(&db, &deck_id).unwrap();
        assert_eq!(deck["pages"][0]["objects"][2]["text"], "mmol/L", "the hand edited unit survives the backfill");
        assert_eq!(deck["pages"][0]["objects"][1]["evidence"]["source_cell"], "测量!B1");
        assert_eq!(deck["pages"][0]["objects"][1]["evidence"]["raw"], "42 mM");
        assert!(deck["pages"][0]["objects"][1]["evidence"]["version_id"].as_str().is_some());
        assert_eq!(deck["pages"][0]["outline"]["numbers"][0]["unit"], "mmol/L");
        assert_eq!(deck["outline"]["pages"].as_array().unwrap().len(), 1);

        // From the migration on, a changed number flags the page.
        store::replace_source_cells(&db, &source_id, &[cell("测量", "B1", "99 mM", Some("mM"))]).unwrap();
        assert_eq!(stored_page(&db, &page_id).1, NEEDS_REVIEW);
        let version: i64 = db.query_row("SELECT version FROM schema_meta", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 43);
    }
}
