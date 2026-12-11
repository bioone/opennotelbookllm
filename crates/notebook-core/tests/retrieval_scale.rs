//! R2-T24. Local retrieval scale baseline: 10k / 50k / 100k chunks.
//!
//! The corpus is self-contained: every chunk carries a globally unique planted
//! marker (`zqxplant00000042`), so Recall@K is measurable against a known target
//! without any model call. Each query reads the notebook's chunks (the same
//! scoped read the chat path performs) and ranks them with the production BM25,
//! timing the read and the rank separately; the process RSS is read after each
//! size. Thresholds stay proposals; the printed numbers are actual local
//! measurements.
//!
//! Ignored by default because the 100k build is heavy. Run:
//!
//! ```text
//! cargo test --release --locked -p open-notebook-core --test retrieval_scale -- --ignored --nocapture --test-threads=1
//! ```

use open_notebook_core::retrieval;
use open_notebook_core::retrieval_perf::PERF_NOTEBOOK_ID;
use open_notebook_core::store;
use rusqlite::Connection;
use serde_json::json;
use std::time::Instant;

const CHUNK_STRIDE: usize = 1220;
const RANK_LIMIT: usize = 12;
const QUERIES: usize = 12;
/// (sources, chunks per source): 10k, 50k, 100k.
const SIZES: [(usize, usize); 3] = [(100, 100), (100, 500), (100, 1000)];
const FILLER: [&str; 8] = [
    "calibration", "drift", "continuous", "cell", "cultures", "photosynthesis", "reactor", "sampling",
];
const MARKER_LEN: usize = 16; // "zqxplant" (8) + 8 digits

fn marker(index: usize) -> String {
    format!("zqxplant{index:08}")
}

/// One source page: `chunks * CHUNK_STRIDE` characters, each stride window
/// starting with its own unique marker followed by filler words. The marker is
/// always surrounded by separators, so it survives tokenization as one token
/// and can never be glued to the previous word.
fn labeled_text(first_index: usize, chunks: usize) -> String {
    let mut text = String::with_capacity(chunks * CHUNK_STRIDE + 64);
    let mut word = 0usize;
    for window in 0..chunks {
        let start = window * CHUNK_STRIDE;
        let end = start + CHUNK_STRIDE;
        while text.chars().count() < start {
            text.push(' ');
        }
        text.push_str(&marker(first_index + window));
        while text.chars().count() + 1 + FILLER[word % FILLER.len()].len() <= end {
            text.push(' ');
            text.push_str(FILLER[word % FILLER.len()]);
            word += 1;
        }
        while text.chars().count() < end {
            text.push(' ');
        }
    }
    text
}

fn build(db_path: &std::path::Path, sources: usize, chunks_per_source: usize) -> Connection {
    let connection = Connection::open(db_path).expect("scale database");
    store::initialize(&connection).expect("schema");
    connection
        .execute(
            "INSERT INTO notebooks(id,name,description,created_at,updated_at) VALUES(?1,'scale','',?2,?2)",
            rusqlite::params![PERF_NOTEBOOK_ID, "2026-12-11T00:00:00.000Z"],
        )
        .expect("notebook");
    let tx = connection.unchecked_transaction().expect("transaction");
    for source in 0..sources {
        let text = labeled_text(source * chunks_per_source, chunks_per_source);
        store::insert_library_source_with_identity(
            &tx,
            Some(PERF_NOTEBOOK_ID),
            &format!("Scale source {:03}", source + 1),
            "text",
            vec![store::Page { page: Some(1), text }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .expect("source insert");
    }
    tx.commit().expect("commit");
    connection
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .expect("checkpoint");
    connection
}

#[cfg(windows)]
fn process_rss_bytes() -> Option<u64> {
    let pid = std::process::id();
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.trim().lines().next()?;
    let last = line.trim().split("\",\"").last()?;
    let digits: String = last.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().ok().map(|kb| kb * 1024)
}

#[cfg(not(windows))]
fn process_rss_bytes() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/self/status").ok()?;
    text.lines()
        .find(|line| line.starts_with("VmRSS:"))
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|value| value.parse::<u64>().ok())
        .map(|kb| kb * 1024)
}

fn percentile(sorted: &[f64], fraction: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let index = ((sorted.len() - 1) as f64 * fraction).round() as usize;
    (sorted[index] * 10.0).round() / 10.0
}

/// Every planted marker in one chunk, in order.
fn markers_in(content: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut offset = 0usize;
    while let Some(position) = content[offset..].find("zqxplant") {
        let start = offset + position;
        let tail: String = content[start..].chars().take(MARKER_LEN).collect();
        if tail.chars().count() == MARKER_LEN && tail.chars().all(|c| c.is_ascii_alphanumeric()) {
            found.push(tail);
        }
        offset = start + 8;
        if offset >= content.len() {
            break;
        }
    }
    found
}

#[test]
#[ignore = "heavy local scale baseline; run explicitly with --release --ignored --nocapture"]
fn retrieval_scale_recall_latency_rss() {
    let dir = tempfile::tempdir().expect("scale workspace");
    for (source_count, chunks_per_source) in SIZES {
        let db_path = dir.path().join(format!("scale-{}.sqlite3", source_count * chunks_per_source));
        let db = build(&db_path, source_count, chunks_per_source);
        let chunks = store::scoped_chunks(&db, PERF_NOTEBOOK_ID, None).expect("scoped read");
        assert!(!chunks.is_empty(), "the scale fixture must hold chunks");

        // Map every planted marker to the chunk that contains it.
        let mut labels = Vec::new();
        for (position, chunk) in chunks.iter().enumerate() {
            for marker in markers_in(&chunk.content) {
                labels.push((marker, chunk.id.clone(), position));
            }
        }
        assert!(!labels.is_empty(), "planted markers must be found in the built chunks");
        labels.sort_by_key(|(_, _, position)| *position);

        // Spread the queries over the corpus.
        let step = (labels.len() / QUERIES).max(1);
        let queries = (0..labels.len()).step_by(step).take(QUERIES).collect::<Vec<_>>();

        // Warm the reader once.
        let _ = store::scoped_chunks(&db, PERF_NOTEBOOK_ID, None).expect("warm read");

        let mut totals = Vec::new();
        let mut reads = Vec::new();
        let mut ranks = Vec::new();
        let mut scored = 0usize;
        let mut hits = 0usize;
        for label_index in queries {
            let (query, target_id, _) = &labels[label_index];
            let read_start = Instant::now();
            let scoped = store::scoped_chunks(&db, PERF_NOTEBOOK_ID, None).expect("scoped read");
            let read_ms = read_start.elapsed().as_secs_f64() * 1000.0;
            let rank_start = Instant::now();
            let ranked = retrieval::bm25(&scoped, query, RANK_LIMIT);
            let rank_ms = rank_start.elapsed().as_secs_f64() * 1000.0;
            if ranked.iter().any(|chunk| &chunk.id == target_id) {
                hits += 1;
            }
            scored += 1;
            reads.push(read_ms);
            ranks.push(rank_ms);
            totals.push(read_ms + rank_ms);
        }
        let mut sorted_totals = totals.clone();
        sorted_totals.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let mut sorted_reads = reads.clone();
        sorted_reads.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let mut sorted_ranks = ranks.clone();
        sorted_ranks.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let rss_mb = process_rss_bytes().map(|bytes| (bytes as f64 / (1024.0 * 1024.0) * 10.0).round() / 10.0);
        println!(
            "RETRIEVAL_SCALE {}",
            json!({
                "chunks": chunks.len(),
                "sources": source_count,
                "markers": labels.len(),
                "queries": scored,
                "k": RANK_LIMIT,
                "recall": if scored == 0 { 0.0 } else { (hits as f64 / scored as f64 * 1000.0).round() / 1000.0 },
                "p50_ms": percentile(&sorted_totals, 0.5),
                "p95_ms": percentile(&sorted_totals, 0.95),
                "read_p95_ms": percentile(&sorted_reads, 0.95),
                "rank_p95_ms": percentile(&sorted_ranks, 0.95),
                "rss_mb": rss_mb,
            })
        );
    }
}
