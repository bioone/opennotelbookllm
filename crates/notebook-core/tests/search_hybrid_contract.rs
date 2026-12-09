//! T07-B. Library search has a real hybrid ranking, and that ranking is the
//! notebook chat's definition rather than a second one.
//!
//! What each test shows, and what it does not:
//!
//! * [`hybrid_ranking_is_the_chat_fusion_over_the_same_two_lists`] computes the
//!   expected fused order from the public pieces (`retrieval::bm25`,
//!   `retrieval::cosine`, `retrieval::fuse`) over the same corpus and the same
//!   vectors the server reads, then compares it with the HTTP response hit by
//!   hit, score by score. It shows the server's hybrid *is* the RRF fusion with
//!   chat's over-fetch and threshold. It cannot show result quality: there is no
//!   relevance gold set here.
//! * [`explain_is_opt_in_and_reports_the_path_that_ran`] pins the receipt shape
//!   and, just as important, pins that a request without `explain` keeps exactly
//!   the response keys it had before.
//! * [`hybrid_and_vector_mode_use_their_documented_thresholds`] is the reason
//!   hybrid exists: a passage the dense side of the *library* vector page
//!   rejects still participates in the chat-defined fusion.
//! * [`hybrid_falls_back_to_text_and_says_so`] checks the four fallbacks use
//!   chat's mode names and rank the same rows text mode ranks.
//!
//! Run just this file:
//!
//! ```text
//! cargo test --locked -p open-notebook-core --test search_hybrid_contract -- --nocapture
//! ```

mod support;

use open_notebook_core::{AppState, api, providers, retrieval, store};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

const EMBEDDING_MODEL: &str = "retrieval-arch-embed";
const QUERY: &str = "alpha";
/// The page size every request in this file uses.
const LIMIT: usize = 20;

/// The corpus. Every row is one source with exactly one chunk, so a hit is a
/// source and grouping cannot hide anything. `cosine` is the similarity between
/// the vector written for that chunk and the vector the mock returns for the
/// query, and it is distinct per row so no fused score can tie.
const CORPUS: [(&str, &str, &str, usize, f64); 7] = [
    // label, leading text, filler, filler repeats, cosine
    ("s1", "alpha quartz seam", "", 0, 1.0),
    ("s2", "alpha", "basalt", 4, 0.7),
    ("s3", "alpha", "cinder", 7, 0.9),
    ("s4", "alpha", "dolomite", 10, 0.3),
    ("s5", "alpha", "ember", 13, 0.5),
    ("s6", "alpha", "feldspar", 16, 0.1),
    ("s7", "alpha", "gneiss", 20, 0.0),
];

fn text_of(leading: &str, filler: &str, repeats: usize) -> String {
    if filler.is_empty() {
        return leading.to_owned();
    }
    format!("{leading} {}", vec![filler; repeats].join(" "))
}

/// A unit-length vector whose cosine with the query vector `[1,0,0,0]` is
/// exactly `cosine`, so a test decides the dense ranking itself.
fn unit_vector(cosine: f64) -> Vec<f64> {
    let orthogonal = (1.0 - cosine * cosine).max(0.0).sqrt();
    vec![cosine, orthogonal, 0.0, 0.0]
}

/// A full provider body with another embedding model. The endpoint replaces a
/// provider, so an update has to carry every field, not only the one changing.
fn provider_body(workspace: &Workspace, embedding_model: &str) -> Value {
    let existing = workspace.provider.as_ref().expect("the fixture has a provider");
    json!({
        "id": existing["id"],
        "name": existing["name"],
        "kind": "openai",
        "base_url": existing["base_url"],
        "chat_model": "fixture-chat",
        "embedding_model": embedding_model,
        "is_default": true,
    })
}

struct Workspace {
    _dir: tempfile::TempDir,
    app: axum::Router,
    db_path: PathBuf,
    notebook_id: String,
    /// label -> source id, in corpus order.
    sources: BTreeMap<String, String>,
    /// chunk id -> (vector, cosine), for the expectation computed in the test.
    vectors: BTreeMap<String, (Vec<f64>, f64)>,
    local: BTreeMap<String, retrieval::Chunk>,
    provider: Option<Value>,
    fingerprint: String,
}

impl Workspace {
    async fn open(mock: &support::EmbedMock, with_provider: bool) -> Self {
        let dir = tempfile::tempdir().expect("a temporary workspace");
        let db_path = dir.path().join("core.db");
        let state = AppState::open(&db_path, support::TOKEN.to_owned()).expect("the workspace opens");
        let app = api::router(state);
        let notebook = support::ok(&app, "POST", "/api/notebooks", json!({"name": "Retrieval fixture"})).await;
        let notebook_id = notebook["id"].as_str().expect("a notebook id").to_owned();

        let mut sources = BTreeMap::new();
        for (label, leading, filler, repeats, _) in CORPUS {
            let created = support::ok(
                &app,
                "POST",
                "/api/sources",
                json!({
                    "title": format!("Record {label}"),
                    "kind": "text",
                    "content": text_of(leading, filler, repeats),
                    "notebook_id": notebook_id,
                }),
            )
            .await;
            sources.insert(label.to_owned(), created["id"].as_str().unwrap().to_owned());
        }

        // The provider is what decides the fingerprint the vectors belong to, so
        // it is created first and the fingerprint is read back from the API
        // rather than assumed.
        let provider = if with_provider {
            Some(support::ok(&app, "POST", "/api/providers", mock.provider(EMBEDDING_MODEL)).await)
        } else {
            None
        };
        let fingerprint = provider
            .as_ref()
            .map(|value| {
                assert_eq!(value["base_url"], json!(mock.base_url), "the API keeps the address");
                providers::fingerprint(value)
            })
            .unwrap_or_else(|| providers::fingerprint(&mock.provider(EMBEDDING_MODEL)));

        // The production vector rows: `retrieval::encode_vector` writes exactly
        // what an embed job writes, into the same table with the same columns.
        let mut vectors = BTreeMap::new();
        {
            let db = Connection::open(&db_path).expect("a second connection to the workspace");
            for (label, .., cosine) in CORPUS {
                let source_id = &sources[label];
                let chunks = store::source_chunks(&db, source_id).expect("the source's chunks");
                assert_eq!(chunks.len(), 1, "{label} must be one chunk for this fixture");
                let vector = unit_vector(cosine);
                db.execute(
                    "INSERT INTO embeddings(chunk_id,fingerprint,dimensions,vector) VALUES(?1,?2,?3,?4)",
                    rusqlite::params![
                        &chunks[0].id,
                        &fingerprint,
                        vector.len() as i64,
                        retrieval::encode_vector(&vector).unwrap()
                    ],
                )
                .expect("the fixture vector is written");
                vectors.insert(chunks[0].id.clone(), (vector, cosine));
            }
        }
        let local = {
            let db = Connection::open(&db_path).expect("a second connection to the workspace");
            sources
                .values()
                .flat_map(|id| store::source_chunks(&db, id).expect("the fixture chunks"))
                .map(|chunk| (chunk.id.clone(), chunk))
                .collect()
        };
        Self {
            _dir: dir,
            app,
            db_path,
            notebook_id,
            sources,
            vectors,
            local,
            provider,
            fingerprint,
        }
    }

    fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn source_id(&self, label: &str) -> String {
        self.sources[label].clone()
    }

    /// The two ranked lists the chat definition fuses, computed in the test from
    /// public functions over the same candidates the server reads.
    fn lists(&self) -> (Vec<retrieval::Chunk>, Vec<retrieval::Chunk>) {
        let candidates = self.local.values().cloned().collect::<Vec<_>>();
        let sparse = retrieval::bm25(
            &candidates,
            QUERY,
            retrieval::hybrid_sparse_limit(LIMIT),
        );
        let dense = candidates
            .iter()
            .filter_map(|chunk| {
                let (vector, _) = self.vectors.get(&chunk.id)?;
                let score = retrieval::cosine(vector, &unit_vector(1.0))?;
                if score > retrieval::HYBRID_DENSE_MIN_SCORE {
                    let mut ranked = chunk.clone();
                    ranked.score = Some(score);
                    Some(ranked)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        (sparse, dense)
    }

    /// The fused, grouped, paged result the library hybrid must return: group by
    /// source keeping the best passage, then order by score like `page` does.
    fn expected_page(&self, sparse: &[retrieval::Chunk], dense: &[retrieval::Chunk]) -> Vec<(String, f64)> {
        let fused = retrieval::fuse(sparse.to_vec(), dense.to_vec(), usize::MAX);
        let mut seen = HashSet::new();
        let mut grouped = fused
            .into_iter()
            .filter(|chunk| seen.insert(chunk.source_id.clone()))
            .collect::<Vec<_>>();
        grouped.sort_by(|a, b| {
            b.score
                .unwrap_or_default()
                .total_cmp(&a.score.unwrap_or_default())
                .then(a.source_id.cmp(&b.source_id))
        });
        grouped
            .into_iter()
            .take(LIMIT)
            .map(|chunk| (chunk.source_id, chunk.score.unwrap_or_default()))
            .collect()
    }
}

fn hits(page: &Value) -> Vec<(String, f64)> {
    page["results"]
        .as_array()
        .expect("a results array")
        .iter()
        .map(|hit| {
            assert_eq!(hit["kind"], json!("source"), "this fixture has only sources");
            (
                hit["id"].as_str().expect("a hit id").to_owned(),
                hit["score"].as_f64().expect("a hit score"),
            )
        })
        .collect()
}

fn labels_of(workspace: &Workspace, ids: &[(String, f64)]) -> Vec<String> {
    ids.iter()
        .map(|(id, _)| {
            workspace
                .sources
                .iter()
                .find(|(_, value)| *value == id)
                .map(|(label, _)| label.clone())
                .unwrap_or_else(|| panic!("unknown source id in the ranking: {id}"))
        })
        .collect()
}

/// The definition itself: the server's hybrid order and scores are the RRF
/// fusion of the very lists the test builds.
#[tokio::test]
async fn hybrid_ranking_is_the_chat_fusion_over_the_same_two_lists() {
    let mock = support::EmbedMock::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&mock, true).await;
    let (sparse, dense) = workspace.lists();
    assert_eq!(sparse.len(), CORPUS.len(), "every row carries the query term");
    assert_eq!(
        dense.len(),
        CORPUS.len() - 1,
        "the zero-similarity row is not a dense candidate"
    );
    // Without two different orders this test would not exercise fusion at all.
    assert_ne!(
        labels_of(&workspace, &sparse.iter().map(|c| (c.source_id.clone(), 0.0)).collect::<Vec<_>>()),
        labels_of(&workspace, &dense.iter().map(|c| (c.source_id.clone(), 0.0)).collect::<Vec<_>>()),
        "the sparse and dense lists must rank the rows differently"
    );
    let expected = workspace.expected_page(&sparse, &dense);
    assert_eq!(
        expected.len(),
        CORPUS.len(),
        "the zero-similarity row is fused too, through the sparse half"
    );

    let page = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "hybrid", "limit": LIMIT, "explain": true}),
    )
    .await;
    assert_eq!(page["mode"], json!("hybrid"), "{page}");
    assert_eq!(page["total_count"], json!(CORPUS.len()), "{page}");
    let got = hits(&page);
    assert_eq!(got.len(), expected.len(), "{page}");
    for ((id, score), (want_id, want_score)) in got.iter().zip(&expected) {
        assert_eq!(id, want_id, "fused order differs: {page}");
        assert!(
            (score - want_score).abs() < 1e-12,
            "fused score for {id} is {score}, the fusion gives {want_score}"
        );
    }
    // The receipt names the same two lists, so the claim above is checkable
    // without recomputing anything.
    let receipt = &page["receipt"];
    assert_eq!(receipt["path"], json!("hybrid"));
    assert_eq!(receipt["ranking"], json!("hybrid"));
    assert_eq!(receipt["sparse_ranked"], json!(sparse.len()));
    assert_eq!(receipt["dense_ranked"], json!(dense.len()));
    assert_eq!(receipt["ranked"], json!(expected.len()));
    assert_eq!(receipt["fallback"], Value::Null);
    assert_eq!(
        receipt["fingerprint"],
        json!(providers::fingerprint(workspace.provider.as_ref().unwrap()))
    );
    assert!(mock.calls() >= 1, "the query is embedded once");
}

/// Hybrid keeps chat's `> 0` dense threshold; the independent library vector
/// page keeps its documented `>= 0.2`. A row in between is the visible
/// difference, and the fused score says which half credited it: one reciprocal
/// rank means "sparse only", two mean "both halves agreed".
#[tokio::test]
async fn hybrid_and_vector_mode_use_their_documented_thresholds() {
    let mock = support::EmbedMock::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&mock, true).await;
    let weak = workspace.source_id("s6"); // cosine 0.1
    let orthogonal = workspace.source_id("s7"); // cosine 0.0, sparse rank 7
    let one_rank = 1.0 / (retrieval::RRF_K + 7.0);

    let hybrid = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "hybrid", "limit": LIMIT, "explain": true}),
    )
    .await;
    let hybrid_hits = hits(&hybrid);
    assert_eq!(
        hybrid["receipt"]["dense_ranked"],
        json!(CORPUS.len() - 1),
        "chat's fusion keeps a 0.1 similar passage and drops zero: {}",
        hybrid["receipt"]
    );
    let weak_score = hybrid_hits
        .iter()
        .find(|(id, _)| *id == weak)
        .map(|(_, score)| *score)
        .expect("the weak row is a hybrid hit");
    assert!(
        (weak_score - 2.0 / (retrieval::RRF_K + 6.0)).abs() < 1e-12,
        "the weak row must be credited by both halves: {weak_score}"
    );
    let orthogonal_score = hybrid_hits
        .iter()
        .find(|(id, _)| *id == orthogonal)
        .map(|(_, score)| *score)
        .expect("the orthogonal row is still a sparse hit here");
    assert!(
        (orthogonal_score - one_rank).abs() < 1e-12,
        "a zero-similarity row may only be credited by the sparse half: {orthogonal_score}"
    );

    let vector = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "vector", "limit": LIMIT, "explain": true}),
    )
    .await;
    assert_eq!(vector["mode"], json!("vector"), "{vector}");
    assert_eq!(
        vector["receipt"]["dense_ranked"],
        json!(5),
        "the vector page still drops anything under 0.2: {}",
        vector["receipt"]
    );
    let vector_ids = hits(&vector).into_iter().map(|(id, _)| id).collect::<Vec<_>>();
    assert!(!vector_ids.contains(&weak), "{vector}");
    assert!(!vector_ids.contains(&orthogonal), "{vector}");
    assert!(
        vector_ids.len() < hybrid_hits.len(),
        "the two definitions must not return the same set here"
    );
}

/// The receipt is opt in; without it the response shape is byte for byte the one
/// API clients already parse.
#[tokio::test]
async fn explain_is_opt_in_and_reports_the_path_that_ran() {
    let mock = support::EmbedMock::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&mock, true).await;

    let plain = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "text", "limit": LIMIT}),
    )
    .await;
    assert_eq!(
        plain.as_object().unwrap().keys().cloned().collect::<BTreeSet<_>>(),
        ["results", "mode", "total_count", "next_offset"]
            .into_iter()
            .map(str::to_owned)
            .collect::<BTreeSet<_>>(),
        "text pages keep exactly their old keys: {plain}"
    );

    let explained = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "text", "limit": LIMIT, "explain": true}),
    )
    .await;
    assert_eq!(explained["results"], plain["results"], "explain must not change results");
    assert_eq!(explained["mode"], plain["mode"]);
    assert_eq!(explained["total_count"], plain["total_count"]);
    let receipt = &explained["receipt"];
    assert_eq!(receipt["path"], json!("text"));
    assert_eq!(receipt["ranking"], json!("text"));
    assert_eq!(receipt["fallback"], Value::Null);
    assert_eq!(receipt["fingerprint"], Value::Null, "text mode embeds nothing");
    assert_eq!(receipt["rows_read"]["chunks"], json!(CORPUS.len()));
    assert_eq!(receipt["rows_read"]["notes"], json!(0));
    assert_eq!(receipt["rows_read"]["insights"], json!(0));
    assert_eq!(receipt["rows_read"]["vectors"], json!(0));
    assert_eq!(receipt["candidates"], json!(CORPUS.len()));
    assert_eq!(receipt["page"]["returned"], json!(CORPUS.len()));
    assert_eq!(receipt["page"]["limit"], json!(LIMIT));
    assert_eq!(receipt["page"]["offset"], json!(0));
    assert!(
        receipt["elapsed_us"]["read"].as_u64().is_some_and(|v| v > 0),
        "receipt timings are measured: {receipt}"
    );

    // Vector rows are only read by the paths that rank with them. Every row is
    // read, including the one whose similarity is zero: the receipt counts rows
    // that were read, not rows that survived the threshold.
    let hybrid = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "hybrid", "limit": LIMIT, "explain": true}),
    )
    .await;
    assert_eq!(
        hybrid["receipt"]["rows_read"]["vectors"],
        json!(CORPUS.len()),
        "in-scope indexed rows are read, and no others: {}",
        hybrid["receipt"]
    );
    assert_eq!(
        hybrid["receipt"]["dense_ranked"],
        json!(CORPUS.len() - 1),
        "the zero-similarity row is read but is not a dense candidate"
    );
    assert_eq!(hybrid["receipt"]["path"], json!("hybrid"));
    assert!(hybrid["receipt"].get("receipt").is_none());

    let (status, rejected) = support::call(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "text", "explain": "yes"}),
    )
    .await;
    assert_eq!(status, 400, "{rejected}");
    let (status, rejected) = support::call(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "sparse"}),
    )
    .await;
    assert_eq!(status, 400, "an unknown mode is still rejected: {rejected}");
}

/// Every way hybrid can lose its dense half falls back to the same text ranking
/// the text mode returns, under the mode names the chat already uses.
#[tokio::test]
async fn hybrid_falls_back_to_text_and_says_so() {
    let mock = support::EmbedMock::start(unit_vector(1.0)).await;

    let unconfigured = Workspace::open(&mock, false).await;
    let text = support::ok(
        &unconfigured.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "text", "limit": LIMIT}),
    )
    .await;
    check_fallback(&unconfigured, &mock, &text, "no_embedding_model", false).await;

    let workspace = Workspace::open(&mock, true).await;
    let text = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "text", "limit": LIMIT}),
    )
    .await;
    let other_model = support::ok(
        &workspace.app,
        "POST",
        "/api/providers",
        provider_body(&workspace, "another-model"),
    )
    .await;
    assert_eq!(other_model["embedding_model"], json!("another-model"));
    check_fallback(&workspace, &mock, &text, "no_index", false).await;

    // Restore the model the vectors were written for, so the failure below is
    // about the endpoint and not about the fingerprint.
    let restored = support::ok(
        &workspace.app,
        "POST",
        "/api/providers",
        provider_body(&workspace, EMBEDDING_MODEL),
    )
    .await;
    assert_eq!(restored["embedding_model"], json!(EMBEDDING_MODEL));
    let working = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "hybrid", "limit": LIMIT}),
    )
    .await;
    assert_eq!(working["mode"], json!("hybrid"), "the fixture must be able to succeed first: {working}");
    mock.fail(true);
    check_fallback(&workspace, &mock, &text, "embedding_error", true).await;
    mock.fail(false);
}

async fn check_fallback(
    workspace: &Workspace,
    mock: &support::EmbedMock,
    text: &Value,
    reason: &str,
    embeds: bool,
) {
    let calls_before = mock.calls();
    let page = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "hybrid", "limit": LIMIT, "explain": true}),
    )
    .await;
    assert_eq!(page["mode"], json!(format!("text_fallback_{reason}")), "{page}");
    assert_eq!(page["receipt"]["path"], json!("hybrid"));
    assert_eq!(page["receipt"]["fallback"], json!(reason));
    assert_eq!(page["receipt"]["fingerprint"], Value::Null);
    assert_eq!(page["receipt"]["rows_read"]["vectors"], json!(0));
    assert_eq!(
        page["results"], text["results"],
        "a fallback ranks the same rows text mode ranks"
    );
    assert_eq!(page["total_count"], text["total_count"]);
    if embeds {
        assert!(
            mock.calls() > calls_before,
            "the failing call is the embedding request"
        );
    } else {
        assert_eq!(
            mock.calls(),
            calls_before,
            "with nothing to rank against, the query is never embedded"
        );
    }
    // The mode the client sees is never a silent lie: text fallbacks are named.
    assert!(page.get("ranking_id").is_some(), "paging needs a ranking key: {page}");
}

/// The opaque ranking key keeps its meaning: same ranking, same key; changed
/// ranking, changed key, so a mixed page can be detected.
#[tokio::test]
async fn hybrid_ranking_id_is_stable_across_pages_and_follows_the_ranking() {
    let mock = support::EmbedMock::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&mock, true).await;
    // Scoped to the notebook: unlinking below has to change what is in scope, and
    // an all-library search keeps an unlinked source.
    let scope = json!([workspace.notebook_id]);
    let search = |fields: Value| async {
        support::ok(&workspace.app, "POST", "/api/search", fields).await
    };
    let first = search(json!({"query": QUERY, "mode": "hybrid", "limit": 2, "notebook_ids": scope})).await;
    let key = first["ranking_id"].as_str().expect("a ranking id").to_owned();
    assert_eq!(key.len(), 64, "a sha256, as the contract says: {key}");
    assert_eq!(first["next_offset"], json!(2));
    let second = search(
        json!({"query": QUERY, "mode": "hybrid", "limit": 2, "notebook_ids": scope, "offset": 2}),
    )
    .await;
    assert_eq!(second["ranking_id"].as_str(), Some(key.as_str()));
    let other = search(json!({"query": "alpha quartz", "mode": "hybrid", "limit": 2, "notebook_ids": scope})).await;
    assert_ne!(other["ranking_id"].as_str(), Some(key.as_str()));

    // A live change to the ranked set changes the key, which is what makes a
    // stale page detectable rather than silently wrong.
    let removed = workspace.source_id("s1");
    let source = workspace.sources["s1"].clone();
    support::ok(
        &workspace.app,
        "DELETE",
        &format!("/api/notebooks/{}/sources/{removed}", workspace.notebook_id),
        json!({}),
    )
    .await;
    let after = search(json!({"query": QUERY, "mode": "hybrid", "limit": 2, "notebook_ids": scope})).await;
    assert_ne!(after["ranking_id"].as_str(), Some(key.as_str()), "{after}");
    assert!(
        !hits(&after).iter().any(|(id, _)| *id == source),
        "an unlinked source stops being a hit: {after}"
    );
    assert!(workspace.db_path().exists());
}

/// The rows an embed job writes for one note: the note's own revision, so the
/// join `record_embeddings ⋈ notes ON index_revision` accepts them, and the
/// production vector encoder, so the read has to decode a real row.
fn index_note(workspace: &Workspace, note_id: &str, text: &str, cosine: f64) {
    let db = Connection::open(workspace.db_path()).expect("a second connection to the workspace");
    let revision: String = db
        .query_row(
            "SELECT index_revision FROM notes WHERE id=?1",
            [note_id],
            |row| row.get(0),
        )
        .expect("the note's index revision");
    let vector = unit_vector(cosine);
    db.execute(
        "INSERT INTO record_embeddings(kind,record_id,revision,fingerprint,ordinal,content,dimensions,vector)
         VALUES('note',?1,?2,?3,0,?4,?5,?6)",
        rusqlite::params![
            note_id,
            &revision,
            &workspace.fingerprint,
            text,
            vector.len() as i64,
            retrieval::encode_vector(&vector).unwrap()
        ],
    )
    .expect("the note vector is written");
}

/// A note reaches the fusion through its record vector, keyed exactly like the
/// passage the sparse read produced. The note text deliberately carries no query
/// term, so a hit can only come from the dense half, and its single reciprocal
/// rank says so.
#[tokio::test]
async fn hybrid_reaches_a_note_passage_through_its_record_vector() {
    let mock = support::EmbedMock::start(unit_vector(1.0)).await;
    let workspace = Workspace::open(&mock, true).await;
    let text = "a note about something else entirely";
    let note = support::ok(
        &workspace.app,
        "POST",
        "/api/notes",
        json!({"notebook_id": workspace.notebook_id, "title": "Note without the term", "content": text}),
    )
    .await;
    let note_id = note["id"].as_str().expect("a note id").to_owned();
    index_note(&workspace, &note_id, text, 0.9);

    let page = support::ok(
        &workspace.app,
        "POST",
        "/api/search",
        json!({"query": QUERY, "mode": "hybrid", "kinds": ["note"], "explain": true}),
    )
    .await;
    assert_eq!(page["receipt"]["rows_read"]["vectors"], json!(1), "{page}");
    assert_eq!(page["receipt"]["rows_read"]["notes"], json!(1), "{page}");
    assert_eq!(page["receipt"]["dense_ranked"], json!(1), "{page}");
    assert_eq!(page["receipt"]["sparse_ranked"], json!(0), "{page}");
    let hit = &page["results"][0];
    assert_eq!(hit["kind"], json!("note"), "{page}");
    assert_eq!(hit["id"], json!(note_id), "{page}");
    assert_eq!(
        hit["notebook_id"],
        json!(workspace.notebook_id),
        "a note hit keeps its notebook: {page}"
    );
    let score = hit["score"].as_f64().expect("a score");
    assert!(
        (score - 1.0 / (retrieval::RRF_K + 1.0)).abs() < 1e-12,
        "only the dense half can credit this note: {score}"
    );
}

/// A structural tripwire, not a behavioural proof: if somebody starts a second
/// fusion implementation or drops the shared call, this fails.
#[test]
fn the_hybrid_definition_has_one_implementation() {
    // These are top-level functions. Check each caller independently so a shared
    // call in the library endpoint cannot mask a private fusion in Ask.
    fn function<'a>(module: &'a str, signature: &str) -> &'a str {
        module
            .split_once(signature)
            .and_then(|(_, body)| body.split_once("\n}"))
            .map(|(body, _)| body)
            .unwrap_or_else(|| panic!("missing hybrid retrieval path: {signature}"))
    }
    let api = include_str!("../src/api.rs");
    let library = include_str!("../src/library_search.rs");
    let ask = include_str!("../src/ask.rs");
    let retrieval = include_str!("../src/retrieval.rs");
    let chat = function(api, "fn rank_chunks(");
    let library_page = function(library, "fn answer(");
    let ask_hits = function(library, "fn ask_hybrid_hits(");
    let ask_workflow = function(ask, "fn run(");
    for path in [chat, library_page, ask_hits] {
        assert!(
            path.contains("retrieval::fuse("),
            "chat, library search and Ask must each use the shared fusion"
        );
    }
    assert!(
        ask_workflow.contains("library_search::ask_hybrid_hits("),
        "Ask must dispatch a hybrid search to the shared ranking path"
    );
    assert_eq!(
        retrieval.matches("60.0").count(),
        1,
        "the RRF constant lives in retrieval.rs once"
    );
    for source in [api, library, ask_workflow] {
        assert!(
            !source.contains("60.0"),
            "a second RRF weight would be a second definition"
        );
    }
}
