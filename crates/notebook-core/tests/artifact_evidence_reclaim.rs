//! Reclaiming a source version must count `artifact_evidence` as a reference.
//!
//! `reclaim_versions` frees `source_versions` rows that are neither the source's
//! current version nor named by any stored reference. That reference list covers
//! `messages`, `note_origins`, `source_chat_turns`, `learning_cards` and
//! `learning_card_revisions`, but it originally missed `artifact_evidence`,
//! which stores the source version an artifact excerpt was read from
//! (`crates/notebook-core/src/artifacts.rs:768` and `:1297`). Bundle export and
//! import deliberately blank that column (`artifacts.rs:1436`, `:1544`) because
//! the ID is workspace-local — which is exactly what makes it a live reference
//! inside this workspace, not a dead field.
//!
//! Honest scope of this defect: **no code parses `source_version_id` on an
//! artifact today** (`ArtifactEditor.tsx` never reads it; only `StudySession.tsx`
//! resolves that column, and only for learning cards). So this is a latent
//! defect, not user-visible data loss: the excerpt itself (`content`,
//! `content_hash`, `page`) lives on the `artifact_evidence` row and survives
//! reclaim either way. What breaks is only the pointer — a reclaimed version
//! leaves `source_version_id` dangling, so any future re-resolution of artifact
//! evidence would silently degrade. These tests assert that the reference stays
//! resolvable; they do not assert that text was recovered.

use open_notebook_core::{retrieval, store};
use rusqlite::{Connection, params};

/// One workspace with a single source. Besides the source's current version,
/// two refreshes left two non-current versions behind:
///
/// * `referenced_by_artifact` — named by an `artifact_evidence` row and by
///   nothing else;
/// * `unreferenced` — named by nothing at all, the control that proves reclaim
///   actually ran.
struct Workspace {
    db: Connection,
    current: String,
    referenced_by_artifact: String,
    unreferenced: String,
    // Held so the SQLite file outlives the connection.
    _dir: tempfile::TempDir,
}

impl Workspace {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(dir.path().join("notebook.sqlite3")).unwrap();
        // Migrations run to completion here, so `artifact_evidence` exists by the
        // time reclaim is called — the same order the startup batch relies on
        // (`lib.rs:207` runs after `initialize`).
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
                text: "Artifact evidence.".into(),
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

        // Two later parses; recording either one makes it current, so the source
        // is put back on `current` afterwards to make both of them history.
        let referenced_by_artifact = store::record_version(
            &db,
            &source_id,
            "parse",
            &retrieval::hash("artifact parse"),
            "[]",
            &[],
        )
        .unwrap();
        let unreferenced = store::record_version(
            &db,
            &source_id,
            "parse",
            &retrieval::hash("parse nobody stored"),
            "[]",
            &[],
        )
        .unwrap();
        db.execute(
            "UPDATE sources SET version_id=?1 WHERE id=?2",
            params![current, source_id],
        )
        .unwrap();
        assert_ne!(referenced_by_artifact, unreferenced);
        assert_ne!(referenced_by_artifact, current);
        assert_ne!(unreferenced, current);

        // An artifact revision whose evidence was read from
        // `referenced_by_artifact`. Rows are written directly rather than
        // through artifact generation, which would need a provider: the shape
        // matches `artifacts.rs:357`.
        db.execute(
            "INSERT INTO artifacts(id,notebook_id,kind,title,current_revision_id,created_at,updated_at)
             VALUES('art',?1,'report','Report','rev-1','t','t')",
            [&book],
        )
        .unwrap();
        db.execute(
            "INSERT INTO artifact_revisions(id,artifact_id,revision_number,parent_revision_id,origin,scope_snapshot,title,sections_json,created_at)
             VALUES('rev-1','art',1,NULL,'generated','{}','Report','[]','t')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO artifact_evidence(revision_id,evidence_id,artifact_id,section_id,label,kind,source_id,source_version_id,chunk_id,source_title,page,content,content_hash)
             VALUES('rev-1','ev-1','art','sec-1',1,'source',?1,?2,NULL,'Report',1,'Artifact evidence.','hash-1')",
            params![source_id, referenced_by_artifact],
        )
        .unwrap();
        // A second evidence row with no version at all, the shape
        // `artifacts.rs:1318` writes for an unverifiable legacy reference. It
        // must not keep any version alive: the new check is an equality, and
        // `source_version_id` is nullable.
        db.execute(
            "INSERT INTO artifact_evidence(revision_id,evidence_id,artifact_id,section_id,label,kind,source_id,source_version_id,chunk_id,source_title,page,content,content_hash)
             VALUES('rev-1','ev-2','art','sec-1',2,'legacy_reference',NULL,NULL,NULL,'Report',1,'Unverifiable.','hash-2')",
            [],
        )
        .unwrap();

        Self {
            db,
            current,
            referenced_by_artifact,
            unreferenced,
            _dir: dir,
        }
    }
}

#[test]
fn reclaim_keeps_a_version_that_only_artifact_evidence_names() {
    let workspace = Workspace::new();
    let removed = store::reclaim_versions(&workspace.db, 100).unwrap();

    // Control first: reclaim really ran and really frees history, so the
    // survival asserted below cannot pass by reclaim doing nothing.
    assert!(
        store::source_version(&workspace.db, &workspace.unreferenced)
            .unwrap()
            .is_none(),
        "a version nobody names must still be reclaimed"
    );
    assert_eq!(removed, 1, "only the version nobody names may go");

    // The defect: reclaim treated artifact evidence as no reference at all.
    assert!(
        store::source_version(&workspace.db, &workspace.referenced_by_artifact)
            .unwrap()
            .is_some(),
        "a version named by artifact_evidence must survive reclaim"
    );
    assert!(
        store::source_version(&workspace.db, &workspace.current)
            .unwrap()
            .is_some(),
        "the current version is untouched"
    );

    // And the pointer a future reader would follow still resolves.
    let named: String = workspace
        .db
        .query_row(
            "SELECT source_version_id FROM artifact_evidence WHERE evidence_id='ev-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(named, workspace.referenced_by_artifact);
    let dangling: i64 = workspace
        .db
        .query_row(
            "SELECT COUNT(*) FROM artifact_evidence e
             WHERE e.source_version_id IS NOT NULL
               AND NOT EXISTS(SELECT 1 FROM source_versions v WHERE v.id=e.source_version_id)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(dangling, 0, "no artifact evidence may point at a missing version");
}

/// The version whose evidence row survives is still fully readable afterwards:
/// the fix keeps the row, it does not merely keep the ID string.
#[test]
fn a_version_kept_for_artifact_evidence_is_still_readable() {
    let workspace = Workspace::new();
    store::reclaim_versions(&workspace.db, 100).unwrap();

    let kept = store::source_version(&workspace.db, &workspace.referenced_by_artifact)
        .unwrap()
        .expect("the version named by artifact_evidence survives");
    assert_eq!(kept["id"], workspace.referenced_by_artifact.as_str());
    assert_eq!(kept["kind"], "parse");

    // The unreferenced sibling is gone, so the two cases really did diverge.
    assert!(
        store::source_version(&workspace.db, &workspace.unreferenced)
            .unwrap()
            .is_none()
    );
}

/// The new reference point must not pin a version forever. An evidence row dies
/// with its revision and artifact (`artifacts.rs:102`, `:104` cascade), so once
/// the artifact is deleted nothing names the version and reclaim frees it again.
/// This is a guard against over-retention, not a red/green test for the defect:
/// it passes with and without the fix.
#[test]
fn deleting_the_artifact_releases_the_version_it_was_keeping() {
    let workspace = Workspace::new();
    let evidence_rows: i64 = workspace
        .db
        .query_row("SELECT COUNT(*) FROM artifact_evidence", [], |r| r.get(0))
        .unwrap();
    assert_eq!(evidence_rows, 2, "fixture writes two evidence rows");

    workspace
        .db
        .execute("DELETE FROM artifacts WHERE id='art'", [])
        .unwrap();
    let left: i64 = workspace
        .db
        .query_row("SELECT COUNT(*) FROM artifact_evidence", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0, "evidence cascades away with its artifact");

    let removed = store::reclaim_versions(&workspace.db, 100).unwrap();
    assert_eq!(removed, 2, "both history versions are reclaimable again");
    assert!(
        store::source_version(&workspace.db, &workspace.referenced_by_artifact)
            .unwrap()
            .is_none()
    );
}
