//! T19-A. Local retrieval performance baseline.
//!
//! These tests are the repeatable artifact: they build a fixed 1,000-chunk
//! fixture, run the local half of a retrieval-mode chat turn (scoped read,
//! ranking, planning, rendering) cold and warm, and assert that the emitted log
//! carries candidate counts, rows read, staged timings, machine and sample
//! metadata, and neither the query nor the corpus text.
//!
//! Raw samples are printed, so run the artifact with:
//!
//! ```text
//! cargo test --locked -p open-notebook-core --test retrieval_perf -- --nocapture --test-threads=1
//! ```
//!
//! `--test-threads=1` is not required for correctness: every assertion here is
//! deterministic. It keeps the timings meaningful, because the other tests in
//! this binary would otherwise race the measured samples for the same cores.

use open_notebook_core::retrieval::Chunk;
use open_notebook_core::retrieval_perf::{
    Baseline, DEFAULT_REPEATS, EVENTS, Fixture, LOG_STRING_PATHS, MAX_LOG_STRING_CHARS, Mode,
    PERF_QUERY, RANK_LIMIT, RunRequest, SCOPED_SOURCES, SPEC_ALL, SPEC_SCOPED, Spec,
    corpus_digest, redaction_findings, sample_lines, unexpected_string_paths,
};
use open_notebook_core::store;
use serde_json::Value;
use std::collections::BTreeSet;

fn fixture() -> Fixture {
    Fixture::build().expect("the fixed 1,000-chunk fixture must build")
}

/// Field-by-field view of a chunk, so two reads can be compared without adding
/// `PartialEq` to a production type.
type Row = (
    String,
    String,
    String,
    String,
    Option<i64>,
    i64,
    i64,
    i64,
    String,
);

fn rows(chunks: &[Chunk]) -> Vec<Row> {
    chunks
        .iter()
        .map(|c| {
            (
                c.id.clone(),
                c.source_id.clone(),
                c.source_title.clone(),
                c.content.clone(),
                c.page,
                c.ordinal,
                c.start_char,
                c.end_char,
                c.content_hash.clone(),
            )
        })
        .collect()
}

/// Chunk identity without the generated UUID, for comparing two fixture builds.
fn corpus_rows(chunks: &[Chunk]) -> Vec<(String, String, Option<i64>, i64)> {
    chunks
        .iter()
        .map(|c| (c.source_id.clone(), c.content.clone(), c.page, c.ordinal))
        .collect()
}

/// Nearest-rank percentile, recomputed here on purpose: the report's own
/// summary must not be the only thing that says what the samples were.
fn recompute(values: &[u64]) -> (u64, u64, u64, u64, u64) {
    assert!(!values.is_empty());
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let nearest = |percent: f64| {
        let rank = (percent * sorted.len() as f64).ceil() as usize;
        sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
    };
    let mean = (sorted.iter().sum::<u64>() as f64 / sorted.len() as f64).round() as u64;
    (
        sorted[0],
        nearest(0.5),
        nearest(0.95),
        sorted[sorted.len() - 1],
        mean,
    )
}

fn max_string_chars(value: &Value) -> usize {
    match value {
        Value::String(text) => text.chars().count(),
        Value::Array(items) => items.iter().map(max_string_chars).max().unwrap_or(0),
        Value::Object(fields) => fields.values().map(max_string_chars).max().unwrap_or(0),
        _ => 0,
    }
}

fn parsed(lines: &[String]) -> Vec<Value> {
    lines
        .iter()
        .map(|line| serde_json::from_str::<Value>(line).expect("every log line is JSON"))
        .collect()
}

fn event_of(value: &Value) -> &str {
    value["event"]
        .as_str()
        .expect("every log line names its event")
}

fn expected_rows(spec: &Spec) -> usize {
    spec.expected_rows
}

#[test]
fn t19a_reports_cold_and_warm_stage_distributions_over_one_thousand_chunks() {
    let fixture = fixture();
    assert_eq!(fixture.info.chunks, 1000, "the fixture is the fixed 1k one");
    assert_eq!(fixture.info.sources, 8);
    assert_eq!(fixture.info.notebook_chunk_rows, 1000);
    assert_eq!(fixture.row_count().unwrap(), 1000);

    let files_before = fixture.file_sizes();
    let report = Baseline::run(&fixture, DEFAULT_REPEATS).unwrap();
    let lines = report.log_lines().unwrap();
    for line in &lines {
        println!("{line}");
    }

    // ---- machine and sample metadata: enough for someone else to redo this ----
    assert_eq!(report.machine.os, std::env::consts::OS);
    assert_eq!(report.machine.arch, std::env::consts::ARCH);
    assert!(
        matches!(report.machine.build_profile.as_str(), "debug" | "release"),
        "the build profile decides how these numbers compare: {}",
        report.machine.build_profile
    );
    assert!(
        report.machine.logical_cores.is_some_and(|n| n >= 1),
        "cores must be recorded: {:?}",
        report.machine.logical_cores
    );
    assert_eq!(report.fixture.chunks, 1000);
    assert_eq!(report.fixture.sources, fixture.info.sources);
    assert_eq!(report.fixture.digest, fixture.info.digest);
    assert_eq!(report.fixture.digest.len(), 64, "a sha256 of the corpus");
    assert_eq!(report.fixture.journal_mode, "wal", "the app runs on WAL");
    assert!(report.fixture.content_bytes > 1_000_000);
    assert!(report.fixture.db_bytes > 0);
    assert_eq!(report.parameters.repeats, DEFAULT_REPEATS);
    assert!(report.parameters.repeats >= 5, "E19 asks for five or more runs");
    assert_eq!(report.parameters.query_digest.len(), 64);
    assert_eq!(
        report.parameters.query_chars,
        PERF_QUERY.chars().count(),
        "the log records the query size and digest, never the query"
    );
    assert_eq!(report.parameters.rank_limit, RANK_LIMIT);

    // ---- cold and warm are separate series, each with raw samples ----
    for spec in [fixture.spec_all(), fixture.spec_scoped(SCOPED_SOURCES)] {
        for mode in [Mode::Cold, Mode::Warm] {
            let series = report
                .series(&spec.label, mode)
                .unwrap_or_else(|| panic!("missing series {}/{:?}", spec.label, mode));
            assert_eq!(
                series.samples.len(),
                DEFAULT_REPEATS,
                "raw samples must be kept, not just a summary"
            );
            assert!(series.reader_read_only, "reads must not be able to write");
            assert!(series.reader_query_only, "PRAGMA query_only must be on");
            assert_eq!(
                series.connections_opened,
                if mode == Mode::Cold { DEFAULT_REPEATS } else { 1 },
                "cold opens a connection per sample, warm reuses one"
            );

            for (index, sample) in series.samples.iter().enumerate() {
                assert_eq!(sample.run, index);
                assert_eq!(sample.mode, mode);
                assert_eq!(sample.connection_reused, mode == Mode::Warm);
                assert_eq!(sample.counts.rows_read, expected_rows(&spec));
                assert_eq!(
                    sample.counts.candidates, sample.counts.rows_read,
                    "this fixture has no note or insight excerpts"
                );
                assert_eq!(sample.counts.ranked, RANK_LIMIT);
                assert!(sample.counts.sent >= 1 && sample.counts.sent <= RANK_LIMIT);
                assert_eq!(sample.counts.rendered_items, sample.counts.sent);
                assert!(sample.counts.rendered_bytes > 0);
                assert_eq!(sample.scope.selected_rows, expected_rows(&spec));
                assert_eq!(sample.scope.selected_sources, spec.selected_sources);
                assert!(sample.stages.read_us > 0, "reading rows takes time");
                assert!(sample.stages.render_us > 0);

                // The three phases are a rollup of the five raw stages, never a
                // second, independently invented number.
                assert_eq!(sample.phases.prepare_us, sample.stages.connect_us);
                assert_eq!(
                    sample.phases.query_us,
                    sample.stages.read_us + sample.stages.rank_us
                );
                assert_eq!(
                    sample.phases.render_us,
                    sample.stages.plan_us + sample.stages.render_us
                );
                assert_eq!(
                    sample.phases.total_us,
                    sample.stages.connect_us
                        + sample.stages.read_us
                        + sample.stages.rank_us
                        + sample.stages.plan_us
                        + sample.stages.render_us
                );
                assert!(sample.phases.total_us > 0);
                assert!(!sample.top_chunk_ids.is_empty());
                assert!(sample.top_chunk_ids.len() <= RANK_LIMIT);
            }

            // Distribution: recomputed from the raw samples, independently of
            // the report's own summary code.
            let observed = series
                .samples
                .iter()
                .map(|s| s.phases.total_us)
                .collect::<Vec<_>>();
            let (min, p50, p95, max, mean) = recompute(&observed);
            assert_eq!(series.phases.total_us.count, DEFAULT_REPEATS);
            assert_eq!(series.phases.total_us.min_us, min);
            assert_eq!(series.phases.total_us.p50_us, p50);
            assert_eq!(series.phases.total_us.p95_us, p95);
            assert_eq!(series.phases.total_us.max_us, max);
            assert_eq!(series.phases.total_us.mean_us, mean);
            let read = series
                .samples
                .iter()
                .map(|s| s.stages.read_us)
                .collect::<Vec<_>>();
            let (min, p50, p95, max, mean) = recompute(&read);
            assert_eq!(series.stages.read_us.min_us, min);
            assert_eq!(series.stages.read_us.p50_us, p50);
            assert_eq!(series.stages.read_us.p95_us, p95);
            assert_eq!(series.stages.read_us.max_us, max);
            assert_eq!(series.stages.read_us.mean_us, mean);
        }
    }

    // A narrower scope reads strictly fewer rows, whatever the timings do.
    let all = report.series(SPEC_ALL, Mode::Warm).unwrap();
    let scoped = report.series(SPEC_SCOPED, Mode::Warm).unwrap();
    assert!(
        scoped.samples[0].counts.rows_read < all.samples[0].counts.rows_read,
        "rows read must follow the scope"
    );

    // ---- the read path does not write ----
    assert_eq!(
        fixture.file_sizes(),
        files_before,
        "a read-only retrieval must not change the database files"
    );
    assert_eq!(fixture.row_count().unwrap(), 1000);

    // ---- the log is machine readable and carries no query and no corpus ----
    let needles = fixture.needles();
    let findings = redaction_findings(&lines, &needles);
    assert!(
        findings.is_empty(),
        "the log leaked {} of {} needles (query is needle 0)",
        findings.len(),
        needles.len()
    );
    assert!(needles.len() > 1000, "every chunk is a needle");
    let values = parsed(&lines);
    let unexpected = unexpected_string_paths(&values, LOG_STRING_PATHS);
    assert!(
        unexpected.is_empty(),
        "these fields could carry free text: {unexpected:?}"
    );
    let line_max = values.iter().map(max_string_chars).max().unwrap_or(0);
    assert_eq!(report.safety.findings, 0);
    assert_eq!(report.safety.needles, needles.len());
    assert_eq!(report.safety.max_string_chars, line_max);
    assert!(line_max <= MAX_LOG_STRING_CHARS, "longest string is {line_max}");

    // Identity is what the log is allowed to keep: the top ranked chunk IDs are
    // in the log, and chunk text is not.
    let known = fixture.chunk_ids().into_iter().collect::<BTreeSet<_>>();
    let logged = values
        .iter()
        .filter_map(|value| value.get("top_chunk_ids"))
        .flat_map(|ids| ids.as_array().cloned().unwrap_or_default())
        .filter_map(|id| id.as_str().map(str::to_owned))
        .collect::<BTreeSet<_>>();
    assert!(!logged.is_empty());
    assert!(
        logged.is_subset(&known),
        "logged evidence IDs must be fixture IDs"
    );
    let first = fixture.chunks[0].content.clone();
    assert!(!first.trim().is_empty());
    assert!(
        !lines.iter().any(|line| line.contains(&first)),
        "the log must not carry chunk text, even though it carries chunk IDs"
    );

    // ---- every event kind is present ----
    let events = values.iter().map(event_of).collect::<BTreeSet<_>>();
    assert_eq!(
        events,
        EVENTS.iter().copied().collect::<BTreeSet<_>>(),
        "the log contract lists exactly these events"
    );
    assert_eq!(
        values
            .iter()
            .filter(|value| event_of(value) == EVENTS[1])
            .count(),
        DEFAULT_REPEATS * 4
    );
    assert_eq!(sample_lines(&lines).len(), DEFAULT_REPEATS * 4);
}

#[test]
fn t19a_scoped_selection_reads_only_selected_rows_and_matches_the_production_read() {
    let fixture = fixture();
    let reader = fixture.reader().unwrap();
    let all = fixture.spec_all();
    let scoped = fixture.spec_scoped(SCOPED_SOURCES);

    // Production chat candidate gathering and the scoped SQL read agree row for
    // row, so what is timed and counted is the real read.
    let production = store::scoped_chunks(&reader, &all.notebook_id, all.selection.as_deref()).unwrap();
    let chat = fixture.candidates(&reader, &all).unwrap();
    assert_eq!(rows(&production), rows(&chat));
    assert_eq!(production.len(), 1000);

    let scoped_rows =
        store::scoped_chunks(&reader, &all.notebook_id, scoped.selection.as_deref()).unwrap();
    let scoped_chat = fixture.candidates(&reader, &scoped).unwrap();
    assert_eq!(rows(&scoped_rows), rows(&scoped_chat));
    assert_eq!(scoped_rows.len(), scoped.expected_rows);
    assert_eq!(
        scoped_rows.len(),
        fixture.chunks_per_source() * SCOPED_SOURCES
    );
    assert!(
        scoped_rows.len() < production.len(),
        "a narrower scope must read fewer rows"
    );
    assert!(
        scoped_rows.iter().all(|chunk| scoped
            .selection
            .as_ref()
            .is_some_and(|ids| ids.contains(&chunk.source_id))),
        "only selected sources may be read"
    );

    // The instrumented replay uses the statement the production read prepares
    // and reports SQLite's own counters, so the row count is not only our loop.
    for spec in [&all, &scoped] {
        let counters = fixture.replay(&reader, spec).unwrap();
        assert_eq!(counters.rows_fetched, spec.expected_rows);
        assert_eq!(counters.prepared_statements, 1);
        assert!(counters.vm_steps > 0, "SQLite did the work: {counters:?}");
        assert!(counters.statement_runs >= 1);
    }

    // A sampled retrieval reports exactly the rows this scope reads.
    let sample = fixture
        .measure(
            &reader,
            &RunRequest {
                spec: &scoped,
                mode: Mode::Warm,
                run: 0,
                connection_reused: true,
                connection_seq: 0,
                connect_us: 0,
            },
        )
        .unwrap();
    assert_eq!(sample.counts.rows_read, scoped.expected_rows);
    assert_eq!(sample.counts.rows_read, scoped_rows.len());
}

#[test]
fn t19a_redaction_scan_flags_a_log_that_leaks() {
    let fixture = fixture();
    let report = Baseline::run(&fixture, 1).unwrap();
    let clean = report.log_lines().unwrap();
    let needles = fixture.needles();
    assert!(
        redaction_findings(&clean, &needles).is_empty(),
        "the real log is clean"
    );

    // Positive control: the scan must be able to fail, otherwise the clean
    // result above proves nothing.
    let mut leaked = clean.clone();
    leaked.push(format!(
        r#"{{"event":"retrieval_perf_sample","note":"{}"}}"#,
        PERF_QUERY
    ));
    let findings = redaction_findings(&leaked, &needles);
    assert_eq!(findings.len(), 1, "{findings:?}");
    assert_eq!(findings[0].needle, 0, "needle 0 is the query");
    assert_eq!(findings[0].line, clean.len());

    // Corpus text and the planted sentinel are caught the same way.
    let mut corpus_leak = clean.clone();
    corpus_leak.push(format!(
        r#"{{"event":"retrieval_perf_sample","note":"{}"}}"#,
        fixture.chunks[7].content
    ));
    assert_eq!(redaction_findings(&corpus_leak, &needles).len(), 1);
    let mut sentinel_leak = clean.clone();
    sentinel_leak.push(format!(
        r#"{{"event":"retrieval_perf_sample","note":"{}"}}"#,
        fixture.sentinel
    ));
    assert_eq!(redaction_findings(&sentinel_leak, &needles).len(), 1);

    // Structural control: a new field is rejected by the path allowlist even
    // when it carries text the fixture does not contain.
    let values = parsed(&clean);
    assert!(unexpected_string_paths(&values, LOG_STRING_PATHS).is_empty());
    let mut extra = values.clone();
    extra[0]["machine"]["notes"] = Value::String("a new string field".into());
    let flagged = unexpected_string_paths(&extra, LOG_STRING_PATHS);
    assert_eq!(flagged, vec!["machine.notes".to_owned()]);
    let mut numeric = values.clone();
    numeric[0]["machine"]["worker_count"] = Value::from(4);
    assert!(
        unexpected_string_paths(&numeric, LOG_STRING_PATHS).is_empty(),
        "numbers and nulls stay allowed; only new string fields need review"
    );
    // ... and a fitted guard: the same new field, holding corpus text, is
    // caught by the needle scan as well, so the two checks overlap rather than
    // leaving a gap between them.
    let mut both = values.clone();
    both[0]["machine"]["notes"] = Value::String(fixture.chunks[3].content.clone());
    assert_eq!(unexpected_string_paths(&both, LOG_STRING_PATHS).len(), 1);
    let both_lines = both
        .iter()
        .map(|value| serde_json::to_string(value).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(redaction_findings(&both_lines, &needles).len(), 1);
}

#[test]
fn t19a_fixture_is_deterministic_and_its_digest_tracks_the_corpus() {
    let first = fixture();
    let second = fixture();
    assert_eq!(first.info.chunks, second.info.chunks);
    assert_eq!(first.info.digest, second.info.digest);
    assert_eq!(first.info.content_bytes, second.info.content_bytes);
    assert_eq!(first.info.chunk_chars_max, 1400);
    assert_eq!(first.info.chunk_chars_min, 1220);
    assert_eq!(first.source_ids, second.source_ids);
    assert_eq!(corpus_rows(&first.chunks), corpus_rows(&second.chunks));

    let other = Fixture::build_with_seed("retrieval-1k-alt", 0x5EED_0000_0000_0002).unwrap();
    assert_eq!(other.info.chunks, first.info.chunks);
    assert_eq!(other.info.sources, first.info.sources);
    assert_ne!(
        other.info.digest, first.info.digest,
        "the digest must follow the corpus, not a constant"
    );
    assert_eq!(
        first.info.digest,
        corpus_digest(&first.chunks),
        "the recorded digest describes the chunks that were inserted"
    );
    assert!(
        first
            .needles()
            .iter()
            .any(|needle| needle.contains(open_notebook_core::retrieval_perf::CORPUS_SENTINEL)),
        "the sentinel is planted in the corpus"
    );
}
