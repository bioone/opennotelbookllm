//! T07-C. The template chat reads vectors *in scope*: the candidate set is the
//! filter in the statement, and the ranking is unchanged.
//!
//! What each test shows, and what it does not:
//!
//! * [`the_three_vector_reads_are_scoped_in_the_statement`] is a text assertion
//!   on the statements the three reads prepare: the record filter is inside the
//!   query, next to the fingerprint, and no candidate text is read with the
//!   vectors. It shows the filter is *in* the statement; it does not show the
//!   chat uses it.
//! * [`the_template_chat_ranks_with_the_previous_algorithm`] computes the
//!   expected ranking with the previous implementation itself (kept here as the
//!   oracle: fingerprint-wide reads, Rust-side id filter, same fusion) and
//!   compares it with the ids the chat actually sent to the model. It shows the
//!   replacement is row-for-row equivalent for the same input. It cannot show
//!   result quality: there is no relevance gold set here.
//! * [`out_of_scope_vectors_change_nothing`] is the negative control for the
//!   scope: out-of-scope rows with a *higher* similarity than every in-scope row
//!   must not move the ranking, and a corrupt out-of-scope row must not turn the
//!   ranking into a text fallback. It also asserts those rows are visible to the
//!   previous statements, so the control is not vacuous.
//! * [`the_scope_filter_is_what_reduces_the_read`] counts the rows each read
//!   materializes, before and after, with the statement text the two
//!   implementations actually prepare.
//!
//! Run just this file:
//!
//! ```text
//! cargo test --locked -p open-notebook-core --test chat_vector_scope -- --nocapture
//! ```

mod support;

use axum::{
    Json, Router,
    extract::State,
    routing::post,
};
use open_notebook_core::{AppState, api, providers, retrieval, store};
use retrieval::Chunk;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

const EMBEDDING_MODEL: &str = "chat-scope-embed";
/// Every in-scope source text carries the query term; the vectors decide the
/// rest.
const QUESTION: &str = "alpha";
/// `notebook_chat::run` ranks at most this many passages.
const CHAT_LIMIT: usize = 12;

// ---------------------------------------------------------------------------
// A local provider serving both halves of one chat turn
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct MockState {
    query: Arc<Vec<f64>>,
    embeddings: Arc<AtomicUsize>,
}

/// One OpenAI-compatible endpoint: `/v1/embeddings` answers with the query
/// vector the test chose, `/v1/chat/completions` with an answer that cites the
/// first passage. Only the query is ever embedded, and the test writes the
/// document vectors itself, so the dense ranking is the test's decision.
struct Provider {
    base_url: String,
    state: MockState,
}

impl Provider {
    async fn start(query: Vec<f64>) -> Self {
        let state = MockState {
            query: Arc::new(query),
            embeddings: Arc::new(AtomicUsize::new(0)),
        };
        let app = Router::new()
            .route("/v1/embeddings", post(embed))
            .route("/v1/chat/completions", post(chat))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("an ephemeral local port");
        let port = listener.local_addr().expect("the bound address").port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            state,
        }
    }

    fn vector(&self) -> Vec<f64> {
        self.state.query.as_ref().clone()
    }

    fn embeddings(&self) -> usize {
        self.state.embeddings.load(Ordering::SeqCst)
    }

    /// The body `POST /api/providers` accepts.
    fn body(&self) -> Value {
        json!({
            "name": "Local chat fixture",
            "kind": "openai",
            "base_url": self.base_url,
            "chat_model": "fixture-chat",
            "embedding_model": EMBEDDING_MODEL,
            "is_default": true,
        })
    }
}

async fn embed(State(state): State<MockState>, Json(body): Json<Value>) -> Json<Value> {
    state.embeddings.fetch_add(1, Ordering::SeqCst);
    let inputs = body["input"].as_array().cloned().unwrap_or_default();
    let data = inputs
        .iter()
        .enumerate()
        .map(|(index, _)| json!({"index": index, "embedding": state.query.as_ref()}))
        .collect::<Vec<_>>();
    Json(json!({"data": data}))
}

async fn chat() -> Json<Value> {
    Json(json!({"choices":[{"message":{"content":"记录显示读数 [1]。"},"finish_reason":"stop"}]}))
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/// label, title, text, and the source_context level the chat request gives it.
const SOURCES: [(&str, &str, &str, &str); 5] = [
    ("full", "Full carrier", "alpha full carrier reading", "full"),
    (
        "ins",
        "Insight carrier",
        "alpha insight carrier reading",
        "insights",
    ),
    ("ex1", "Excluded one", "alpha excluded one reading", "excluded"),
    ("ex2", "Excluded two", "alpha excluded two reading", "excluded"),
    (
        "poison",
        "Poison carrier",
        "alpha poison carrier reading",
        "excluded",
    ),
];

/// label, owning source, title, content, and the cosine between its vector and
/// the query vector. The in-scope insight deliberately carries no query term, so
/// it can only arrive through the dense half.
const INSIGHTS: [(&str, &str, &str, &str, f64); 5] = [
    ("i_full", "full", "Insight of full", "读数来自满范围资料", 0.75),
    ("i_ins", "ins", "Insight of insights", "沉默的洞见读数", 0.65),
    ("i_ex1", "ex1", "Insight of excluded", "alpha excluded insight", 0.99),
    ("i_ex2", "ex2", "Insight of excluded two", "alpha second excluded insight", 0.98),
    ("i_poison", "poison", "Insight of poison", "alpha poison insight", 0.0),
];

/// label, title, content, cosine. `in` is the selected note; the other two are
/// in the same notebook but outside the request's selection.
const NOTES: [(&str, &str, &str, f64); 3] = [
    ("in", "范围笔记", "这份笔记说明了记录读数", 0.85),
    ("out", "范围外笔记", "alpha 范围外笔记", 0.95),
    ("poison", "毒笔记", "alpha 毒笔记", 0.0),
];

/// A unit-length vector whose cosine with the query vector `[1,0,0,0]` is
/// exactly `cosine`, so a test decides the dense ranking itself.
fn unit_vector(cosine: f64) -> Vec<f64> {
    let orthogonal = (1.0 - cosine * cosine).max(0.0).sqrt();
    vec![cosine, orthogonal, 0.0, 0.0]
}

/// A row whose stored `dimensions` column disagrees with the vector it carries:
/// the shape an interrupted or half-written index leaves behind. Written
/// *outside* the request's scope, it must never be read; read, it must refuse
/// the ranking rather than be silently dropped.
const CORRUPT_DIMENSIONS: i64 = 8;

struct Workspace {
    _dir: tempfile::TempDir,
    app: axum::Router,
    db_path: PathBuf,
    notebook_id: String,
    session_id: String,
    /// label -> id, for sources, insights and notes.
    sources: BTreeMap<String, String>,
    insights: BTreeMap<String, String>,
    notes: BTreeMap<String, String>,
    fingerprint: String,
}

impl Workspace {
    async fn open(provider: &Provider) -> Self {
        let dir = tempfile::tempdir().expect("a temporary workspace");
        let db_path = dir.path().join("core.db");
        let state = AppState::open(&db_path, support::TOKEN.to_owned()).expect("the workspace opens");
        let app = api::router(state);
        let notebook = support::ok(&app, "POST", "/api/notebooks", json!({"name": "Chat scope"})).await;
        let notebook_id = notebook["id"].as_str().expect("a notebook id").to_owned();

        let mut sources = BTreeMap::new();
        for (label, title, text, _) in SOURCES {
            let created = support::ok(
                &app,
                "POST",
                "/api/sources",
                json!({
                    "title": title,
                    "kind": "text",
                    "content": text,
                    "notebook_id": notebook_id,
                }),
            )
            .await;
            sources.insert(label.to_owned(), created["id"].as_str().unwrap().to_owned());
        }

        // Insights are written through the desktop-only import entry, so the
        // fixture needs no model call and no transformation.
        let mut insights = BTreeMap::new();
        for (label, source, title, content, _) in INSIGHTS {
            let created = support::ok(
                &app,
                "POST",
                &format!("/api/sources/{}/imported-insights", sources[source]),
                json!({"title": title, "content": content}),
            )
            .await;
            insights.insert(label.to_owned(), created["id"].as_str().unwrap().to_owned());
        }

        let mut notes = BTreeMap::new();
        for (label, title, content, _) in NOTES {
            let created = support::ok(
                &app,
                "POST",
                "/api/notes",
                json!({"notebook_id": notebook_id, "title": title, "content": content}),
            )
            .await;
            notes.insert(label.to_owned(), created["id"].as_str().unwrap().to_owned());
        }

        let provider_value = support::ok(&app, "POST", "/api/providers", provider.body()).await;
        let fingerprint = providers::fingerprint(&provider_value);
        let session = support::ok(
            &app,
            "POST",
            "/api/sessions",
            json!({"notebook_id": notebook_id, "title": "Scope fixture"}),
        )
        .await;
        let session_id = session["id"].as_str().expect("a session id").to_owned();

        // The production rows an embed job writes, written here directly with the
        // production encoder, into the same tables and columns.
        {
            let db = Connection::open(&db_path).expect("a second connection");
            for (label, title, _, _) in SOURCES {
                let source_id = &sources[label];
                let vector = match label {
                    "full" => unit_vector(0.9),
                    "ins" => unit_vector(0.7),
                    "ex1" => unit_vector(0.99),
                    "ex2" => unit_vector(0.98),
                    _ => vec![0.11, 0.22, 0.33],
                };
                let dimensions = if label == "poison" {
                    CORRUPT_DIMENSIONS
                } else {
                    vector.len() as i64
                };
                let chunks = store::source_chunks(&db, source_id).expect("the source chunks");
                assert_eq!(chunks.len(), 1, "{title} must be one chunk for this fixture");
                for chunk in chunks {
                    db.execute(
                        "INSERT INTO embeddings(chunk_id,fingerprint,dimensions,vector) VALUES(?1,?2,?3,?4)",
                        params![
                            &chunk.id,
                            &fingerprint,
                            dimensions,
                            retrieval::encode_vector(&vector).unwrap()
                        ],
                    )
                    .expect("the fixture vector is written");
                }
            }
            for (label, _, _, content, cosine) in INSIGHTS {
                let insight_id = &insights[label];
                let revision: String = db
                    .query_row(
                        "SELECT index_revision FROM source_insights WHERE id=?1",
                        [insight_id],
                        |row| row.get(0),
                    )
                    .expect("the insight index revision");
                let vector = if label == "i_poison" {
                    vec![0.11, 0.22, 0.33]
                } else {
                    unit_vector(cosine)
                };
                let dimensions = if label == "i_poison" {
                    CORRUPT_DIMENSIONS
                } else {
                    vector.len() as i64
                };
                db.execute(
                    "INSERT INTO record_embeddings(kind,record_id,revision,fingerprint,ordinal,content,dimensions,vector)
                     VALUES('insight',?1,?2,?3,0,?4,?5,?6)",
                    params![
                        insight_id,
                        &revision,
                        &fingerprint,
                        content,
                        dimensions,
                        retrieval::encode_vector(&vector).unwrap()
                    ],
                )
                .expect("the insight vector is written");
            }
            for (label, _, content, cosine) in NOTES {
                let note_id = &notes[label];
                let revision: String = db
                    .query_row(
                        "SELECT index_revision FROM notes WHERE id=?1",
                        [note_id],
                        |row| row.get(0),
                    )
                    .expect("the note index revision");
                let vector = if label == "poison" {
                    vec![0.11, 0.22, 0.33]
                } else {
                    unit_vector(cosine)
                };
                let dimensions = if label == "poison" {
                    CORRUPT_DIMENSIONS
                } else {
                    vector.len() as i64
                };
                db.execute(
                    "INSERT INTO record_embeddings(kind,record_id,revision,fingerprint,ordinal,content,dimensions,vector)
                     VALUES('note',?1,?2,?3,0,?4,?5,?6)",
                    params![
                        note_id,
                        &revision,
                        &fingerprint,
                        content,
                        dimensions,
                        retrieval::encode_vector(&vector).unwrap()
                    ],
                )
                .expect("the note vector is written");
            }
        }

        Self {
            _dir: dir,
            app,
            db_path,
            notebook_id,
            session_id,
            sources,
            insights,
            notes,
            fingerprint,
        }
    }

    fn db(&self) -> Connection {
        Connection::open(&self.db_path).expect("a connection to the workspace")
    }

    fn id(&self, map: &BTreeMap<String, String>, label: &str) -> String {
        map[label].clone()
    }

    /// The `source_context` the request sends: every source named, so the
    /// excluded ones are excluded by the request rather than by omission.
    fn source_context(&self) -> Value {
        let mut context = serde_json::Map::new();
        for (label, _, _, level) in SOURCES {
            context.insert(self.sources[label].clone(), json!(level));
        }
        Value::Object(context)
    }

    /// The chat turn under test: retrieval mode, the selected sources and the
    /// one selected note.
    fn request(&self, message: &str) -> Value {
        json!({
            "session_id": self.session_id,
            "message": message,
            "mode": "retrieval",
            "source_context": self.source_context(),
            "note_ids": [self.notes["in"]],
        })
    }

    /// The texts the request's selection makes candidates, exactly as
    /// `evidence::chat_evidence` builds them: full sources contribute their
    /// chunks, every non-excluded source contributes its insights, and the
    /// selected notes contribute their passages.
    fn candidates(&self, db: &Connection) -> Vec<Chunk> {
        let mut candidates = Vec::new();
        for (label, _, _, level) in SOURCES {
            if level == "excluded" {
                continue;
            }
            let source_id = &self.sources[label];
            let title: String = db
                .query_row("SELECT title FROM sources WHERE id=?1", [source_id], |row| {
                    row.get(0)
                })
                .expect("the source title");
            if level == "full" {
                candidates.extend(store::source_chunks(db, source_id).expect("the source chunks"));
            }
            let mut stmt = db
                .prepare("SELECT id,title,content FROM source_insights WHERE source_id=?1")
                .expect("the insight query");
            let entries = stmt
                .query_map([source_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .expect("the insight rows")
                .collect::<std::result::Result<Vec<_>, _>>()
                .expect("the insight rows are readable");
            for (id, insight_title, content) in entries {
                candidates.push(Chunk {
                    id: format!("insight:{id}"),
                    source_id: source_id.clone(),
                    source_title: format!("{title} · {insight_title}"),
                    content_hash: retrieval::hash(&content),
                    start_char: 0,
                    end_char: content.chars().count() as i64,
                    content,
                    page: None,
                    ordinal: 0,
                    score: None,
                });
            }
        }
        // The selected note, as `evidence::append_notes` builds it: one passage
        // here, ranked under the note's own excerpt key.
        let note_id = &self.notes["in"];
        let (title, content): (String, String) = db
            .query_row("SELECT title,content FROM notes WHERE id=?1", [note_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .expect("the note");
        let text = if content.trim().is_empty() {
            title.clone()
        } else {
            content
        };
        let mut passages = retrieval::chunk_pages(
            note_id,
            &title,
            &[store::Page {
                page: None,
                text,
            }],
        );
        for passage in &mut passages {
            passage.id = format!("note:{note_id}:{}", passage.start_char);
        }
        candidates.extend(passages);
        candidates
    }
}

// ---------------------------------------------------------------------------
// The previous implementation, kept as the oracle
// ---------------------------------------------------------------------------

/// The three statements the previous implementation prepared, verbatim. They
/// are here so the row counts and the ranking can be recomputed from the code
/// this ticket replaced, not from a description of it.
mod previous {
    const SOURCE_ROWS: &str = "SELECT chunk_id,vector,dimensions FROM embeddings WHERE fingerprint=?1";
    const NOTE_ROWS: &str = "SELECT e.record_id,e.ordinal,e.vector,e.dimensions
         FROM record_embeddings e
         JOIN notes n ON n.id=e.note_id AND n.index_revision=e.revision
         WHERE e.kind='note' AND e.fingerprint=?1";
    const INSIGHT_ROWS: &str = "SELECT e.record_id,e.vector,e.dimensions
         FROM record_embeddings e
         JOIN source_insights i ON i.id=e.insight_id AND i.index_revision=e.revision
         JOIN sources s ON s.id=i.source_id WHERE s.status='ready' AND e.fingerprint=?1
         ORDER BY e.ordinal";

    /// Rows each statement materializes for one fingerprint, before the Rust-side
    /// id filter removes any of them.
    pub fn row_counts(db: &rusqlite::Connection, fingerprint: &str) -> (usize, usize, usize) {
        let count = |sql: &str| -> usize {
            let mut stmt = db.prepare(sql).expect("a previous statement");
            let mut rows = stmt.query([fingerprint]).expect("the statement runs");
            let mut count = 0usize;
            while rows.next().expect("a row").is_some() {
                count += 1;
            }
            count
        };
        (
            count(SOURCE_ROWS),
            count(NOTE_ROWS),
            count(INSIGHT_ROWS),
        )
    }

    /// The maps the previous dense half read: every row of the fingerprint is
    /// materialized, then the candidate ids keep the ones in scope.
    pub fn vectors(
        db: &rusqlite::Connection,
        fingerprint: &str,
        candidates: &[super::Chunk],
    ) -> (
        std::collections::HashMap<String, Vec<f64>>,
        std::collections::HashMap<String, Vec<Vec<f64>>>,
    ) {
        let mut source_chunk_ids = std::collections::HashSet::new();
        let mut note_chunk_keys = std::collections::HashMap::<(String, i64), String>::new();
        let mut insight_ids = std::collections::HashSet::<String>::new();
        for chunk in candidates {
            if chunk.id.starts_with("note:") {
                note_chunk_keys.insert((chunk.source_id.clone(), chunk.ordinal), chunk.id.clone());
            } else if let Some(insight_id) = chunk.id.strip_prefix("insight:") {
                insight_ids.insert(insight_id.to_owned());
            } else {
                source_chunk_ids.insert(chunk.id.clone());
            }
        }
        let mut result = std::collections::HashMap::<String, Vec<f64>>::new();
        let mut insight_map = std::collections::HashMap::<String, Vec<Vec<f64>>>::new();
        if !source_chunk_ids.is_empty() {
            let mut stmt = db.prepare(SOURCE_ROWS).expect("the source statement");
            let rows = stmt
                .query_map([fingerprint], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })
                .expect("the source rows")
                .collect::<std::result::Result<Vec<_>, _>>()
                .expect("the source rows are readable");
            for (id, raw, dimension) in rows {
                if source_chunk_ids.contains(&id) {
                    let vector = super::retrieval::decode_vector(&raw).expect("a decoded vector");
                    if vector.len() as i64 == dimension {
                        result.insert(id, vector);
                    }
                }
            }
        }
        if !note_chunk_keys.is_empty() {
            let mut stmt = db.prepare(NOTE_ROWS).expect("the note statement");
            let rows = stmt
                .query_map([fingerprint], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                })
                .expect("the note rows")
                .collect::<std::result::Result<Vec<_>, _>>()
                .expect("the note rows are readable");
            for (note_id, ordinal, raw, dimension) in rows {
                if let Some(chunk_id) = note_chunk_keys.get(&(note_id, ordinal)) {
                    let vector = super::retrieval::decode_vector(&raw).expect("a decoded vector");
                    if vector.len() as i64 == dimension {
                        result.insert(chunk_id.clone(), vector);
                    }
                }
            }
        }
        if !insight_ids.is_empty() {
            let mut stmt = db.prepare(INSIGHT_ROWS).expect("the insight statement");
            let rows = stmt
                .query_map([fingerprint], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })
                .expect("the insight rows")
                .collect::<std::result::Result<Vec<_>, _>>()
                .expect("the insight rows are readable");
            for (insight_id, raw, dimension) in rows {
                if insight_ids.contains(&insight_id) {
                    let vector = super::retrieval::decode_vector(&raw).expect("a decoded vector");
                    if vector.len() as i64 == dimension {
                        insight_map.entry(insight_id).or_default().push(vector);
                    }
                }
            }
        }
        (result, insight_map)
    }

    /// The previous dense list: strictly positive similarity, and every passage
    /// of an insight takes the best similarity of that insight's passages.
    pub fn dense(
        candidates: &[super::Chunk],
        vectors: &std::collections::HashMap<String, Vec<f64>>,
        insights: &std::collections::HashMap<String, Vec<Vec<f64>>>,
        query: &[f64],
    ) -> Vec<super::Chunk> {
        let mut dense = Vec::new();
        for mut chunk in candidates.to_vec() {
            if let Some(vector) = vectors.get(&chunk.id) {
                if vector.len() != query.len() {
                    continue;
                }
                if let Some(similarity) =
                    super::retrieval::cosine(vector, query).filter(|score| *score > 0.0)
                {
                    chunk.score = Some(similarity);
                    dense.push(chunk);
                }
            } else if let Some(insight_id) = chunk.id.strip_prefix("insight:")
                && let Some(passages) = insights.get(insight_id)
            {
                let mut best = None::<f64>;
                for vector in passages {
                    if vector.len() != query.len() {
                        continue;
                    }
                    if let Some(similarity) =
                        super::retrieval::cosine(vector, query).filter(|score| *score > 0.0)
                    {
                        best = Some(best.map_or(similarity, |current| current.max(similarity)));
                    }
                }
                if let Some(similarity) = best {
                    chunk.score = Some(similarity);
                    dense.push(chunk);
                }
            }
        }
        dense
    }
}

/// The ranking the previous implementation produced for these candidates.
fn previous_ranking(
    db: &Connection,
    fingerprint: &str,
    query: &[f64],
    candidates: Vec<Chunk>,
) -> Vec<Chunk> {
    let sparse = retrieval::bm25(
        &candidates,
        QUESTION,
        retrieval::hybrid_sparse_limit(CHAT_LIMIT),
    );
    let (vectors, insights) = previous::vectors(db, fingerprint, &candidates);
    let dense = previous::dense(&candidates, &vectors, &insights, query);
    retrieval::fuse(sparse, dense, CHAT_LIMIT)
}

fn ids(chunks: &[Chunk]) -> Vec<String> {
    chunks.iter().map(|chunk| chunk.id.clone()).collect()
}

/// The ids the chat sent to the model, in the order the plan labelled them.
fn evidence_ids(response: &Value) -> Vec<String> {
    response["context_plan"]["evidence_chunk_ids"]
        .as_array()
        .unwrap_or_else(|| panic!("a context plan with evidence ids: {response}"))
        .iter()
        .map(|id| id.as_str().expect("a chunk id").to_owned())
        .collect()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// The record filter is inside the three statements, next to the fingerprint;
/// none of them reads candidate text with the vectors.
#[test]
fn the_three_vector_reads_are_scoped_in_the_statement() {
    let source = store::scoped_vectors_statement("source", Some(2)).expect("a source statement");
    assert!(
        source.contains("AND s.id IN (?,?)"),
        "the selected sources are the statement's own filter: {source}"
    );
    assert!(
        source.contains("e.fingerprint=?2"),
        "the fingerprint still narrows the read: {source}"
    );
    assert!(
        source.contains("s.status='ready'"),
        "only a ready source is indexed: {source}"
    );
    assert!(!source.contains("c.content"), "no candidate text: {source}");

    let note = store::scoped_vectors_statement("note", Some(1)).expect("a note statement");
    assert!(note.contains("AND n.id IN (?)"), "{note}");
    assert!(
        note.contains("n.index_revision=e.revision"),
        "a stale revision must not be read: {note}"
    );
    assert!(!note.contains("e.content"), "no passage text: {note}");

    let insight = store::scoped_vectors_statement("insight", Some(1)).expect("an insight statement");
    assert!(insight.contains("AND i.id IN (?)"), "{insight}");
    assert!(
        insight.contains("i.index_revision=e.revision"),
        "a stale revision must not be read: {insight}"
    );
    assert!(!insight.contains("e.content"), "no passage text: {insight}");

    // Without a selection the statement keeps only the fingerprint and the
    // notebook scope: that is the shape the chat used to run, and the shape the
    // per-record selection has to remove.
    let unfiltered = store::scoped_vectors_statement("source", None).expect("a source statement");
    assert!(!unfiltered.contains("AND s.id IN (?,"), "{unfiltered}");
    assert_eq!(
        store::scoped_vectors_statement("source", Some(1))
            .expect("a source statement")
            .matches("AND s.id IN (")
            .count(),
        1,
        "one selection filter, and it names the record column"
    );
    assert!(
        store::scoped_vectors_statement("unknown", None).is_none(),
        "an unknown kind has no statement"
    );
}

/// The replacement is equivalent: the ids the chat ranks, in order, are the ids
/// the previous implementation ranked for the same request.
#[tokio::test]
async fn the_template_chat_ranks_with_the_previous_algorithm() {
    let provider = Provider::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&provider).await;
    let db = workspace.db();
    let candidates = workspace.candidates(&db);
    let expected = previous_ranking(
        &db,
        &workspace.fingerprint,
        &provider.vector(),
        candidates.clone(),
    );
    assert_eq!(
        expected.len(),
        4,
        "the fixture must have four in-scope candidates: {:?}",
        ids(&expected)
    );
    // Both halves must be able to reach a passage, or this would not exercise
    // the fusion at all: the full source's chunk is the only sparse hit, and the
    // note and the two insights only have a vector.
    let sparse = retrieval::bm25(
        &candidates,
        QUESTION,
        retrieval::hybrid_sparse_limit(CHAT_LIMIT),
    );
    assert_eq!(sparse.len(), 1, "one candidate carries the query term");
    assert!(
        expected
            .iter()
            .all(|chunk| chunk.score.is_some_and(|score| score > 0.0)),
        "every fused passage keeps its fused score: {:?}",
        ids(&expected)
    );

    let response = support::ok(
        &workspace.app,
        "POST",
        "/api/chat",
        workspace.request(QUESTION),
    )
    .await;
    assert_eq!(
        response["retrieval_mode"],
        json!("hybrid"),
        "the dense half ran and was usable: {response}"
    );
    assert_eq!(
        evidence_ids(&response),
        ids(&expected),
        "the chat's ranking must be the previous implementation's ranking: {response}"
    );
    assert_eq!(
        provider.embeddings(),
        1,
        "the query is embedded once per turn"
    );
}

/// The negative control for the scope: rows outside the request's selection
/// cannot move the ranking, cannot turn it into a fallback, and are provably
/// visible to the statements the previous implementation ran.
#[tokio::test]
async fn out_of_scope_vectors_change_nothing() {
    let provider = Provider::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&provider).await;
    let db = workspace.db();
    let candidates = workspace.candidates(&db);

    // The control is only meaningful if the previous statements really do read
    // the poisoned and high-similarity rows: five source rows, three note rows
    // and five insight rows belong to this fingerprint.
    assert_eq!(
        previous::row_counts(&db, &workspace.fingerprint),
        (5, 3, 5),
        "the previous reads materialize every row of the fingerprint"
    );
    assert_eq!(
        (
            scoped_rows(&db, "source", &[workspace.sources["full"].clone()], &workspace.fingerprint),
            scoped_rows(&db, "note", &[workspace.notes["in"].clone()], &workspace.fingerprint),
            scoped_rows(
                &db,
                "insight",
                &[workspace.insights["i_full"].clone(), workspace.insights["i_ins"].clone()],
                &workspace.fingerprint
            ),
        ),
        (1, 1, 2),
        "the scoped reads see only the request's selection"
    );

    let expected = previous_ranking(&db, &workspace.fingerprint, &provider.vector(), candidates);
    let response = support::ok(
        &workspace.app,
        "POST",
        "/api/chat",
        workspace.request(QUESTION),
    )
    .await;
    assert_eq!(response["retrieval_mode"], json!("hybrid"), "{response}");
    assert_eq!(
        evidence_ids(&response),
        ids(&expected),
        "an out-of-scope vector must not reach the ranking: {response}"
    );
    // Nothing outside the selection can appear, whatever its similarity: the
    // excluded sources hold the strongest vectors in the fixture.
    let seen = evidence_ids(&response).into_iter().collect::<std::collections::HashSet<_>>();
    for label in ["i_ex1", "i_ex2", "i_poison"] {
        assert!(
            !seen.contains(&format!("insight:{}", workspace.insights[label])),
            "{label}'s insight must stay out of the turn: {response}"
        );
    }
    for label in ["out", "poison"] {
        assert!(
            !seen
                .iter()
                .any(|id| id.starts_with(&format!("note:{}:", workspace.notes[label]))),
            "{label}'s note must stay out of the turn: {response}"
        );
    }
}

/// Rows the scoped statement returns for one kind and one selection: the same
/// statement `store::scoped_vectors` prepares, run with the same parameters.
fn scoped_rows(db: &Connection, kind: &str, selection: &[String], fingerprint: &str) -> usize {
    let sql = store::scoped_vectors_statement(kind, Some(selection.len()))
        .unwrap_or_else(|| panic!("a {kind} statement"));
    let mut stmt = db.prepare(&sql).expect("the statement prepares");
    let params = std::iter::once(None::<&str>)
        .chain(std::iter::once(Some(fingerprint)))
        .chain(selection.iter().map(|id| Some(id.as_str())))
        .collect::<Vec<_>>();
    let mut rows = stmt
        .query(rusqlite::params_from_iter(params.iter()))
        .expect("the statement runs");
    let mut count = 0usize;
    while rows.next().expect("a row").is_some() {
        count += 1;
    }
    count
}

/// The read a request pays for follows the selection, on all three sites.
#[tokio::test]
async fn the_scope_filter_is_what_reduces_the_read() {
    let provider = Provider::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&provider).await;
    let db = workspace.db();
    let (sources, notes, insights) = previous::row_counts(&db, &workspace.fingerprint);
    let scoped = (
        scoped_rows(
            &db,
            "source",
            &[workspace.sources["full"].clone()],
            &workspace.fingerprint,
        ),
        scoped_rows(
            &db,
            "note",
            &[workspace.notes["in"].clone()],
            &workspace.fingerprint,
        ),
        scoped_rows(
            &db,
            "insight",
            &[
                workspace.insights["i_full"].clone(),
                workspace.insights["i_ins"].clone(),
            ],
            &workspace.fingerprint,
        ),
    );
    println!(
        "{}",
        json!({
            "event": "chat_scope_rows",
            "fixture": "chat_scope",
            "previous": {"source": sources, "note": notes, "insight": insights},
            "scoped": {"source": scoped.0, "note": scoped.1, "insight": scoped.2},
        })
    );
    assert!(scoped.0 < sources, "the source read must shrink");
    assert!(scoped.1 < notes, "the note read must shrink");
    assert!(scoped.2 < insights, "the insight read must shrink");
    assert_eq!((sources, notes, insights), (5, 3, 5));
    assert_eq!(scoped, (1, 1, 2));
    assert!(
        workspace
            .db()
            .path()
            .is_some_and(|path| path.ends_with("core.db"))
    );
    assert!(Path::new(&workspace.db_path).exists());
}
