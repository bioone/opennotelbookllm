//! Block level structure of a PDF text layer: it lands with the glyph boxes it
//! is derived from, it survives the v26 upgrade of a workspace that already has
//! boxes, and it never outlives the geometry or the source it belongs to.
use open_notebook_core::store;
use rusqlite::Connection;
use serde_json::{Value, json};

/// The same two column page the JavaScript end-to-end test draws: a full-width
/// title, two columns and a full-width summary under them.
fn two_column_geometry(rotate: i64) -> Value {
    let item = |text: &str, x: f64, y: f64, width: f64, height: f64| {
        json!({"text": text, "x": x, "y": y, "width": width, "height": height})
    };
    json!({
        "rotate": rotate,
        "width": 612.0,
        "height": 792.0,
        "items": [
            item("TWO COLUMN STUDY OF BLOCK READING ORDER", 72.0, 720.0, 464.0, 18.0),
            item("Left column first line.", 72.0, 660.0, 132.0, 12.0),
            item("Left column second line.", 72.0, 640.0, 142.0, 12.0),
            item("Right column first line.", 400.0, 660.0, 140.0, 12.0),
            item("Right column second line.", 400.0, 640.0, 150.0, 12.0),
            item("SUMMARY: both columns end with one shared paragraph line.", 72.0, 560.0, 366.0, 12.0),
        ]
    })
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    db
}

fn version(db: &Connection) -> i64 {
    db.query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
        .unwrap()
}

fn insert_pdf(db: &mut Connection) -> String {
    let notebook = store::create_notebook(db, "块结构", "").unwrap();
    let pages = vec![store::Page {
        page: Some(1),
        text: "TWO COLUMN STUDY OF BLOCK READING ORDER".to_owned(),
    }];
    store::insert_source(
        db,
        notebook["id"].as_str().unwrap(),
        "论文.pdf",
        "pdf",
        pages,
        None,
    )
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn blocks_land_with_the_glyph_boxes_they_come_from() {
    let mut db = database();
    assert_eq!(version(&db), 50);
    let source = insert_pdf(&mut db);
    assert!(store::doc_blocks(&db, &source).unwrap().is_empty());

    store::replace_page_geometry(&db, &source, &[(1, two_column_geometry(0))]).unwrap();

    let blocks = store::doc_blocks(&db, &source).unwrap();
    assert_eq!(
        blocks
            .iter()
            .map(|block| block["text"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "TWO COLUMN STUDY OF BLOCK READING ORDER",
            "Left column first line. Left column second line.",
            "Right column first line. Right column second line.",
            "SUMMARY: both columns end with one shared paragraph line.",
        ],
        "the reading order has to be band by band, not half by half"
    );
    assert_eq!(
        blocks
            .iter()
            .map(|block| block["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["title", "paragraph", "paragraph", "paragraph"]
    );
    assert_eq!(
        blocks
            .iter()
            .map(|block| (block["page"].as_i64(), block["ordinal"].as_i64()))
            .collect::<Vec<_>>(),
        vec![(Some(1), Some(0)), (Some(1), Some(1)), (Some(1), Some(2)), (Some(1), Some(3))]
    );
    assert_eq!(
        blocks
            .iter()
            .map(|block| (block["column"].as_i64(), block["column_index"].as_i64()))
            .collect::<Vec<_>>(),
        vec![
            (Some(0), Some(-1)),
            (Some(1), Some(0)),
            (Some(1), Some(1)),
            (Some(0), Some(-1))
        ]
    );
    for block in &blocks {
        assert_eq!(block["quality"], "text_layer");
        assert_eq!(block["line_count"], if block["ordinal"] == 0 { 1 } else if block["ordinal"] == 3 { 1 } else { 2 });
        for key in ["x", "y", "width", "height"] {
            let value = block[key].as_f64().unwrap();
            assert!(value > 0.0 && value < 1.0, "{key} is not normalized: {value}");
        }
        assert!(block["version_id"].as_str().is_some(), "a block names the parse it came from");
    }
    assert!(blocks[3]["y"].as_f64().unwrap() > blocks[2]["y"].as_f64().unwrap());
}

#[test]
fn an_upgraded_workspace_rebuilds_blocks_from_its_stored_boxes() {
    let mut db = database();
    let source = insert_pdf(&mut db);
    store::replace_page_geometry(&db, &source, &[(1, two_column_geometry(0))]).unwrap();
    let before = store::doc_blocks(&db, &source).unwrap();
    assert_eq!(before.len(), 4);

    // A workspace written before v26 has the boxes but not the blocks.
    db.execute_batch(
        "DROP TABLE doc_blocks;
         ALTER TABLE note_origins DROP COLUMN saved_body_hash;
         UPDATE schema_meta SET version=25;",
    )
        .unwrap();
    store::initialize(&db).unwrap();
    assert_eq!(version(&db), 50);
    // Row ids are new, everything a reader can see has to match.
    let derived = store::doc_blocks(&db, &source).unwrap();
    assert_eq!(derived.len(), before.len());
    for (after, original) in derived.iter().zip(&before) {
        for key in [
            "page", "ordinal", "kind", "text", "quality", "line_count", "column",
            "column_index", "x", "y", "width", "height", "version_id",
        ] {
            assert_eq!(after[key], original[key], "the upgrade changed {key}");
        }
    }
    // Restarting again is a no-op, not a second copy.
    store::initialize(&db).unwrap();
    assert_eq!(store::doc_blocks(&db, &source).unwrap().len(), 4);
}

#[test]
fn blocks_are_replaced_with_the_geometry_and_never_outlive_the_source() {
    let mut db = database();
    let source = insert_pdf(&mut db);
    store::replace_page_geometry(&db, &source, &[(1, two_column_geometry(0))]).unwrap();
    assert_eq!(store::doc_blocks(&db, &source).unwrap().len(), 4);

    // A page whose text layer carries no boxes: the old blocks must not stay.
    store::replace_page_geometry(
        &db,
        &source,
        &[(1, json!({"rotate": 0, "width": 612.0, "height": 792.0, "items": []}))],
    )
    .unwrap();
    assert!(store::doc_blocks(&db, &source).unwrap().is_empty());
    assert_eq!(store::rebuild_doc_blocks(&db, &source).unwrap(), 0);

    // Storing a rotated page stores it in the visible frame.
    store::replace_page_geometry(&db, &source, &[(1, two_column_geometry(90))]).unwrap();
    let rotated = store::doc_blocks(&db, &source).unwrap();
    assert!(!rotated.is_empty());

    db.execute("DELETE FROM sources WHERE id=?1", [&source]).unwrap();
    let remaining: i64 = db
        .query_row("SELECT count(*) FROM doc_blocks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(remaining, 0, "blocks belong to a source and must go with it");
    assert!(db
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .query_map([], |_| Ok(()))
        .unwrap()
        .next()
        .is_none());
}

#[test]
fn a_source_without_a_text_layer_says_it_has_no_blocks() {
    let mut db = database();
    let notebook = store::create_notebook(&db, "纯文本", "").unwrap();
    let source = store::insert_source(
        &mut db,
        notebook["id"].as_str().unwrap(),
        "笔记.txt",
        "text",
        vec![store::Page {
            page: None,
            text: "没有任何页内坐标。".to_owned(),
        }],
        None,
    )
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(store::doc_blocks(&db, &source).unwrap().is_empty());
    assert_eq!(store::rebuild_doc_blocks(&db, &source).unwrap(), 0);
    // Geometry for a page whose numbers are unusable is skipped, not guessed at.
    store::replace_page_geometry(&db, &source, &[(1, json!({"width": 0.0, "height": 0.0}))])
        .unwrap();
    assert!(store::doc_blocks(&db, &source).unwrap().is_empty());
}
