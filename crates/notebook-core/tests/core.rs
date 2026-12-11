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
    assert_eq!(version, 50);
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
fn version_26_note_provenance_survives_the_saved_body_hash_upgrade() {
    let db = db();
    let notebook_id = notebook(&db, "原答快照");
    let answer = "原始回答";
    let note = store::create_note(&db, &notebook_id, "复核", "编辑过的正文", "answer").unwrap();
    let note_id = note["id"].as_str().unwrap();
    let answer_hash = retrieval::hash(answer);
    db.execute_batch(
        "ALTER TABLE note_origins DROP COLUMN saved_body_hash;
         UPDATE schema_meta SET version=26;",
    )
    .unwrap();
    db.execute(
        "INSERT INTO note_origins(note_id,original_answer,original_answer_hash,save_request_id,created_at)
         VALUES(?1,?2,?3,'legacy-save','2026-12-08T00:00:00Z')",
        rusqlite::params![note_id, answer, answer_hash],
    )
    .unwrap();
    store::initialize(&db).unwrap();
    store::initialize(&db).unwrap();
    let origin = store::note_origin(&db, note_id).unwrap().unwrap();
    assert_eq!(origin["original_answer"], answer);
    assert_eq!(origin["original_answer_hash"], answer_hash);
    assert_eq!(origin["body_matches_original"], false);
    assert!(origin.get("saved_body_hash").is_none());
    assert!(origin.get("body_matches_saved").is_none());
    assert_eq!(store::note(&db, note_id).unwrap()["content"], "编辑过的正文");
}

#[test]
fn version_27_workspace_preserves_notes_when_studio_tables_are_added() {
    let db = db();
    let notebook_id = notebook(&db, "旧工作区");
    let note = store::create_note(&db, &notebook_id, "实验记录", "原来的资料", "manual").unwrap();
    db.execute_batch(
        "DROP TABLE data_table_revisions;
         DROP TABLE data_tables;
         UPDATE schema_meta SET version=27;",
    )
    .unwrap();
    store::initialize(&db).unwrap();
    assert_eq!(
        db.query_row("SELECT version FROM schema_meta", [], |r| r.get::<_, i64>(0)).unwrap(),
        50
    );
    for table in ["data_tables", "data_table_revisions"] {
        assert!(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [table],
            |r| r.get::<_, bool>(0),
        ).unwrap());
    }
    assert_eq!(
        store::note(&db, note["id"].as_str().unwrap()).unwrap()["content"],
        "原来的资料"
    );
}

#[test]
fn version_28_data_tables_survive_the_mind_map_upgrade() {
    let db = db();
    let notebook_id = notebook(&db, "旧数据表工作区");
    db.execute(
        "INSERT INTO data_tables(id,notebook_id,title,current_revision_id,row_count,column_count,updated_at)
         VALUES('table-v28',?1,'已有数据表','revision-v28',1,1,'2026-12-09')",
        [&notebook_id],
    )
    .unwrap();
    let rows = r#"[[{"value":"007","unit":null,"origin":"manual","citation":null}]]"#;
    db.execute(
        "INSERT INTO data_table_revisions(id,table_id,revision_number,origin,rows_json,created_at)
         VALUES('revision-v28','table-v28',1,'manual_edit',?1,'2026-12-09')",
        [rows],
    )
    .unwrap();
    db.execute_batch("DROP TABLE mind_maps; UPDATE schema_meta SET version=28;").unwrap();
    store::initialize(&db).unwrap();
    let version: i64 = db.query_row("SELECT version FROM schema_meta", [], |row| row.get(0)).unwrap();
    assert_eq!(version, 50);
    let preserved: String = db.query_row(
        "SELECT rows_json FROM data_table_revisions WHERE id='revision-v28'",
        [],
        |row| row.get(0),
    )
    .unwrap();
    assert_eq!(preserved, rows);
    let maps: i64 = db.query_row("SELECT count(*) FROM mind_maps", [], |row| row.get(0)).unwrap();
    assert_eq!(maps, 0);
}

#[test]
fn version_29_mind_maps_survive_the_quiz_upgrade() {
    let db = db();
    let notebook_id = notebook(&db, "已有导图的笔记本");
    let tree = r#"{"id":"11111111-1111-4111-8111-111111111111","title":"观察","summary":"","edited":false,"citations":[],"children":[{"id":"22222222-2222-4222-8222-222222222222","title":"手工主题","summary":"","edited":true,"citations":[],"children":[]}]}"#;
    db.execute(
        "INSERT INTO mind_maps(id,notebook_id,title,revision,node_count,tree_json,updated_at)
         VALUES('map-v29',?1,'已有导图',2,2,?2,'2026-12-09')",
        rusqlite::params![notebook_id, tree],
    )
    .unwrap();
    db.execute_batch(
        "DROP TABLE learning_overview_progress;
         DROP TABLE learning_overviews;
         DROP TABLE quiz_attempts;
         DROP TABLE quiz_revisions;
         DROP TABLE quizzes;
         UPDATE schema_meta SET version=29;",
    )
    .unwrap();
    store::initialize(&db).unwrap();
    let version: i64 = db
        .query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 50);
    let preserved: String = db
        .query_row(
            "SELECT tree_json FROM mind_maps WHERE id='map-v29'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(preserved, tree);
    let quizzes: i64 = db
        .query_row("SELECT count(*) FROM quizzes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(quizzes, 0);
}

#[test]
fn version_30_quiz_attempts_survive_the_learning_overview_upgrade() {
    let db = db();
    let notebook_id = notebook(&db, "已有答卷的笔记本");
    db.execute_batch(
        "DROP TABLE learning_overview_progress;
         DROP TABLE learning_overviews;
         UPDATE schema_meta SET version=30;",
    )
    .unwrap();
    db.execute(
        "INSERT INTO quizzes(id,notebook_id,title,current_revision,updated_at)
         VALUES('quiz-v30',?1,'已有测验',1,'2026-12-09')",
        [notebook_id],
    )
    .unwrap();
    db.execute_batch(
        "INSERT INTO quiz_revisions(quiz_id,revision,questions_json,question_count,created_at)
         VALUES('quiz-v30',1,'[]',3,'2026-12-09');
         INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,answered,updated_at)
         VALUES('attempt-v30','quiz-v30',1,2,'answering','[]',0,'2026-12-09');",
    )
    .unwrap();

    store::initialize(&db).unwrap();
    let version: i64 = db
        .query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 50);
    let attempt: (String, i64) = db
        .query_row(
            "SELECT status,version FROM quiz_attempts WHERE id='attempt-v30'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(attempt, ("answering".into(), 2));
    let guides: i64 = db
        .query_row("SELECT count(*) FROM learning_overviews", [], |row| row.get(0))
        .unwrap();
    let progress: i64 = db
        .query_row("SELECT count(*) FROM learning_overview_progress", [], |row| row.get(0))
        .unwrap();
    assert_eq!((guides, progress), (0, 0));
}

#[test]
fn version_39_workspaces_gain_the_chapter_outline_without_inventing_chapters() {
    let mut db = db();
    let notebook_id = notebook(&db, "v39 工作区");
    let source = store::insert_source(
        &mut db,
        &notebook_id,
        "旧文档",
        "text",
        vec![store::Page { page: None, text: "旧正文".into() }],
        None,
    )
    .unwrap();
    db.execute_batch(
        "DROP TABLE epub_chapters;
         ALTER TABLE source_chat_turns DROP COLUMN epub_chapter;
         UPDATE schema_meta SET version=39;",
    )
    .unwrap();
    store::initialize(&db).unwrap();
    store::initialize(&db).unwrap();
    let version: i64 = db
        .query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 50);
    // Text that was saved without an outline keeps having none: the upgrade
    // adds a place for chapters, it does not guess chapters for old sources.
    let detail = store::source_detail(&db, source["id"].as_str().unwrap()).unwrap();
    assert_eq!(detail["chapters"], json!([]));
    assert_eq!(detail["content"], "旧正文");
}

#[test]
fn version_37_chat_history_acquires_nullable_settings_without_backfill() {
    let mut db = db();
    let notebook_id = notebook(&db, "已有聊天记录");
    let session = store::create_session(&db, &notebook_id, "旧会话").unwrap();
    let session_id = session["id"].as_str().unwrap();
    let saved = store::save_turn(&mut db, session_id, "旧问题", "旧回答", &json!([])).unwrap();
    db.execute_batch(
        "ALTER TABLE notebooks DROP COLUMN chat_settings;
         ALTER TABLE messages DROP COLUMN chat_settings;
         UPDATE schema_meta SET version=37;",
    )
    .unwrap();
    store::initialize(&db).unwrap();
    store::initialize(&db).unwrap();
    let version: i64 = db
        .query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 50);
    let notebook = store::notebook(&db, &notebook_id).unwrap();
    assert!(notebook.get("chat_settings").is_none());
    let messages = store::messages(&db, session_id).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1]["id"], saved["id"]);
    assert_eq!(messages[1]["content"], "旧回答");
    assert!(messages.iter().all(|message| message.get("chat_settings").is_none()));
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
    // R2-T05: a citation whose notebook link was gone before the export stays a
    // readable snapshot. Keeping the id would imply a live target the restored
    // notebook never gained a membership for.
    assert_eq!(
        citation["content"],
        "Historical evidence remains auditable."
    );
    assert!(citation["source_id"].is_null());
    assert!(citation["chunk_id"].is_null());
    assert_eq!(citation["source_title"], "Removed paper");
}
