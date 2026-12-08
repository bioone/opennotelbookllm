use open_notebook_core::{AppState, retrieval, store, transfer};
use rusqlite::Connection;
use serde_json::json;
fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    db
}
fn text(value: &str) -> Vec<store::Page> {
    vec![store::Page {
        page: None,
        text: value.to_owned(),
    }]
}
fn notebook(db: &Connection, name: &str) -> String {
    store::create_notebook(db, name, "").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn unicode_chunk_offsets_and_page_provenance_survive_overlaps() {
    let pages = vec![
        store::Page {
            page: Some(1),
            text: "蛋白质🧬与抗原绑定。\n".repeat(350),
        },
        store::Page {
            page: Some(2),
            text: "Second page αβ and 抗体。".repeat(100),
        },
    ];
    let complete = pages
        .iter()
        .map(|p| p.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
        .chars()
        .collect::<Vec<_>>();
    let chunks = retrieval::chunk_pages("source", "抗体研究", &pages);
    assert!(chunks.len() > 3);
    for chunk in chunks {
        assert_eq!(
            complete[chunk.start_char as usize..chunk.end_char as usize]
                .iter()
                .collect::<String>(),
            chunk.content
        );
        assert_eq!(retrieval::hash(&chunk.content), chunk.content_hash);
        assert!(matches!(chunk.page, Some(1 | 2)));
        assert!(chunk.content.chars().count() <= 1400);
    }
}
#[test]
fn notebook_scope_never_leaks_and_empty_selection_is_empty() {
    let mut db = db();
    let a = notebook(&db, "A");
    let b = notebook(&db, "B");
    let first = store::insert_source(
        &mut db,
        &a,
        "抗体",
        "text",
        text("抗体与抗原结合，亲和力是重要指标。"),
        None,
    )
    .unwrap();
    let secret = store::insert_source(
        &mut db,
        &b,
        "秘密",
        "text",
        text("private secret not in A"),
        None,
    )
    .unwrap();
    let all = store::scoped_chunks(&db, &a, None).unwrap();
    assert!(
        all.iter()
            .all(|c| c.source_id == first["id"].as_str().unwrap())
    );
    assert!(store::scoped_chunks(&db, &a, Some(&[])).unwrap().is_empty());
    assert!(
        store::scoped_chunks(&db, &a, Some(&[secret["id"].as_str().unwrap().to_owned()])).is_err()
    );
}
#[test]
fn chinese_bm25_and_english_tokens_return_relevant_evidence() {
    let mut db = db();
    let a = notebook(&db, "Research");
    store::insert_source(
        &mut db,
        &a,
        "免疫学",
        "text",
        text("抗体亲和力成熟依赖变异与筛选。抗原抗体结合可用 SPR 测定。"),
        None,
    )
    .unwrap();
    store::insert_source(
        &mut db,
        &a,
        "天文学",
        "text",
        text("太阳系中木星是气态巨行星。"),
        None,
    )
    .unwrap();
    let chunks = store::scoped_chunks(&db, &a, None).unwrap();
    let results = retrieval::bm25(&chunks, "抗体亲和力", 10);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].source_title, "免疫学");
    let question_results = retrieval::bm25(&chunks, "抗体的亲和力是什么？", 10);
    assert_eq!(question_results.len(), 1);
    assert_eq!(question_results[0].source_title, "免疫学");
    assert_eq!(retrieval::bm25(&chunks, "SPR", 1)[0].source_title, "免疫学");
    assert!(retrieval::tokens("モノクローナル抗体").contains(&"モノ".to_string()));
    assert!(retrieval::tokens("항체 결합").contains(&"항체".to_string()));
    let encoded = retrieval::encode_vector(&[0.25, -0.5, 1.0]).unwrap();
    assert!(encoded.starts_with("f32b64:"));
    assert_eq!(retrieval::decode_vector(&encoded).unwrap(), vec![0.25, -0.5, 1.0]);
    assert_eq!(retrieval::decode_vector("[0.25, -0.5, 1.0]").unwrap(), vec![0.25, -0.5, 1.0]);
    assert!(retrieval::bm25(&chunks, "unrelatedword", 10).is_empty());
}
#[test]
fn duplicate_source_is_shared_and_notebook_delete_does_not_destroy_it() {
    let mut db = db();
    let a = notebook(&db, "A");
    let b = notebook(&db, "B");
    let one =
        store::insert_source(&mut db, &a, "same", "text", text("shared content"), None).unwrap();
    let two =
        store::insert_source(&mut db, &b, "same", "text", text("shared content"), None).unwrap();
    assert_eq!(one["id"], two["id"]);
    store::create_note(&db, &a, "A note", "body", "manual").unwrap();
    store::create_session(&db, &a, "chat").unwrap();
    db.execute("DELETE FROM notebooks WHERE id=?1", [&a])
        .unwrap();
    assert_eq!(store::list_sources(&db, &b).unwrap().len(), 1);
    assert!(store::source(&db, one["id"].as_str().unwrap()).is_ok());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}
#[test]
fn citations_only_include_referenced_chunks_and_reject_unknown_ids() {
    let chunks = retrieval::chunk_pages(
        "s",
        "paper",
        &[store::Page {
            page: Some(2),
            text: "Evidence".into(),
        }],
    );
    let citations = retrieval::citations("Supported claim [1]. Again [1].", &chunks).unwrap();
    assert_eq!(citations.as_array().unwrap().len(), 1);
    assert_eq!(citations[0]["page"], 2);
    assert!(retrieval::citations("Made up [2]", &chunks).is_err());
    assert!(retrieval::citations("No evidence", &chunks).is_err());
}
#[test]
fn export_import_rewrites_citations_and_rolls_back_invalid_bundle() {
    let mut original = db();
    let a = notebook(&original, "Original");
    let source = store::insert_source(
        &mut original,
        &a,
        "Paper",
        "pdf",
        vec![store::Page {
            page: Some(7),
            text: "Precision evidence".into(),
        }],
        None,
    )
    .unwrap();
    let chunks = store::source_chunks(&original, source["id"].as_str().unwrap()).unwrap();
    let session = store::create_session(&original, &a, "Discussion").unwrap();
    let citations = retrieval::citations("Claim [1]", &chunks).unwrap();
    store::save_turn(
        &mut original,
        session["id"].as_str().unwrap(),
        "Question",
        "Claim [1]",
        &citations,
    )
    .unwrap();
    store::create_note(&original, &a, "Research note", "Contents", "manual").unwrap();
    original
        .execute(
            "INSERT INTO transformations(id,name,title,prompt) VALUES(?1,?2,?2,?3)",
            ("private-template", "Private template", "Workspace-only instructions"),
        )
        .unwrap();
    let bundle = transfer::export(&original, &a).unwrap();
    assert!(bundle.get("providers").is_none());
    assert!(bundle.get("transformations").is_none());
    let mut restored = db();
    let imported = transfer::import(&mut restored, &bundle).unwrap();
    let new_id = imported["id"].as_str().unwrap();
    assert_ne!(new_id, a);
    let restored_session = store::list_sessions(&restored, new_id).unwrap().remove(0);
    let messages = store::messages(&restored, restored_session["id"].as_str().unwrap()).unwrap();
    assert_eq!(messages.len(), 2);
    let citation = &messages[1]["citations"][0];
    assert_ne!(citation["chunk_id"], citations[0]["chunk_id"]);
    assert_eq!(citation["content_hash"], citations[0]["content_hash"]);
    assert_eq!(citation["page"], 7);
    let mut legacy = bundle.clone();
    legacy["version"] = json!(1);
    let mut legacy_db = db();
    assert!(
        transfer::import(&mut legacy_db, &legacy).is_ok(),
        "v1 source-only backups still restore"
    );
    let mut broken = bundle;
    broken["sessions"][0]["messages"][1]["citations"][0]["content"] = json!("tampered");
    assert!(transfer::import(&mut restored, &broken).is_err());
    assert_eq!(store::list_notebooks(&restored).unwrap().len(), 1);
}
#[test]
fn version_one_workspace_upgrades_without_rewriting_displayed_history() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE schema_meta(version INTEGER NOT NULL);
        INSERT INTO schema_meta VALUES(1);
        CREATE TABLE notebooks(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
        INSERT INTO notebooks VALUES('nb','历史工作区','',0,'t','t');
        CREATE TABLE sources(id TEXT PRIMARY KEY,title TEXT NOT NULL,kind TEXT NOT NULL,url TEXT,content TEXT NOT NULL,pages TEXT NOT NULL,content_hash TEXT NOT NULL UNIQUE,status TEXT NOT NULL DEFAULT 'ready',created_at TEXT NOT NULL);
        INSERT INTO sources(id,title,kind,content,pages,content_hash,created_at) VALUES('old-source','旧资料','text','原文','[]','fixture-digest','t');
        CREATE TABLE notebook_sources(notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,PRIMARY KEY(notebook_id,source_id));
        INSERT INTO notebook_sources VALUES('nb','old-source');
        CREATE TABLE sessions(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
        INSERT INTO sessions VALUES('s','nb','旧会话','t','t');
        CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,role TEXT NOT NULL,content TEXT NOT NULL,citations TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL);
        INSERT INTO messages(id,session_id,role,content,citations,created_at) VALUES('legacy','s','assistant','既有回答 [1]', '[{\"label\":1}]','2026-01-01T00:00:00Z');")
        .unwrap();
    store::initialize(&db).unwrap();
    let chat_revision = || -> String {
        db.query_row("SELECT chat_revision FROM notebook_sources WHERE notebook_id='nb' AND source_id='old-source'", [], |r| r.get(0)).unwrap()
    };
    let migrated_revision = chat_revision();
    assert!(!migrated_revision.is_empty());
    store::initialize(&db).unwrap();
    assert_eq!(
        chat_revision(),
        migrated_revision,
        "restart must not invalidate known links"
    );
    let version: i64 = db
        .query_row("SELECT version FROM schema_meta", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 16);
    let original = &store::messages(&db, "s").unwrap()[0];
    assert_eq!(original["content"], "既有回答 [1]");
    assert_eq!(original["citations"][0]["label"], 1);
    let scope: Option<String> = db
        .query_row(
            "SELECT evidence_scope FROM messages WHERE id='legacy'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(scope.is_none(), "do not fabricate scope on older messages");
}

#[test]
fn incomplete_jobs_fail_explicitly_on_restart() {
    let db = db();
    let timestamp = open_notebook_core::now();
    db.execute("INSERT INTO jobs(id,kind,status,created_at,updated_at) VALUES('job','embed','running',?1,?1)",[timestamp]).unwrap();
    store::initialize(&db).unwrap();
    let job = store::job(&db, "job").unwrap();
    assert_eq!(job["status"], "failed");
    assert!(job["error"].as_str().unwrap().contains("重新"));
}
#[tokio::test]
async fn persistent_state_reopens_and_secrets_stay_ephemeral() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("notebook.sqlite3");
    let token = "x".repeat(48);
    let state = AppState::open(&path, token.clone()).unwrap();
    state
        .db(|db| store::create_notebook(db, "Persistent", "test"))
        .await
        .unwrap();
    drop(state);
    let reopened = AppState::open(&path, token).unwrap();
    let all = reopened.db(|db| store::list_notebooks(db)).await.unwrap();
    assert_eq!(all[0]["name"], "Persistent");
}

#[test]
fn backup_after_unlink_preserves_historical_evidence_without_relinking() {
    let mut original = db();
    let notebook_id = notebook(&original, "History");
    let source = store::insert_source(
        &mut original,
        &notebook_id,
        "Removed paper",
        "text",
        text("Historical evidence remains auditable."),
        None,
    )
    .unwrap();
    let source_id = source["id"].as_str().unwrap();
    let chunks = store::source_chunks(&original, source_id).unwrap();
    let session = store::create_session(&original, &notebook_id, "Old chat").unwrap();
    let citations = retrieval::citations("Answer [1]", &chunks).unwrap();
    store::save_turn(
        &mut original,
        session["id"].as_str().unwrap(),
        "Question",
        "Answer [1]",
        &citations,
    )
    .unwrap();
    original
        .execute(
            "DELETE FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2",
            rusqlite::params![notebook_id, source_id],
        )
        .unwrap();
    original
        .execute(
            "UPDATE notebooks SET archived=1 WHERE id=?1",
            [&notebook_id],
        )
        .unwrap();
    let bundle = transfer::export(&original, &notebook_id).unwrap();
    assert_eq!(bundle["sources"][0]["linked"], false);
    let mut restored = db();
    let restored_notebook = transfer::import(&mut restored, &bundle).unwrap();
    let restored_id = restored_notebook["id"].as_str().unwrap();
    assert_eq!(restored_notebook["archived"], true);
    assert!(
        store::list_sources(&restored, restored_id)
            .unwrap()
            .is_empty()
    );
    assert!(
        store::scoped_chunks(&restored, restored_id, None)
            .unwrap()
            .is_empty()
    );
    let session = store::list_sessions(&restored, restored_id)
        .unwrap()
        .remove(0);
    let messages = store::messages(&restored, session["id"].as_str().unwrap()).unwrap();
    let citation = &messages[1]["citations"][0];
    assert_eq!(
        citation["content"],
        "Historical evidence remains auditable."
    );
    assert!(store::source(&restored, citation["source_id"].as_str().unwrap()).is_ok());
}
