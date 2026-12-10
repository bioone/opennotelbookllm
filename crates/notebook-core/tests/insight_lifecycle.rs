use axum::{Json, Router, body::Body, http::Request, routing::post};
use open_notebook_core::{AppState, api, store};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tower::ServiceExt;

static ENQUEUE_WAITING: AtomicBool = AtomicBool::new(false);

#[tokio::test]
async fn dropping_the_request_during_enqueue_does_not_orphan_the_insight_job() {
    ENQUEUE_WAITING.store(false, Ordering::SeqCst);
    let temp = tempfile::tempdir().unwrap();
    let database = temp.path().join("notebook.sqlite3");
    let token = "x".repeat(48);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let model =
        tokio::spawn(async move {
            let router = Router::new().route("/v1/chat/completions", post(|| async {
            Json(json!({"choices":[{"message":{"content":"有效洞见"},"finish_reason":"stop"}]}))
        }));
            axum::serve(listener, router).await.unwrap();
        });
    let state = AppState::open(&database, token.clone()).unwrap();
    let (notebook_id, source_id, template_id) = state.db(move |db| {
        let notebook = store::create_notebook(db, "临时观测笔记本", "")?;
        let notebook_id = notebook["id"].as_str().unwrap().to_owned();
        let source = store::insert_source(db, &notebook_id, "校准记录", "text", vec![store::Page {page:None,text:"每日校准。".into()}], None)?;
        db.execute("INSERT INTO providers(id,name,kind,base_url,chat_model,is_default) VALUES('fixture','Fixture','openai',?1,'fixture',1)", [provider_url])?;
        let template_id = db.query_row("SELECT id FROM transformations WHERE name=?1",params!["摘要"],|row| row.get::<_, String>(0))?;
        // Wait for the actual SQLite write, not a timer guess about the point of request cancellation.
        db.busy_handler(Some(|attempt| {
            ENQUEUE_WAITING.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(5));
            attempt < 1000
        }))?;
        Ok((notebook_id, source["id"].as_str().unwrap().to_owned(), template_id))
    }).await.unwrap();
    let writer = Connection::open(&database).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    let request = Request::post(format!(
        "/api/notebooks/{notebook_id}/sources/{source_id}/insights"
    ))
    .header("Authorization", format!("Bearer {token}"))
    .header("Content-Type", "application/json")
    .body(Body::from(
        json!({"transformation_id":template_id}).to_string(),
    ))
    .unwrap();
    let handler = tokio::spawn(api::router(state.clone()).oneshot(request));
    tokio::time::timeout(Duration::from_secs(3), async {
        while !ENQUEUE_WAITING.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the job write should be blocked by the other connection");
    handler.abort();
    assert!(handler.await.unwrap_err().is_cancelled());
    writer.execute_batch("ROLLBACK").unwrap();
    let mut observed: Vec<Value> = Vec::new();
    for _ in 0..100 {
        let notebook = notebook_id.clone();
        observed = state
            .db(move |db| store::list_jobs(db, &notebook))
            .await
            .unwrap();
        if observed
            .first()
            .is_some_and(|job| job["status"] == "completed")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    model.abort();
    assert_eq!(observed.len(), 1, "the enqueue write still completed");
    assert_eq!(
        observed[0]["status"], "completed",
        "an accepted write must have a worker: {observed:?}"
    );
}

#[test]
fn upgrading_v5_templates_keeps_legacy_identity_and_does_not_enable_a_collision() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE schema_meta(version INTEGER NOT NULL);
        INSERT INTO schema_meta VALUES(5);
        CREATE TABLE source_insights(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,title TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL);
        CREATE INDEX idx_insights_source ON source_insights(source_id,created_at);
        CREATE TABLE source_chat_sessions(
            id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            title TEXT NOT NULL, provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, instance TEXT NOT NULL
        );
        CREATE TABLE source_chat_turns(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
            session_id TEXT NOT NULL REFERENCES source_chat_sessions(id) ON DELETE CASCADE,
            question TEXT NOT NULL, answer TEXT NOT NULL, citations TEXT NOT NULL,
            context_truncated INTEGER NOT NULL, created_at TEXT NOT NULL, evidence_scope TEXT
        );
        CREATE TABLE transformations(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,prompt TEXT NOT NULL);
        INSERT INTO transformations VALUES('legacy-id','Dense Summary','已有模板的原始指令');")
        .unwrap();
    store::initialize(&db).unwrap();
    store::initialize(&db).unwrap();
    let old: (String, String, String, String, bool, Option<String>) = db.query_row(
        "SELECT id,title,prompt,description,apply_default,provider_id FROM transformations WHERE name='Dense Summary'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
    ).unwrap();
    assert_eq!(
        old,
        (
            "legacy-id".into(),
            "Dense Summary".into(),
            "已有模板的原始指令".into(),
            String::new(),
            false,
            None
        )
    );
    let defaults: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM transformations WHERE apply_default=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(defaults, 0);
}

#[test]
fn upgrading_a_v2_database_preserves_existing_notes_and_prompt_scope() {
    let mut db = Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    let notebook = store::create_notebook(&db, "旧工作区", "").unwrap();
    let notebook_id = notebook["id"].as_str().unwrap();
    let note = store::create_note(&db, notebook_id, "旧笔记", "持续观测。", "manual").unwrap();
    let session = store::create_session(&db, notebook_id, "旧对话").unwrap();
    let session_id = session["id"].as_str().unwrap();
    let message = store::save_turn(&mut db, session_id, "问题", "回答 [1]", &json!([])).unwrap();
    let scope = r#"{"sources":[],"notes":{}}"#;
    db.execute(
        "UPDATE messages SET evidence_scope=?1 WHERE id=?2",
        params![scope, message["id"].as_str().unwrap()],
    )
    .unwrap();
    // Remove the v3–v11 additions to model a v2 workspace with its original rows.
    db.execute_batch(
        "DROP TABLE index_work;
         DROP TRIGGER new_note_index_revision;
         DROP TRIGGER invalidate_note_index;
         DROP TRIGGER new_insight_index_revision;
         DROP TRIGGER invalidate_insight_index;
         DROP TABLE record_embeddings;
         ALTER TABLE notes DROP COLUMN index_revision;
         DROP TABLE source_chat_turns;
        DROP TABLE source_chat_sessions;
        ALTER TABLE providers DROP COLUMN source_chat_context_tokens;
        DROP TRIGGER set_chat_link_revision;
        ALTER TABLE notebook_sources DROP COLUMN chat_revision;
        DROP TABLE source_insights;
        ALTER TABLE transformations DROP COLUMN title;
        ALTER TABLE transformations DROP COLUMN description;
        ALTER TABLE transformations DROP COLUMN apply_default;
        ALTER TABLE transformations DROP COLUMN provider_id;
        DROP TABLE pending_source_file_cleanup;
        DROP INDEX idx_sources_updated;
        DROP INDEX idx_notebook_sources_reverse;
        -- v11 split content_hash into a UNIQUE identity_key plus a public body
        -- hash. Dropping only the version number would leave both columns and
        -- make the next RENAME fail, so restore the real v10 column shape.
        DROP INDEX idx_sources_content_hash_v11;
        DROP TABLE source_identity_backfill;
        ALTER TABLE sources DROP COLUMN content_hash;
        ALTER TABLE sources RENAME COLUMN identity_key TO content_hash;
        ALTER TABLE sources DROP COLUMN updated_at;
        ALTER TABLE sources DROP COLUMN topics;
        ALTER TABLE sources DROP COLUMN evidence_revision;
        DROP TABLE source_imports;
        DROP TABLE source_import_settings;
        DROP TABLE jobs;
        DROP TABLE note_origins;
        DROP TABLE source_page_geometry;
        ALTER TABLE sources DROP COLUMN final_url;
        DROP TABLE source_versions;
        ALTER TABLE sources DROP COLUMN version_id;
        ALTER TABLE sources DROP COLUMN media_kind;
        ALTER TABLE sources DROP COLUMN media_cues;
        UPDATE schema_meta SET version=2;",
    )
    .unwrap();
    store::initialize(&db).unwrap();
    store::initialize(&db).unwrap();
    assert_eq!(
        db.query_row("SELECT version FROM schema_meta", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
          48
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM source_insights", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    // create_note returns the detail shape; the list deliberately carries only
    // the lightweight has_origin flag, so provenance is not fetched in bulk.
    let mut listed = note.clone();
    listed.as_object_mut().unwrap().remove("origin");
    assert_eq!(store::list_notes(&db, notebook_id).unwrap(), vec![listed]);
    assert_eq!(
        db.query_row(
            "SELECT evidence_scope FROM messages WHERE role='assistant'",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        scope
    );
}
