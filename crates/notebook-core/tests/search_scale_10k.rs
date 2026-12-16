//! T07-B. What a 10,000-chunk workspace actually costs, and what a narrower
//! selection actually saves.
//!
//! The fixture is the one T19-A established (`retrieval_perf::Fixture`), only
//! bigger: 100 sources of 100 chunks, 10,000 chunks, the same generator and the
//! same corpus vocabulary, so the two runs are comparable. The difference is
//! what is measured: this file measures the *library search* HTTP path
//! (`/api/search`, the form the 全库搜索 screen uses), not the chat candidate
//! read, and it measures it through a real request against a local embedding
//! endpoint, so the numbers include JSON, grouping and the receipt.
//!
//! What is measured, per case and per repeat:
//!
//! * wall clock around the HTTP call (includes request/response JSON);
//! * the server's own `receipt.elapsed_us` split into `read` and `rank`;
//! * `receipt.rows_read` — chunk rows and vector rows materialized, the number
//!   T07's acceptance line is about;
//! * candidate counts: sparse ranked, dense ranked, fused passages, grouped
//!   records;
//! * `receipt.sql.vm_steps` / `statement_runs` for the scoped vector read, so
//!   the row count is checkable against SQLite's own counters.
//!
//! What is NOT shown: no relevance gold set, no Recall/MRR, no first-token
//! latency, no cold-machine numbers (the app's reader pool is warm after the
//! warmup request), no rare-term case — this corpus draws every word from one
//! 32-word vocabulary, so every chunk matches the query. The numbers below are
//! a cost baseline, not a quality result.
//!
//! Run it:
//!
//! ```text
//! cargo test --locked -p open-notebook-core --test search_scale_10k -- --nocapture --test-threads=1
//! ```
//!
//! `--test-threads=1` is not needed for correctness; it keeps the two measured
//! cases from competing for the same cores.

mod support;

use open_notebook_core::retrieval_perf::{Fixture, MachineInfo, PERF_NOTEBOOK_ID};
use open_notebook_core::{AppState, api, providers, retrieval};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::time::Instant;

const SOURCES: usize = 100;
const CHUNKS_PER_SOURCE: usize = 100;
const CHUNKS: usize = SOURCES * CHUNKS_PER_SOURCE;
const VECTOR_DIMENSIONS: usize = 8;
const EMBEDDING_MODEL: &str = "scale-fixture-embed";
const QUERY: &str = "calibration drift";
/// How many of the fixture's sources the narrow scope selects.
const SCOPED_SOURCES: usize = 5;
const REPEATS: usize = 3;
/// Any word of the fixture vocabulary that two sources share. Used to decide
/// which chunks get a near-query vector.
const HOT_TERM: &str = "calibration";

fn digest_u64(value: &str) -> u64 {
    // A tiny FNV-1a, so the fixture vectors are reproducible without a crate.
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// The vector written for one chunk: a near-query direction for chunks that
/// mention the hot term, a weak one otherwise, plus deterministic noise. The
/// query vector is `[1,0,..]`, so the cosines are one strong and one weak tier.
fn chunk_vector(chunk_id: &str, content: &str) -> Vec<f64> {
    let noise = digest_u64(chunk_id);
    let mut vector = (0..VECTOR_DIMENSIONS)
        .map(|index| ((noise >> (index * 5)) & 0xff) as f64 / 255.0 * 0.01)
        .collect::<Vec<_>>();
    vector[0] = if content.contains(HOT_TERM) { 1.0 } else { 0.05 };
    vector
}

fn query_vector() -> Vec<f64> {
    let mut vector = vec![0.0; VECTOR_DIMENSIONS];
    vector[0] = 1.0;
    vector
}

struct Scale {
    fixture: Fixture,
    app: axum::Router,
    /// A second notebook holding only [`SCOPED_SOURCES`] of the fixture sources.
    scoped_notebook: String,
    scoped_sources: Vec<String>,
    fingerprint: String,
}

impl Scale {
    async fn build(mock: &support::EmbedMock) -> Self {
        let fixture = Fixture::build_sized(
            "retrieval-10k",
            0x5EED_07B0_0000_0001,
            SOURCES,
            CHUNKS_PER_SOURCE,
        )
        .expect("the 10k fixture builds");
        assert_eq!(fixture.info.chunks, CHUNKS);
        let fingerprint = providers::fingerprint(&mock.provider(EMBEDDING_MODEL));

        // The rows an embed job writes for these chunks, written here directly
        // with the production encoder so a 10,000-row index does not need
        // 10,000 embedding calls.
        let started = Instant::now();
        {
            let db = Connection::open(fixture.path()).expect("the fixture is openable");
            db.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
            let tx = db.unchecked_transaction().unwrap();
            {
                let mut insert = tx
                    .prepare(
                        "INSERT INTO embeddings(chunk_id,fingerprint,dimensions,vector)
                         VALUES(?1,?2,?3,?4)",
                    )
                    .unwrap();
                for chunk in &fixture.chunks {
                    let vector = chunk_vector(&chunk.id, &chunk.content);
                    insert
                        .execute(rusqlite::params![
                            &chunk.id,
                            &fingerprint,
                            VECTOR_DIMENSIONS as i64,
                            retrieval::encode_vector(&vector).unwrap()
                        ])
                        .unwrap();
                }
            }
            tx.commit().unwrap();
        }
        println!(
            "{}",
            json!({
                "event": "scale_10k_index",
                "chunks": CHUNKS,
                "dimensions": VECTOR_DIMENSIONS,
                "index_write_us": started.elapsed().as_micros() as u64,
                "db_bytes": fixture.file_sizes().0,
            })
        );

        let state =
            AppState::open(fixture.path(), support::TOKEN.to_owned()).expect("the workspace opens");
        let app = api::router(state);
        support::ok(&app, "POST", "/api/providers", mock.provider(EMBEDDING_MODEL)).await;
        let notebook = support::ok(
            &app,
            "POST",
            "/api/notebooks",
            json!({"name": "Narrow scope"}),
        )
        .await;
        let scoped_notebook = notebook["id"].as_str().unwrap().to_owned();
        let scoped_sources = fixture
            .source_ids
            .iter()
            .take(SCOPED_SOURCES)
            .cloned()
            .collect::<Vec<_>>();
        for source_id in &scoped_sources {
            support::ok(
                &app,
                "POST",
                &format!("/api/notebooks/{scoped_notebook}/sources/{source_id}"),
                json!({}),
            )
            .await;
        }
        Self {
            fixture,
            app,
            scoped_notebook,
            scoped_sources,
            fingerprint,
        }
    }

    fn body(&self, mode: &str, scoped: bool) -> Value {
        let mut body = json!({"query": QUERY, "mode": mode, "limit": 20, "explain": true});
        if scoped {
            body["notebook_ids"] = json!([self.scoped_notebook]);
        }
        body
    }
}

fn samples(values: &[u64]) -> Value {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let nearest = |percent: f64| -> u64 {
        let rank = (percent * sorted.len() as f64).ceil() as usize;
        sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
    };
    json!({
        "count": sorted.len(),
        "min": sorted.first().copied().unwrap_or(0),
        "p50": nearest(0.50),
        "p95": nearest(0.95),
        "max": sorted.last().copied().unwrap_or(0),
        "samples": values,
    })
}

#[tokio::test]
async fn ten_thousand_chunks_with_a_narrow_scope_that_reads_a_twentieth() {
    let mock = support::EmbedMock::start(query_vector()).await;
    let scale = Scale::build(&mock).await;
    println!("{}", json!({"event": "scale_10k_machine", "machine": MachineInfo::detect()}));

    for scoped in [false, true] {
        let case = if scoped { "scoped_500" } else { "notebook_10000" };
        for mode in ["text", "hybrid"] {
            let body = scale.body(mode, scoped);
            // One unmeasured request first: this is the app's reader pool and its
            // page cache warmed, which is what the repeats below describe.
            let warmup = support::ok(&scale.app, "POST", "/api/search", body.clone()).await;
            let mut http_us = Vec::with_capacity(REPEATS);
            let mut read_us = Vec::with_capacity(REPEATS);
            let mut last = warmup.clone();
            for _ in 0..REPEATS {
                let started = Instant::now();
                let page = support::ok(&scale.app, "POST", "/api/search", body.clone()).await;
                http_us.push(started.elapsed().as_micros() as u64);
                let receipt = &page["receipt"];
                read_us.push(receipt["elapsed_us"]["read"].as_u64().unwrap_or(0));
                last = page;
            }
            assert_eq!(last["mode"], json!(mode), "{last}");
            let receipt = &last["receipt"];
            let rows = &receipt["rows_read"];
            // R4-T10: the index ranks the whole selected scope, but only the
            // bodies of the returned page are fetched. A read must still never
            // exceed its scope, and the ranked scope must be exactly the
            // selection (no leakage in, no over-fetch out).
            let scope_rows = if scoped { SCOPED_SOURCES * CHUNKS_PER_SOURCE } else { CHUNKS };
            assert!(
                rows["chunks"].as_u64().unwrap_or(u64::MAX) <= scope_rows as u64,
                "chunk rows read must stay inside the scope: {receipt}"
            );
            // The text path ranks from the index and fetches only the returned
            // page bodies (R4-T10). The hybrid half still loads the scope
            // bodies for its dense side; that remaining cost is documented in
            // R4-T10's residual risk and must not read outside the scope.
            assert_eq!(
                rows["chunks"],
                if mode == "text" { receipt["page"]["returned"].clone() } else { json!(scope_rows) },
                "chunk body reads follow the mode's contract: {receipt}"
            );
            assert_eq!(
                receipt["candidates"],
                json!(scope_rows),
                "the ranked scope is the selection: {receipt}"
            );
            assert_eq!(
                rows["vectors"],
                json!(if mode == "text" {
                    0
                } else if scoped {
                    SCOPED_SOURCES * CHUNKS_PER_SOURCE
                } else {
                    CHUNKS
                }),
                "vector rows read must follow the scope: {receipt}"
            );
            assert_eq!(rows["notes"], json!(0));
            assert_eq!(rows["insights"], json!(0));
            assert_eq!(rows["read_total"], json!(rows["chunks"].as_u64().unwrap() + rows["vectors"].as_u64().unwrap()));
            assert!(receipt["candidates"].as_u64().unwrap_or(0) >= rows["chunks"].as_u64().unwrap_or(0));
            assert_eq!(receipt["fallback"], Value::Null);
            if mode == "text" {
                assert_eq!(
                    receipt["fingerprint"],
                    Value::Null,
                    "text mode embeds nothing: {receipt}"
                );
            } else {
                assert_eq!(receipt["fingerprint"], json!(scale.fingerprint), "{receipt}");
            }
            let grouped = last["total_count"].as_u64().unwrap_or(0);
            let returned = receipt["page"]["returned"].as_u64().unwrap_or(0);
            assert_eq!(grouped, receipt["grouped"].as_u64().unwrap_or(u64::MAX));
            assert_eq!(returned, grouped.min(receipt["page"]["limit"].as_u64().unwrap()));
            assert!(grouped >= 1 && grouped <= if scoped { SCOPED_SOURCES as u64 } else { SOURCES as u64 });
            if mode == "text" {
                // Every source matches: this fixture draws every word from one
                // 32-word vocabulary, so there is no rare-term case here.
                assert_eq!(grouped, if scoped { SCOPED_SOURCES as u64 } else { SOURCES as u64 });
            }
            assert!(
                receipt["sparse_ranked"].as_u64().unwrap_or(0) > 0,
                "the query must hit the corpus: {receipt}"
            );
            if mode == "hybrid" {
                assert_eq!(receipt["dense_ranked"], rows["vectors"], "{receipt}");
                // The fusion credits at most RRF_DEPTH ranks of each list, so its
                // size is between one and two depths, never the whole corpus.
                let ranked = receipt["ranked"].as_u64().unwrap_or(0);
                assert!(
                    (100..=200).contains(&ranked),
                    "the fused list is one or two fusion depths: {receipt}"
                );
                assert!(receipt["sql"]["vm_steps"].as_u64().unwrap_or(0) > 0, "{receipt}");
            }
            println!(
                "{}",
                json!({
                    "event": "scale_10k_case",
                    "fixture_chunks": CHUNKS,
                    "case": case,
                    "mode": mode,
                    "repeats": REPEATS,
                    "http_us": samples(&http_us),
                    "server_read_us": samples(&read_us),
                    "server_stage_us": receipt["elapsed_us"],
                    "counts": {
                        "rows_read": rows,
                        "candidates": receipt["candidates"],
                        "sparse_ranked": receipt["sparse_ranked"],
                        "dense_ranked": receipt["dense_ranked"],
                        "ranked": receipt["ranked"],
                        "grouped": receipt["grouped"],
                        "sql": receipt["sql"],
                    },
                })
            );
        }
    }

    // A read-only retrieval must not have written anything, and the corpus is
    // still exactly the fixture that was built.
    assert_eq!(scale.fixture.row_count().unwrap(), CHUNKS);
    assert_eq!(PERF_NOTEBOOK_ID, "nb-perf");
    assert_eq!(scale.scoped_sources.len(), SCOPED_SOURCES);
}
