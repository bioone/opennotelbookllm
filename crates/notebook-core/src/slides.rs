//! One editable slide deck generated from a measured table cell.
//! The number, unit and citation are separate objects, so changing the unit
//! text cannot rewrite the value or the other page.
use crate::{ApiError, AppState, Result, id, now, required, store};
use axum::{Json, Router, extract::{Path, State}, routing::{get, post}};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::io::{Cursor, Write};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const UNIT_BOX_EMU: i64 = 18_000 * 16;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/slides", post(create_deck))
        .route("/api/slides/{id}", get(deck_detail))
        .route("/api/slides/{deck_id}/objects/{object_id}", axum::routing::patch(edit_object))
        .route("/api/slides/{id}/pptx", get(export_pptx))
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

fn text_width(text: &str) -> i64 {
    text.chars().map(|ch| if ch.is_ascii() { 9_000 } else { 18_000 }).sum()
}

fn number_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let end = trimmed.find(|ch: char| !(ch.is_ascii_digit() || matches!(ch, '.' | '+' | '-'))).unwrap_or(trimmed.len());
    let number = trimmed[..end].trim_matches(|ch| matches!(ch, '+' | '-'));
    if number.chars().any(|ch| ch.is_ascii_digit()) { Some(trimmed[..end].trim().to_owned()) } else { None }
}

pub(crate) fn load_deck(db: &Connection, deck_id: &str) -> Result<Value> {
    let (notebook_id, source_id, title): (String, String, String) = db.query_row(
        "SELECT notebook_id, source_id, title FROM slide_decks WHERE id=?1",
        [deck_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("幻灯片"))?;
    let mut pages_stmt = db.prepare("SELECT id, position FROM slide_pages WHERE deck_id=?1 ORDER BY position")?;
    let page_rows = pages_stmt.query_map([deck_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(pages_stmt);
    let mut pages = Vec::new();
    for (page_id, position) in page_rows {
        let mut objects_stmt = db.prepare("SELECT id, kind, text, value, citation FROM slide_objects WHERE page_id=?1 ORDER BY rowid")?;
        let objects = objects_stmt.query_map([&page_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "kind": row.get::<_, String>(1)?,
                "text": row.get::<_, String>(2)?,
                "value": row.get::<_, Option<String>>(3)?,
                "citation": row.get::<_, Option<String>>(4)?,
            }))
        })?.collect::<std::result::Result<Vec<_>, _>>()?;
        pages.push(json!({ "id": page_id, "position": position, "objects": objects }));
    }
    Ok(json!({ "id": deck_id, "notebook_id": notebook_id, "source_id": source_id, "title": title, "pages": pages }))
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
        let deck_id = id();
        let ts = now();
        tx.execute(
            "INSERT INTO slide_decks(id, notebook_id, source_id, title, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
            params![deck_id, notebook_id, source_id, title, ts],
        )?;
        insert_page(&tx, &deck_id, 1, &[
            ("title", &title, None, None),
            ("chart", &value, Some(value.as_str()), Some(citation.as_str())),
            ("unit", &unit, None, Some(citation.as_str())),
            ("citation", &citation, None, Some(citation.as_str())),
        ])?;
        insert_page(&tx, &deck_id, 2, &[("note", "这页只保留备注，不随单位修改。", None, None)])?;
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

fn insert_page(db: &Connection, deck_id: &str, position: i64, objects: &[(&str, &str, Option<&str>, Option<&str>)]) -> Result<()> {
    let page_id = id();
    db.execute("INSERT INTO slide_pages(id, deck_id, position) VALUES(?1,?2,?3)", params![page_id, deck_id, position])?;
    for (kind, text, value, citation) in objects {
        db.execute(
            "INSERT INTO slide_objects(id, page_id, kind, text, value, citation, box_width) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![id(), page_id, kind, text, value, citation, UNIT_BOX_EMU],
        )?;
    }
    Ok(())
}

async fn deck_detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| load_deck(db, &id)).await?))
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
        tx.execute("UPDATE slide_objects SET text=?1 WHERE id=?2", params![text, object_id])?;
        tx.execute("UPDATE slide_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let unchanged: i64 = tx.query_row(
            "SELECT COUNT(*) FROM slide_objects WHERE page_id<>?1 AND text='这页只保留备注，不随单位修改。'",
            [&page_id],
            |row| row.get(0),
        )?;
        if unchanged != 1 {
            return Err(ApiError::internal("修改单位时另一页被改动"));
        }
        let deck = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(deck)
    }).await?;
    Ok(Json(deck))
}

async fn export_pptx(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let deck = state.db(move |db| load_deck(db, &id)).await?;
    let bytes = write_pptx(&deck)?;
    Ok(Json(json!({
        "filename": format!("{}.pptx", deck["title"].as_str().unwrap_or("slides")),
        "media_type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "base64": BASE64.encode(bytes),
    })))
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

fn slide_xml(page: &Value) -> String {
    let mut shapes = String::new();
    for (index, object) in page["objects"].as_array().into_iter().flatten().enumerate() {
        let name = format!("{}:{}", object["kind"].as_str().unwrap_or("object"), object["id"].as_str().unwrap_or_default());
        let text = xml_escape(object["text"].as_str().unwrap_or_default());
        let y = (index as i64) * 700_000;
        shapes.push_str(&format!(
            r#"<p:sp><p:nvSpPr><p:cNvPr id="{}" name="{}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="400000" y="{y}"/><a:ext cx="{UNIT_BOX_EMU}" cy="500000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"#,
            index + 2,
            xml_escape(&name),
        ));
    }
    format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{shapes}</p:spTree></p:cSld></p:sld>"#)
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}
