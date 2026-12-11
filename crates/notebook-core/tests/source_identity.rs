//! T03-A / A05. A v10 workspace identifies PDF sources by their parsed page
//! text, so two files with the same caption and different figures collapsed
//! into one. v11 splits that into a UNIQUE identity_key plus a public body
//! hash, and verifies the identity of existing rows against their managed
//! bytes instead of guessing from text.

use open_notebook_core::{store, verify_legacy_pdf_identities};
use rusqlite::{Connection, params};
use rusqlite::fallible_streaming_iterator::FallibleStreamingIterator;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../agent-handoff/fixtures")
        .join(name);
    fs::read(&path).unwrap_or_else(|error| panic!("missing fixture {name}: {error}"))
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Builds a workspace whose `sources` table really has the v10 column shape,
/// then lets `initialize` migrate it to v11. Returns the assets directory; the
/// guard must stay alive for as long as that path is used.
///
/// A full v10 schema is not worth freezing by hand: only `sources` changes in
/// v11, so the fixture initializes normally and then reverts exactly the v11
/// split. Lowering only the version number would leave both columns and make
/// the next RENAME fail.
fn upgraded_v10(
    rows: &[(&str, &str, &str)],
    originals: &[(&str, Vec<u8>)],
) -> (Connection, PathBuf, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    fs::create_dir_all(&assets).unwrap();
    let db = Connection::open(dir.path().join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    db.execute_batch(
        "INSERT INTO notebooks(id,name,description,created_at,updated_at)
            VALUES('nb','历史工作区','','t','t');",
    )
    .unwrap();
    for (id, title, hash) in rows {
        // v10 rows identify a PDF by its parsed page text, so identity_key and
        // content_hash are the same legacy digest here.
        db.execute(
            "INSERT INTO sources(id,title,kind,url,content,pages,identity_key,content_hash,created_at,updated_at)
             VALUES(?1,?2,'pdf',NULL,?3,'[{\"page\":1,\"text\":\"Figure 1. Same extracted caption.\"}]',?4,?4,'t','t')",
            rusqlite::params![id, title, "Figure 1. Same extracted caption.", hash],
        )
        .unwrap();
        db.execute(
            "INSERT INTO notebook_sources(notebook_id,source_id,chat_revision) VALUES('nb',?1,'rev')",
            [id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO chunks(id,source_id,content,page,ordinal,start_char,end_char,content_hash)
             VALUES(?1,?2,'Figure 1. Same extracted caption.',1,0,0,32,?3)",
            rusqlite::params![format!("chunk-{id}"), id, hash],
        )
        .unwrap();
    }
    // Restore the real v10 shape: one UNIQUE content_hash column, no backfill
    // checklist, no v11 index. The UNIQUE auto index follows the rename.
    db.execute_batch(
        "DROP INDEX idx_sources_content_hash_v11;
         DROP TABLE source_identity_backfill;
         DROP TABLE note_origins;
         ALTER TABLE sources DROP COLUMN final_url;
         DROP TABLE source_versions;
         DROP TABLE source_page_geometry;
         ALTER TABLE sources DROP COLUMN version_id;
         ALTER TABLE sources DROP COLUMN media_kind;
         ALTER TABLE sources DROP COLUMN media_cues;
         ALTER TABLE sources DROP COLUMN content_hash;
         ALTER TABLE sources RENAME COLUMN identity_key TO content_hash;
         UPDATE schema_meta SET version=10;",
    )
    .unwrap();
    for (id, bytes) in originals {
        fs::write(assets.join(format!("{id}.pdf")), bytes).unwrap();
    }
    store::initialize(&db).unwrap();
    (db, assets, dir)
}

fn fk_violations(db: &Connection) -> usize {
    let mut statement = db.prepare("PRAGMA foreign_key_check").unwrap();
    statement.query([]).unwrap().count().unwrap()
}

fn identity(db: &Connection, id: &str) -> String {
    db.query_row("SELECT identity_key FROM sources WHERE id=?1", [id], |r| {
        r.get(0)
    })
    .unwrap()
}

fn state(db: &Connection, id: &str) -> (String, Option<String>) {
    db.query_row(
        "SELECT state,canonical_id FROM source_identity_backfill WHERE source_id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .unwrap()
}

fn body_hash(db: &Connection, id: &str) -> String {
    db.query_row("SELECT content_hash FROM sources WHERE id=?1", [id], |r| {
        r.get(0)
    })
    .unwrap()
}

#[test]
fn v10_pdf_rows_keep_their_ids_and_adopt_a_verified_identity() {
    let a = fixture("same-text-bars-a.pdf");
    let (db, assets, _guard) = upgraded_v10(
        &[("11111111-1111-4111-8111-111111111111", "短条", "legacy-hash")],
        &[("11111111-1111-4111-8111-111111111111", a.clone())],
    );
    assert_eq!(
        db.query_row("SELECT version FROM schema_meta", [], |r| r.get::<_, i64>(0))
            .unwrap(),
          50
    );
    // The migration alone must not invent an identity.
    assert_eq!(identity(&db, "11111111-1111-4111-8111-111111111111"), "legacy-hash");
    assert_eq!(state(&db, "11111111-1111-4111-8111-111111111111").0, "pending");

    assert_eq!(verify_legacy_pdf_identities(&db, &assets).unwrap(), 1);
    assert_eq!(
        identity(&db, "11111111-1111-4111-8111-111111111111"),
        format!("pdf-bytes-v1:{}", sha256(&a))
    );
    assert_eq!(state(&db, "11111111-1111-4111-8111-111111111111").0, "verified");

    // The public body hash, the source ID, its chunks and its membership survive.
    assert_eq!(body_hash(&db, "11111111-1111-4111-8111-111111111111"), "legacy-hash");
    let chunks: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM chunks WHERE source_id='11111111-1111-4111-8111-111111111111'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(chunks, 1);
    let linked: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM notebook_sources WHERE notebook_id='nb' AND source_id='11111111-1111-4111-8111-111111111111'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(linked, 1);

    // A second run is a no-op rather than a re-verification.
    assert_eq!(verify_legacy_pdf_identities(&db, &assets).unwrap(), 0);
    assert_eq!(fk_violations(&db), 0);
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
}

#[test]
fn a_missing_original_is_recorded_and_never_rebound_to_another_file() {
    let (db, assets, _guard) = upgraded_v10(
        &[("22222222-2222-4222-8222-222222222222", "无原件", "legacy-hash-2")],
        &[],
    );
    assert_eq!(verify_legacy_pdf_identities(&db, &assets).unwrap(), 1);
    assert_eq!(state(&db, "22222222-2222-4222-8222-222222222222").0, "missing");
    // No readable bytes means no verified identity: the legacy key stays.
    assert_eq!(identity(&db, "22222222-2222-4222-8222-222222222222"), "legacy-hash-2");
    assert_eq!(body_hash(&db, "22222222-2222-4222-8222-222222222222"), "legacy-hash-2");
}

#[test]
fn two_old_ids_with_the_same_bytes_keep_both_rows_and_pick_one_canonical() {
    let a = fixture("same-text-bars-a.pdf");
    let first = "33333333-3333-4333-8333-333333333333";
    let second = "44444444-4444-4444-8444-444444444444";
    let (db, assets, _guard) = upgraded_v10(
        &[(first, "旧 A", "legacy-hash-a"), (second, "旧 B", "legacy-hash-b")],
        &[(first, a.clone()), (second, a.clone())],
    );
    // Both rows predate the split, so they carry different legacy keys and
    // survive the UNIQUE constraint on identity_key.
    assert_eq!(verify_legacy_pdf_identities(&db, &assets).unwrap(), 2);

    let digest = format!("pdf-bytes-v1:{}", sha256(&a));
    let states = [state(&db, first), state(&db, second)];
    // Ordered by created_at then id, so the first row is the canonical one.
    assert_eq!(identity(&db, first), digest);
    assert_eq!(states[0].0, "verified");
    assert_eq!(states[1].0, "alias");
    assert_eq!(states[1].1.as_deref(), Some(first));

    // Neither row, original, chunk nor citation was removed by deduplication.
    let rows: i64 = db
        .query_row("SELECT COUNT(*) FROM sources", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 2);
    assert!(assets.join(format!("{first}.pdf")).is_file());
    assert!(assets.join(format!("{second}.pdf")).is_file());
    let chunks: i64 = db
        .query_row("SELECT COUNT(*) FROM chunks", [], |r| r.get(0))
        .unwrap();
    assert_eq!(chunks, 2);
    assert_eq!(fk_violations(&db), 0);
}

#[test]
fn a_new_physical_pdf_does_not_collide_with_an_unverified_legacy_row() {
    let a = fixture("same-text-bars-a.pdf");
    let b = fixture("same-text-bars-b.pdf");
    let (db, assets, _guard) = upgraded_v10(
        &[("55555555-5555-4555-8555-555555555555", "无原件的旧记录", "legacy-hash-5")],
        &[],
    );
    assert_eq!(verify_legacy_pdf_identities(&db, &assets).unwrap(), 1);

    // Two fresh sources with the same parsed text and different bytes are both
    // accepted, which is the whole point of the identity split.
    let pages = vec![store::Page {
        page: Some(1),
        text: "Figure 1. Same extracted caption.".into(),
    }];
    let (one, created_one) = store::insert_library_source_with_identity(
        &db,
        Some("nb"),
        "短条",
        "pdf",
        pages.clone(),
        None,
        store::SourceIdentity::verified_pdf(sha256(&a)).unwrap(),
    )
    .unwrap();
    let (two, created_two) = store::insert_library_source_with_identity(
        &db,
        Some("nb"),
        "长条",
        "pdf",
        pages,
        None,
        store::SourceIdentity::verified_pdf(sha256(&b)).unwrap(),
    )
    .unwrap();
    assert!(created_one && created_two);
    assert_ne!(one["id"], two["id"]);
    // Their public body hashes are equal, which v10 could not represent.
    assert_eq!(one["content_hash"], two["content_hash"]);

    // Re-importing the same bytes reuses the canonical source.
    let (again, created_again) = store::insert_library_source_with_identity(
        &db,
        Some("nb"),
        "改名的短条",
        "pdf",
        vec![store::Page {
            page: Some(1),
            text: "Figure 1. Same extracted caption.".into(),
        }],
        None,
        store::SourceIdentity::verified_pdf(sha256(&a)).unwrap(),
    )
    .unwrap();
    assert!(!created_again);
    assert_eq!(again["id"], one["id"]);

    // The unverified legacy row is untouched and still resolvable.
    assert_eq!(identity(&db, "55555555-5555-4555-8555-555555555555"), "legacy-hash-5");
    let _ = assets;
}

// T03-C. Every parse is an immutable version, so a citation written against an
// earlier parse can be read back exactly.
#[test]
fn each_parse_becomes_an_immutable_version_and_the_current_one_moves() {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let book = store::create_notebook(&db, "Book", "").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let source = store::insert_library_source_with_identity(
        &db,
        Some(&book),
        "Report",
        "pdf",
        vec![store::Page {
            page: Some(1),
            text: "First parse of the report.".into(),
        }],
        None,
        store::SourceIdentity::LegacyContent,
    )
    .unwrap()
    .0;
    let source_id = source["id"].as_str().unwrap().to_owned();
    let first: String = db
        .query_row("SELECT version_id FROM sources WHERE id=?1", [&source_id], |r| {
            r.get(0)
        })
        .unwrap();

    // A second parse of the same source is a new immutable version.
    let second: String = store::record_version(
        &db,
        &source_id,
        "parse",
        &open_notebook_core::retrieval::hash("second"),
        "[]",
        &[],
    )
    .unwrap();
    assert_ne!(first, second);
    assert_eq!(
        db.query_row("SELECT version_id FROM sources WHERE id=?1", [&source_id], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        second
    );

    // Both versions are still readable, each with the parse it captured.
    let first_version = store::source_version(&db, &first).unwrap().unwrap();
    assert_eq!(first_version["kind"], "parse");
    assert!(!first_version["chunks"].as_array().unwrap().is_empty());
    let second_version = store::source_version(&db, &second).unwrap().unwrap();
    assert!(second_version["chunks"].as_array().unwrap().is_empty());

    // Re-recording identical content reuses the row rather than growing history.
    let again = store::record_version(&db, &source_id, "parse", &second_version["content_hash"].as_str().unwrap().to_owned(), "[]", &[]).unwrap();
    assert_eq!(again, second);
}

#[test]
fn reclaiming_removes_only_versions_nobody_can_read() {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let book = store::create_notebook(&db, "Book", "").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let source = store::insert_library_source_with_identity(
        &db,
        Some(&book),
        "Report",
        "pdf",
        vec![store::Page {
            page: Some(1),
            text: "Cited evidence.".into(),
        }],
        None,
        store::SourceIdentity::LegacyContent,
    )
    .unwrap()
    .0;
    let source_id = source["id"].as_str().unwrap().to_owned();
    let current: String = db
        .query_row("SELECT version_id FROM sources WHERE id=?1", [&source_id], |r| {
            r.get(0)
        })
        .unwrap();
    let cited = store::record_version(
        &db,
        &source_id,
        "parse",
        &open_notebook_core::retrieval::hash("cited"),
        "[]",
        &[],
    )
    .unwrap();
    let orphan = store::record_version(
        &db,
        &source_id,
        "parse",
        &open_notebook_core::retrieval::hash("orphan"),
        "[]",
        &[],
    )
    .unwrap();
    // Make `orphan` non-current again and record which one a citation names.
    db.execute("UPDATE sources SET version_id=?1 WHERE id=?2", params![current, source_id])
        .unwrap();
    db.execute(
        "INSERT INTO sessions(id,notebook_id,title,created_at,updated_at)
         VALUES('s',?1,'Session','t','t')",
        [&book],
    )
    .unwrap();
    db.execute(
        "INSERT INTO messages(id,session_id,role,content,citations,created_at)
         VALUES('m','s','assistant','Answer [1]',?1,'t')",
        [format!("[{{\"label\":1,\"version_id\":\"{cited}\"}}]")],
    )
    .unwrap();

    let removed = store::reclaim_versions(&db, 100).unwrap();
    assert_eq!(removed, 1, "only the unreferenced, non-current version may go");
    assert!(store::source_version(&db, &orphan).unwrap().is_none());
    // The current version and the cited one are untouched.
    assert!(store::source_version(&db, &current).unwrap().is_some());
    assert!(store::source_version(&db, &cited).unwrap().is_some());
}
