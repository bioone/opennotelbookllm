use super::*;
use crate::transfer;
use axum::http::{HeaderMap, StatusCode};

const OLD: &str = "The original lighthouse report recorded nine signals.";
const NEW: &str = "The refreshed report records improved visibility.";

// The live route uses the public-only fetcher; this test deliberately supplies
// the transport for an isolated HTTP fixture, never a runtime allowlist override.
async fn fixture_fetch(url: String) -> Result<providers::WebContent> {
    let text = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(&url)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    // No redirect here, so the address that was requested is also where it landed.
    Ok(providers::WebContent {
        text,
        url,
        title: None,
        media_kind: None,
        cues: Vec::new(),
        media_note: None,
    })
}

fn replace_web_text(
    db: &mut Connection,
    source_id: &str,
    expected: &WebRevision,
    text: String,
) -> Result<Value> {
    let tx = db.transaction()?;
    let changed = apply_web_snapshot(
        &tx,
        source_id,
        expected,
        WebSnapshot {
            text,
            final_url: None,
            media: WebMedia::default(),
        },
    )?;
    let source = store::source(&tx, source_id)?;
    tx.commit()?;
    Ok(json!({"changed":changed,"source":source}))
}

#[tokio::test]
async fn web_refresh_keeps_shared_identity_and_portable_snapshots_but_replaces_live_evidence() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/lighthouse", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route(
                "/lighthouse",
                get(|headers: HeaderMap| async move {
                    assert!(!headers.contains_key("authorization"));
                    NEW
                }),
            ),
        )
        .await
        .unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(&dir.path().join("notebook.sqlite3"), "x".repeat(32)).unwrap();
    let saved_url = url.clone();
    let (src, first, second) = state.db(move |db| {
        let first = store::create_notebook(db, "First", "")?["id"].as_str().unwrap().to_owned();
        let second = store::create_notebook(db, "Second", "")?["id"].as_str().unwrap().to_owned();
        let source = store::insert_source(db, &first, "Lighthouse", "web", vec![store::Page{page:None,text:OLD.into()}], Some(saved_url))?;
        let src = source["id"].as_str().unwrap().to_owned();
        store::attach_source(db, &second, &src)?;
        let chunk = &store::source_chunks(db, &src)?[0];
        db.execute("INSERT INTO embeddings VALUES(?1,'fixture',1,'[1]')", [&chunk.id])?;
        db.execute("INSERT INTO jobs(id,kind,status,source_id,notebook_id,created_at,updated_at) VALUES('refresh-job','embed','running',?1,?2,?3,?3)", params![src,first,now()])?;
        db.execute("INSERT INTO source_insights(id,source_id,title,content,created_at) VALUES('old-insight',?1,'Derived','Old insight',?2)", params![src,now()])?;
        let sid = id();
        db.execute("INSERT INTO source_chat_sessions(id,source_id,title,created_at,updated_at,instance) VALUES(?1,?2,'Session',?3,?3,?4)", params![sid,src,now(),id()])?;
        let cited = json!([{"label":1,"kind":"source_excerpt","source_id":src,"source_title":"Lighthouse","page":null,"content":OLD,"content_hash":retrieval::hash(OLD)}]);
        db.execute("INSERT INTO source_chat_turns(id,session_id,question,answer,citations,context_truncated,created_at) VALUES(?1,?2,'Question','Answer [1]',?3,0,?4)", params![id(),sid,cited.to_string(),now()])?;
        let session = store::create_session(db, &first, "Notebook session")?["id"].as_str().unwrap().to_owned();
        let cited = json!([{"label":1,"chunk_id":chunk.id,"source_id":src,"source_title":chunk.source_title,"page":null,"content":OLD,"content_hash":chunk.content_hash}]);
        for (role, text, citations) in [("user", "Question", "[]".to_owned()), ("assistant", "Answer [1]", cited.to_string())] {
            db.execute("INSERT INTO messages(id,session_id,role,content,citations,created_at) VALUES(?1,?2,?3,?4,?5,?6)", params![id(),session,role,text,citations,now()])?;
        }
        Ok((src,first,second))
    }).await.unwrap();

    let updated = crate::jobs::fixture_refresh(&state, src.clone(), fixture_fetch)
        .await
        .unwrap();
    assert_eq!(updated["status"], "completed");
    assert_eq!(updated["result"]["changed"], true);
    assert_eq!(updated["source_id"], src);
    let unchanged = crate::jobs::fixture_refresh(&state, src.clone(), fixture_fetch)
        .await
        .unwrap();
    assert_eq!(unchanged["status"], "completed");
    assert_eq!(unchanged["result"]["changed"], false);
    state
        .db(move |db| {
            assert_eq!(store::source_detail(db, &src)?["content"], NEW);
            assert_eq!(store::source(db, &src)?["url"], url);
            assert_eq!(store::source_chunks(db, &src)?[0].content, NEW);
            assert_eq!(store::list_sources(db, &second)?[0]["id"], src);
            assert_eq!(store::job(db, "refresh-job")?["status"], "cancelled");
            for table in ["embeddings", "source_insights"] {
                assert_eq!(
                    db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row
                        .get::<_, i64>(0))?,
                    0
                );
            }
            let bundle = transfer::export(db, &first)?;
            assert_eq!(bundle["version"], 6);
            assert_eq!(
                bundle["sources"][0]["chat_sessions"][0]["turns"][0]["citations"][0]["content"],
                OLD
            );
            let snapshot = &bundle["sessions"][0]["messages"][1]["citations"][0];
            assert_eq!(snapshot["content"], OLD);
            assert!(snapshot["chunk_id"].is_null());
            let mut fresh = Connection::open_in_memory()?;
            store::initialize(&fresh)?;
            let imported = transfer::import(&mut fresh, &bundle)?;
            let exported = transfer::export(&fresh, imported["id"].as_str().unwrap())?;
            assert_eq!(
                exported["sources"][0]["chat_sessions"][0]["turns"][0]["citations"][0]["content"],
                OLD
            );
            assert_eq!(
                exported["sessions"][0]["messages"][1]["citations"][0],
                *snapshot
            );
            assert_eq!(
                fresh.query_row(
                    "SELECT COUNT(*) FROM source_chat_turns WHERE evidence_scope IS NOT NULL",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                0
            );
            Ok(())
        })
        .await
        .unwrap();
    server.abort();
}

#[test]
fn duplicate_refresh_and_late_replies_leave_the_database_unchanged() {
    let mut db = Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    let book = store::create_notebook(&db, "Book", "").unwrap();
    let book = book["id"].as_str().unwrap();
    let make = |db: &mut Connection, text: &str| {
        store::insert_source(
            db,
            book,
            text,
            "web",
            vec![store::Page {
                page: None,
                text: text.into(),
            }],
            Some("https://example.org/".into()),
        )
        .unwrap()
    };
    let source = make(&mut db, OLD);
    let unrelated = make(&mut db, NEW);
    let source_id = source["id"].as_str().unwrap();
    let unrelated_id = unrelated["id"].as_str().unwrap();
    // T03-B: a web source is identified by its address, so taking on text that
    // another address already serves is an ordinary revision. The two sources
    // keep their own IDs and their own bodies.
    let first_revision = web_revision(&db, source_id).unwrap();
    let applied = replace_web_text(&mut db, source_id, &first_revision, NEW.into()).unwrap();
    assert_eq!(applied["changed"], json!(true));
    assert_eq!(
        store::source_detail(&db, source_id).unwrap()["content"],
        NEW
    );
    assert_eq!(
        store::source_detail(&db, unrelated_id).unwrap()["content"],
        NEW
    );
    assert_ne!(source_id, unrelated_id);
    let old_revision = web_revision(&db, source_id).unwrap();
    replace_web_text(
        &mut db,
        source_id,
        &old_revision,
        "First completed update.".into(),
    )
    .unwrap();
    assert_eq!(
        replace_web_text(&mut db, source_id, &old_revision, "Stale update.".into())
            .unwrap_err()
            .status,
        StatusCode::CONFLICT
    );
    assert_eq!(
        store::source_detail(&db, source_id).unwrap()["content"],
        "First completed update."
    );
    let latest = web_revision(&db, source_id).unwrap();
    db.execute("DELETE FROM sources WHERE id=?1", [source_id])
        .unwrap();
    assert_eq!(
        replace_web_text(&mut db, source_id, &latest, "Late update.".into())
            .unwrap_err()
            .status,
        StatusCode::NOT_FOUND
    );
}

#[test]
fn returning_to_a_web_version_keeps_both_citations_openable() {
    let mut db = Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    let assets = tempfile::tempdir().unwrap();
    let book = store::create_notebook(&db, "Book", "").unwrap();
    let book = book["id"].as_str().unwrap();
    let source = store::insert_source(
        &mut db,
        book,
        "Original title",
        "web",
        vec![store::Page {
            page: None,
            text: "Seed version.".into(),
        }],
        Some("https://example.org/cycle".into()),
    )
    .unwrap();
    let source_id = source["id"].as_str().unwrap();
    let version = |db: &Connection| store::current_versions(db).unwrap()[source_id].clone();
    let refresh = |db: &mut Connection, text: &str| {
        let expected = web_revision(db, source_id).unwrap();
        let result = replace_web_text(db, source_id, &expected, text.into()).unwrap();
        assert_eq!(result["changed"], true);
    };
    let save = |db: &Connection, title: &str, chunk: &retrieval::Chunk, version_id: &str| {
        let answer = "Cited result [1]";
        let note = store::create_note(db, book, title, answer, "answer").unwrap();
        let note_id = note["id"].as_str().unwrap();
        let citation = retrieval::source_citation_in_version(1, chunk, Some(version_id));
        crate::note_origins::insert(db, note_id, None, answer, &[citation], &id(), None).unwrap();
        note_id.to_owned()
    };

    let body_a = format!("{}第一次记录的读数为 37 mV。", "前文🧪".repeat(520));
    assert_eq!(
        store::source_version(&db, &version(&db)).unwrap().unwrap()["kind"],
        "parse"
    );
    refresh(&mut db, &body_a);
    let first_version = version(&db);
    let frozen = store::source_version(&db, &first_version).unwrap().unwrap();
    assert_eq!(frozen["kind"], "web");
    let first_chunks = store::source_chunks(&db, source_id).unwrap();
    let first_chunk = first_chunks.last().unwrap();
    assert!(first_chunk.start_char > 0);
    let first_note = save(&db, "First A", first_chunk, &first_version);

    refresh(&mut db, "Version B.");
    db.execute(
        "UPDATE sources SET title='Renamed title',evidence_revision=?1 WHERE id=?2",
        params![id(), source_id],
    )
    .unwrap();
    refresh(&mut db, &body_a);
    assert_eq!(version(&db), first_version);
    let second_chunks = store::source_chunks(&db, source_id).unwrap();
    let second_chunk = second_chunks.last().unwrap();
    let second_note = save(&db, "Second A", second_chunk, &first_version);
    assert_eq!(
        second_chunks
            .iter()
            .map(|chunk| &chunk.id)
            .collect::<Vec<_>>(),
        first_chunks
            .iter()
            .map(|chunk| &chunk.id)
            .collect::<Vec<_>>(),
        "the second refresh of A must republish the archived IDs"
    );
    let mut expected_chunks = first_chunks;
    for chunk in &mut expected_chunks {
        chunk.source_title = "Renamed title".into();
    }
    assert_eq!(
        serde_json::to_value(&second_chunks).unwrap(),
        serde_json::to_value(&expected_chunks).unwrap(),
        "the active parse must republish the archived IDs and structure while retaining its live title"
    );
    assert_eq!(
        store::source_version(&db, &first_version).unwrap().unwrap(),
        frozen
    );

    refresh(&mut db, "Version C.");
    store::reclaim_versions(&db, 10).unwrap();
    let archived_chunk = frozen["chunks"].as_array().unwrap().last().unwrap();
    for note in [&first_note, &second_note] {
        let resolved = crate::citation_resolve::resolve(
            &db,
            assets.path(),
            book,
            crate::citation_resolve::Owner::Note(note.to_owned()),
            1,
        )
        .unwrap();
        assert_eq!(resolved["open_current"], false);
        assert_eq!(resolved["open_version"], true);
        assert_eq!(&resolved["version_chunk"], archived_chunk);
    }
}

// T03-B. The fetch adapter decides what a refresh may publish; a failure must
// leave the stored version exactly as it was.
#[tokio::test]
async fn a_failed_fetch_leaves_the_stored_version_and_its_address_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(&dir.path().join("notebook.sqlite3"), "x".repeat(32)).unwrap();
    let src = state
        .db(|db| {
            let book = store::create_notebook(db, "Book", "")?["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let source = store::insert_source(
                db,
                &book,
                "Lighthouse",
                "web",
                vec![store::Page {
                    page: None,
                    text: OLD.into(),
                }],
                Some("https://example.org/lighthouse".into()),
            )?;
            Ok(source["id"].as_str().unwrap().to_owned())
        })
        .await
        .unwrap();

    let failed = crate::jobs::fixture_refresh(&state, src.clone(), |_url| async {
        Err(crate::ApiError::provider("网页刷新失败；原资料未改动"))
    })
    .await;
    assert!(failed.is_err(), "a failing fetch must not publish");

    state
        .db(move |db| {
            let detail = store::source_detail(db, &src)?;
            // The previous text, its chunks and the address the user asked for
            // are all still readable.
            assert_eq!(detail["content"], OLD);
            assert_eq!(store::source(db, &src)?["url"], "https://example.org/lighthouse");
            assert_eq!(store::source_chunks(db, &src)?[0].content, OLD);
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn a_revision_of_the_same_address_keeps_the_source_id_and_records_the_final_address() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(&dir.path().join("notebook.sqlite3"), "x".repeat(32)).unwrap();
    let src = state
        .db(|db| {
            let book = store::create_notebook(db, "Book", "")?["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let source = store::insert_source(
                db,
                &book,
                "Lighthouse",
                "web",
                vec![store::Page {
                    page: None,
                    text: OLD.into(),
                }],
                Some("https://example.org/lighthouse".into()),
            )?;
            Ok(source["id"].as_str().unwrap().to_owned())
        })
        .await
        .unwrap();

    let updated = crate::jobs::fixture_refresh(&state, src.clone(), |url| async move {
        Ok(providers::WebContent {
            text: NEW.to_owned(),
            url: format!("{url}?landed=1"),
            title: None,
            media_kind: None,
            cues: Vec::new(),
            media_note: None,
        })
    })
    .await
    .unwrap();
    assert_eq!(updated["status"], "completed");
    assert_eq!(updated["result"]["changed"], true);

    state
        .db(move |db| {
            let detail = store::source_detail(db, &src)?;
            assert_eq!(detail["content"], NEW);
            // The requested address is what a later refresh replays.
            assert_eq!(
                store::source(db, &src)?["url"],
                "https://example.org/lighthouse"
            );
            // Where this fetch actually landed is kept for review.
            assert_eq!(
                store::source(db, &src)?["final_url"],
                "https://example.org/lighthouse?landed=1"
            );
            Ok(())
        })
        .await
        .unwrap();
}
