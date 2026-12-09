//! T19-A: a repeatable local-retrieval performance baseline.
//!
//! # What "one local retrieval" means here
//!
//! A retrieval-mode notebook chat turn is: read the scoped candidates, rank
//! them, plan what fits the model window, render the context, then call a
//! provider. Only the first four steps run on this machine, so the baseline
//! measures exactly those and never touches the network:
//!
//! | stage | production call it mirrors |
//! |---|---|
//! | `connect` | the read-only connection `AppState::db_read` hands to a reader |
//! | `read` | `evidence::chat_evidence`, the call `notebook_chat::run` makes |
//! | `rank` | `retrieval::bm25(.., 100)` + `.take(12)`, the sparse branch of `api::rank_chunks` |
//! | `plan` | `context_plan::plan`, same request the chat turn builds |
//! | `render` | `retrieval::context_with_budget(&sent, usize::MAX)` |
//!
//! The stages roll up into the three phases a slow turn has to be attributed
//! to: `prepare` (`connect`), `query` (`read` + `rank`) and `render`
//! (`plan` + `render`). Every rollup is the sum of its stages, so a log reader
//! can always get back to the raw numbers.
//!
//! # Cold and warm
//!
//! * **cold** — a fresh read-only connection per sample, so the per-connection
//!   SQLite page cache starts empty. This is the first read after the app opens
//!   a workspace.
//! * **warm** — one connection, already used for an unmeasured warmup retrieval,
//!   then reused for every sample. This is steady state, where the app's reader
//!   pool hands back a connection that already has the pages.
//!
//! The classification is connection reuse. Neither mode drops the operating
//! system's file cache (that needs host privileges), so these are not
//! "cold machine boot" numbers; `fixture.db_bytes` and the recorded build
//! profile are what make the comparison reproducible.
//!
//! # What is recorded
//!
//! Per sample: candidate chunks, rows read, ranked and sent counts, rendered
//! size, the five stage timings, the three phase rollups, and the identifier of
//! the scope. Per series: the raw samples plus min/p50/p90/p95/max/mean for
//! every stage and phase, computed by nearest rank. Plus machine metadata
//! (OS, arch, CPU, cores, physical memory, build profile, core version) and
//! fixture metadata (seed, sources, chunks, sizes, corpus digest, WAL size).
//!
//! # What is never recorded
//!
//! No query text and no document text. The log carries digests, counts, sizes,
//! timings and IDs, matching the rule already used by `context_plan::summary`
//! and `evidence`. This is enforced, not just intended:
//!
//! * every log line is JSON built from a fixed field set, and
//!   [`unexpected_string_paths`] rejects any string field outside
//!   [`LOG_STRING_PATHS`];
//! * [`redaction_findings`] scans the emitted lines for the query and for every
//!   chunk of the fixture (see `tests/retrieval_perf.rs`, which also asserts
//!   that this scan can fail).
//!
//! # Limits
//!
//! `rows_read` counts the chunk rows the scoped read materialized, and is
//! cross-checked two ways: against `SELECT COUNT(*)` over the same scope, and
//! against an instrumented replay of `store::scoped_chunks_sql` that also
//! reports SQLite's own `SQLITE_STMTSTATUS_VM_STEP` / `FULLSCAN_STEP` counters
//! for that statement. It is a row count, not a page or byte count.

use crate::{
    ApiError, Result, context_plan, evidence, notebook_chat::settings::ChatSettings, now, retrieval,
    retrieval::Chunk,
    store::{self, Page, SourceIdentity},
};
use rusqlite::{Connection, MAIN_DB, OpenFlags, StatementStatus, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub const SCHEMA: u32 = 1;
/// Every log line is JSON with an `event` name from this list.
pub const EVENTS: [&str; 5] = [
    "retrieval_perf",
    "retrieval_perf_sample",
    "retrieval_perf_series",
    "retrieval_perf_sqlite",
    "retrieval_perf_safety",
];
pub const PERF_NOTEBOOK_ID: &str = "nb-perf";
pub const FIXTURE_NAME: &str = "retrieval-1k";
pub const FIXTURE_SEED: u64 = 0x5EED_19A1_0000_0001;
pub const FIXTURE_SOURCES: usize = 8;
pub const FIXTURE_CHUNKS_PER_SOURCE: usize = 125;
/// The fixture query. It lives here, never in the log; the log records
/// `parameters.query_digest` and `parameters.query_chars` instead.
pub const PERF_QUERY: &str = "How does photosynthesis calibration drift in continuous cell cultures?";
/// The provider kind a local-first workspace uses by default. It only selects
/// the default context window (Ollama 4096, others 8192) in `context_plan`.
pub const PROVIDER_KIND: &str = "ollama";
/// The limit `notebook_chat::run` passes to `api::rank_chunks`, with the
/// `.max(100)` sparse over-fetch `rank_chunks` itself applies.
pub const RANK_LIMIT: usize = 12;
pub const DEFAULT_REPEATS: usize = 5;
pub const WARMUPS: usize = 1;
pub const SPEC_ALL: &str = "notebook_1k";
pub const SPEC_SCOPED: &str = "scoped_250";
pub const SCOPED_SOURCES: usize = 2;
/// Any log string longer than this is a bug, not a measurement.
pub const MAX_LOG_STRING_CHARS: usize = 120;
/// How many ranked chunk IDs a sample keeps. IDs are allowed in a log the same
/// way `context_plan::summary` allows them; document text is not.
pub const LOGGED_CHUNK_IDS: usize = 3;
/// The only field paths a log line may hold a string at. Anything else fails
/// `unexpected_string_paths`, so adding a free-text field is a deliberate,
/// reviewed change rather than an accident.
pub const LOG_STRING_PATHS: &[&str] = &[
    "event",
    "generated_at",
    "machine.os",
    "machine.os_detail",
    "machine.arch",
    "machine.cpu_model",
    "machine.cpu_model_source",
    "machine.memory_source",
    "machine.build_profile",
    "machine.rust_toolchain",
    "machine.core_version",
    "fixture.name",
    "fixture.digest",
    "fixture.journal_mode",
    "parameters.query_digest",
    "parameters.provider_kind",
    "spec",
    "mode",
    "top_chunk_ids[]",
];
/// Fixed sentence planted in every fixture source, so a reviewer has a phrase
/// to grep for in the log. It is also one of the redaction needles.
pub const CORPUS_SENTINEL: &str = "FIXTURE-SENTINEL-9f2b-DO-NOT-LOG";
/// `retrieval::chunk_pages` takes 1400 characters and backs up 180 before the
/// next chunk when it finds a sentence break; punctuation-free text therefore
/// strides exactly this far, which is what makes the fixture chunk count exact.
const CHUNK_STRIDE: usize = 1220;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Cold,
    Warm,
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/// Machine and sample metadata for one run. Every optional field is `None`
/// (serialized as `null`) when the platform does not expose it, rather than
/// being guessed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MachineInfo {
    pub os: String,
    pub os_detail: Option<String>,
    pub arch: String,
    pub cpu_model: Option<String>,
    pub cpu_model_source: String,
    pub logical_cores: Option<usize>,
    pub total_memory_kib: Option<u64>,
    pub available_memory_kib: Option<u64>,
    pub memory_source: String,
    pub build_profile: String,
    pub rust_toolchain: Option<String>,
    pub core_version: String,
}

impl MachineInfo {
    pub fn detect() -> Self {
        let (cpu_model, cpu_model_source) = cpu_model();
        let (total, available, memory_source) = physical_memory();
        Self {
            os: std::env::consts::OS.to_owned(),
            os_detail: std::env::var("OS").ok().filter(|v| !v.is_empty()),
            arch: std::env::consts::ARCH.to_owned(),
            cpu_model,
            cpu_model_source: cpu_model_source.to_owned(),
            logical_cores: std::thread::available_parallelism()
                .ok()
                .map(|count| count.get()),
            total_memory_kib: total,
            available_memory_kib: available,
            memory_source: memory_source.to_owned(),
            build_profile: if cfg!(debug_assertions) {
                "debug".to_owned()
            } else {
                "release".to_owned()
            },
            rust_toolchain: std::env::var("RUSTUP_TOOLCHAIN")
                .ok()
                .filter(|value| !value.is_empty()),
            core_version: env!("CARGO_PKG_VERSION").to_owned(),
        }
    }
}

fn cpu_model() -> (Option<String>, &'static str) {
    if let Ok(identifier) = std::env::var("PROCESSOR_IDENTIFIER")
        && !identifier.is_empty()
    {
        // Windows exposes family/model/stepping, not the marketing name. The
        // marketing name would need a registry read, which this harness
        // deliberately avoids so the test stays hermetic.
        return (Some(identifier), "PROCESSOR_IDENTIFIER");
    }
    if let Ok(info) = std::fs::read_to_string("/proc/cpuinfo")
        && let Some(name) = info
            .lines()
            .find_map(|line| line.strip_prefix("model name"))
            .and_then(|rest| rest.split(':').nth(1))
    {
        return (Some(name.trim().to_owned()), "/proc/cpuinfo");
    }
    (None, "unavailable")
}

#[cfg(windows)]
fn physical_memory() -> (Option<u64>, Option<u64>, &'static str) {
    #[repr(C)]
    #[derive(Default)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        ..Default::default()
    };
    // SAFETY: the pointer is valid for the write, and `length` above is the
    // size of exactly this struct, which is what the API reads first.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        return (None, None, "GlobalMemoryStatusEx_failed");
    }
    (
        Some(status.total_phys / 1024),
        Some(status.avail_phys / 1024),
        "GlobalMemoryStatusEx",
    )
}

#[cfg(target_os = "linux")]
fn physical_memory() -> (Option<u64>, Option<u64>, &'static str) {
    let Ok(info) = std::fs::read_to_string("/proc/meminfo") else {
        return (None, None, "/proc/meminfo");
    };
    let field = |name: &str| {
        info.lines()
            .find(|line| line.starts_with(name))
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|value| value.parse::<u64>().ok())
    };
    (field("MemTotal:"), field("MemAvailable:"), "/proc/meminfo")
}

#[cfg(not(any(windows, target_os = "linux")))]
fn physical_memory() -> (Option<u64>, Option<u64>, &'static str) {
    (None, None, "unavailable")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FixtureInfo {
    pub name: String,
    pub seed: u64,
    pub sources: usize,
    pub chunks: usize,
    pub chunks_per_source: usize,
    pub notebook_chunk_rows: usize,
    pub chunk_chars_min: usize,
    pub chunk_chars_max: usize,
    pub chunk_chars_total: usize,
    pub content_bytes: usize,
    pub digest: String,
    pub journal_mode: String,
    pub db_bytes: u64,
    pub wal_bytes: u64,
}

/// One scope over the fixture: the whole notebook, or a subset of its sources.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spec {
    pub label: String,
    pub notebook_id: String,
    pub selection: Option<Vec<String>>,
    pub expected_rows: usize,
    pub selected_sources: usize,
}

impl Spec {
    /// The `source_ids` shape the chat request uses. No `source_ids` at all is
    /// the "whole notebook" scope `ChatSelection` treats as every member.
    pub fn body(&self) -> Value {
        match &self.selection {
            Some(ids) => json!({ "source_ids": ids }),
            None => json!({}),
        }
    }
}

pub struct Fixture {
    /// RAII guard: the temporary workspace lives exactly as long as the fixture.
    _dir: tempfile::TempDir,
    db_path: PathBuf,
    connection: Connection,
    pub info: FixtureInfo,
    pub sentinel: String,
    pub source_ids: Vec<String>,
    pub chunks: Vec<Chunk>,
}

impl Fixture {
    /// The fixed 1,000-chunk fixture every baseline run uses.
    pub fn build() -> Result<Self> {
        Self::build_with_seed(FIXTURE_NAME, FIXTURE_SEED)
    }

    /// The same generator with another seed, used to prove the corpus digest
    /// follows the content rather than a constant.
    pub fn build_with_seed(name: &str, seed: u64) -> Result<Self> {
        Self::build_sized(name, seed, FIXTURE_SOURCES, FIXTURE_CHUNKS_PER_SOURCE)
    }

    pub fn build_sized(
        name: &str,
        seed: u64,
        sources: usize,
        chunks_per_source: usize,
    ) -> Result<Self> {
        if sources == 0 || chunks_per_source == 0 {
            return Err(ApiError::validation("性能夹具至少需要一个来源和一个分块"));
        }
        let dir = tempfile::tempdir().map_err(|error| {
            ApiError::internal(format!("无法创建性能夹具目录：{error}"))
        })?;
        let db_path = dir.path().join("notebook.sqlite3");
        let connection = Connection::open(&db_path)?;
        store::initialize(&connection)?;
        connection.execute(
            "INSERT INTO notebooks(id,name,description,created_at,updated_at) VALUES(?1,?2,'',?3,?3)",
            rusqlite::params![PERF_NOTEBOOK_ID, name, now()],
        )?;
        // One transaction: the workspace runs `synchronous=FULL`, and 1,000
        // autocommitted inserts would be 1,000 fsyncs of fixture setup time.
        let tx = connection.unchecked_transaction()?;
        let mut source_ids = Vec::with_capacity(sources);
        let mut chunks = Vec::with_capacity(sources * chunks_per_source);
        for index in 0..sources {
            let source_id = format!("perf-src-{index:02}");
            let text = corpus(seed, index, chunks_per_source);
            store::insert_library_source_with_id(
                &tx,
                Some(PERF_NOTEBOOK_ID),
                &format!("Source {:02} · cultivation notes", index + 1),
                "text",
                vec![Page {
                    page: Some(1),
                    text,
                }],
                None,
                Some(source_id.clone()),
                SourceIdentity::LegacyContent,
            )?;
            // The production import stamps `now()`, which has millisecond
            // resolution: sources imported in the same millisecond would sort
            // by ID only in one of the two read paths. Distinct timestamps make
            // source order identical in `scoped_chunks` (created_at, ordinal)
            // and in `chat_evidence` (created_at, id), so the two reads can be
            // compared row for row.
            tx.execute(
                "UPDATE sources SET created_at=?1 WHERE id=?2",
                rusqlite::params![format!("2026-01-01T00:00:{index:02}.000Z"), source_id],
            )?;
            chunks.extend(store::source_chunks(&tx, &source_id)?);
            source_ids.push(source_id);
        }
        tx.commit()?;
        // Fold the WAL back into the database file so a cold read is a read of
        // the workspace, not of a pending log.
        connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;

        let journal_mode: String =
            connection.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
        let (db_bytes, wal_bytes) = file_sizes(&db_path);
        let lengths = chunks
            .iter()
            .map(|chunk| chunk.content.chars().count())
            .collect::<Vec<_>>();
        let digest = corpus_digest(&chunks);
        let info = FixtureInfo {
            name: name.to_owned(),
            seed,
            sources,
            chunks: chunks.len(),
            chunks_per_source,
            notebook_chunk_rows: notebook_chunk_rows(&connection, PERF_NOTEBOOK_ID)?,
            chunk_chars_min: lengths.iter().copied().min().unwrap_or(0),
            chunk_chars_max: lengths.iter().copied().max().unwrap_or(0),
            chunk_chars_total: lengths.iter().sum(),
            content_bytes: chunks.iter().map(|chunk| chunk.content.len()).sum(),
            digest,
            journal_mode: journal_mode.to_lowercase(),
            db_bytes,
            wal_bytes,
        };
        Ok(Self {
            _dir: dir,
            db_path,
            connection,
            info,
            sentinel: CORPUS_SENTINEL.to_owned(),
            source_ids,
            chunks,
        })
    }

    pub fn path(&self) -> &Path {
        &self.db_path
    }

    pub fn db(&self) -> &Connection {
        &self.connection
    }

    pub fn chunks_per_source(&self) -> usize {
        self.info.chunks_per_source
    }

    /// A reader set up the way `AppState::db_read` sets one up: read-only,
    /// `NO_MUTEX`, 5s busy timeout, `query_only` and foreign keys on.
    pub fn reader(&self) -> Result<Connection> {
        read_only_connection(&self.db_path)
    }

    pub fn row_count(&self) -> Result<usize> {
        Ok(self
            .connection
            .query_row("SELECT COUNT(*) FROM chunks", [], |row| {
                row.get::<_, i64>(0)
            })? as usize)
    }

    /// Main database and WAL size. A read-only retrieval must leave both alone.
    pub fn file_sizes(&self) -> (u64, u64) {
        file_sizes(&self.db_path)
    }

    /// Every string the log must not contain: the query, the planted sentinel,
    /// and the full text of every chunk.
    pub fn needles(&self) -> Vec<String> {
        let mut needles = Vec::with_capacity(self.chunks.len() + 2);
        needles.push(PERF_QUERY.to_owned());
        needles.push(self.sentinel.clone());
        needles.extend(self.chunks.iter().map(|chunk| chunk.content.clone()));
        needles
    }

    pub fn chunk_ids(&self) -> Vec<String> {
        self.chunks.iter().map(|chunk| chunk.id.clone()).collect()
    }

    pub fn spec_all(&self) -> Spec {
        Spec {
            label: SPEC_ALL.to_owned(),
            notebook_id: PERF_NOTEBOOK_ID.to_owned(),
            selection: None,
            expected_rows: self.chunks.len(),
            selected_sources: self.source_ids.len(),
        }
    }

    pub fn spec_scoped(&self, take: usize) -> Spec {
        let ids = self
            .source_ids
            .iter()
            .take(take)
            .cloned()
            .collect::<Vec<_>>();
        let expected_rows = self
            .chunks
            .iter()
            .filter(|chunk| ids.contains(&chunk.source_id))
            .count();
        Spec {
            label: format!("scoped_{expected_rows}"),
            notebook_id: PERF_NOTEBOOK_ID.to_owned(),
            selection: Some(ids),
            expected_rows,
            selected_sources: take,
        }
    }

    /// The production candidate gathering for this scope, exactly as
    /// `notebook_chat::run` calls it.
    pub fn candidates(&self, db: &Connection, spec: &Spec) -> Result<Vec<Chunk>> {
        let selection = evidence::ChatSelection::parse(&spec.body())?;
        Ok(evidence::chat_evidence(db, &spec.notebook_id, &selection, true)?.candidates)
    }

    /// Re-reads the scope with the statement `store::scoped_chunks` prepares
    /// and reports SQLite's own counters for it.
    pub fn replay(&self, db: &Connection, spec: &Spec) -> Result<SqliteCounters> {
        let sql = store::scoped_chunks_sql(spec.selection.as_deref().map(<[String]>::len));
        let mut statement = db.prepare(&sql)?;
        let vm_before = i64::from(statement.get_status(StatementStatus::VmStep));
        let fullscan_before = i64::from(statement.get_status(StatementStatus::FullscanStep));
        let runs_before = i64::from(statement.get_status(StatementStatus::Run));
        let mut rows_fetched = 0usize;
        {
            let mut rows = match &spec.selection {
                Some(ids) => {
                    let params = std::iter::once(spec.notebook_id.clone())
                        .chain(ids.iter().cloned())
                        .collect::<Vec<_>>();
                    statement.query(params_from_iter(params.iter()))?
                }
                None => statement.query([&spec.notebook_id])?,
            };
            while rows.next()?.is_some() {
                rows_fetched += 1;
            }
        }
        Ok(SqliteCounters {
            spec: spec.label.clone(),
            rows_fetched,
            vm_steps: i64::from(statement.get_status(StatementStatus::VmStep)) - vm_before,
            fullscan_steps: i64::from(statement.get_status(StatementStatus::FullscanStep))
                - fullscan_before,
            statement_runs: i64::from(statement.get_status(StatementStatus::Run)) - runs_before,
            prepared_statements: 1,
        })
    }

    /// One retrieval over this scope, staged. `connect_us` is 0 unless the
    /// caller just opened the connection and wants that cost attributed.
    pub fn measure(&self, db: &Connection, request: &RunRequest<'_>) -> Result<Sample> {
        let selection = evidence::ChatSelection::parse(&request.spec.body())?;

        let started = Instant::now();
        let candidates = evidence::chat_evidence(db, &request.spec.notebook_id, &selection, true)?
            .candidates;
        let read_us = micros(started);

        let started = Instant::now();
        let sparse = retrieval::bm25(&candidates, PERF_QUERY, RANK_LIMIT.max(100));
        let ranked = sparse.into_iter().take(RANK_LIMIT).collect::<Vec<_>>();
        let rank_us = micros(started);

        let started = Instant::now();
        let window = context_plan::window(None, PROVIDER_KIND);
        let prompt = ChatSettings::default().prompt(window, PERF_QUERY)?;
        let plan = context_plan::plan(&context_plan::PlanRequest {
            budget: prompt.budget,
            full_text: false,
            chunks: &ranked,
            history: &[],
        })?;
        let sent = plan
            .selected
            .iter()
            .filter_map(|index| ranked.get(*index).cloned())
            .collect::<Vec<_>>();
        let plan_us = micros(started);

        let started = Instant::now();
        let context = retrieval::context_with_budget(&sent, usize::MAX)?;
        let render_us = micros(started);

        let stages = Stages {
            connect_us: request.connect_us,
            read_us,
            rank_us,
            plan_us,
            render_us,
        };
        Ok(Sample {
            schema: SCHEMA,
            spec: request.spec.label.clone(),
            mode: request.mode,
            run: request.run,
            connection_seq: request.connection_seq,
            connection_reused: request.connection_reused,
            phases: Phases::of(&stages),
            stages,
            counts: Counts {
                candidates: candidates.len(),
                rows_read: candidates.len(),
                ranked: ranked.len(),
                sent: sent.len(),
                rendered_items: plan.selected.len(),
                rendered_bytes: context.len(),
            },
            scope: ScopeCounts {
                selected_sources: request.spec.selected_sources,
                selected_rows: request.spec.expected_rows,
            },
            top_chunk_ids: ranked
                .iter()
                .take(LOGGED_CHUNK_IDS)
                .map(|chunk| chunk.id.clone())
                .collect(),
        })
    }
}

/// The measured scope and identity of one sample.
pub struct RunRequest<'a> {
    pub spec: &'a Spec,
    pub mode: Mode,
    pub run: usize,
    pub connection_reused: bool,
    pub connection_seq: usize,
    pub connect_us: u64,
}

fn micros(started: Instant) -> u64 {
    started.elapsed().as_micros() as u64
}

fn file_sizes(db_path: &Path) -> (u64, u64) {
    let size = |path: PathBuf| std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    (
        size(db_path.to_path_buf()),
        size(PathBuf::from(format!("{}-wal", db_path.display()))),
    )
}

fn notebook_chunk_rows(db: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM chunks c JOIN notebook_sources ns ON ns.source_id=c.source_id
         WHERE ns.notebook_id=?1",
        [notebook_id],
        |row| row.get::<_, i64>(0),
    )? as usize)
}

/// Read-only connections are opened the way `AppState::db_read` opens them, so
/// the retrieval read path cannot write even if it tried.
pub fn read_only_connection(db_path: &Path) -> Result<Connection> {
    let connection = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch("PRAGMA query_only=ON; PRAGMA foreign_keys=ON;")?;
    Ok(connection)
}

// ---------------------------------------------------------------------------
// Fixture corpus
// ---------------------------------------------------------------------------

/// xorshift64*, so the fixture is reproducible without another dependency.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed | 1)
    }

    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
}

/// Words the fixture query can hit, plus filler. No character in this list is a
/// sentence break for `retrieval::chunk_pages`, which is what keeps the chunk
/// count exact; the CJK entries keep the tokenizer's other branch exercised.
const VOCABULARY: [&str; 32] = [
    "photosynthesis",
    "calibration",
    "drift",
    "continuous",
    "cell",
    "cultures",
    "bioreactor",
    "sampling",
    "variance",
    "optical",
    "density",
    "nitrate",
    "temperature",
    "buffer",
    "harvest",
    "strain",
    "yield",
    "pigment",
    "assay",
    "chamber",
    "irradiance",
    "medium",
    "inoculum",
    "respiration",
    "probe",
    "baseline",
    "测量",
    "培养",
    "光合作用",
    "样本",
    "温度",
    "细胞",
];

/// One source page: exactly `chunks * CHUNK_STRIDE` characters, so the
/// production chunker produces exactly `chunks` chunks for it.
fn corpus(seed: u64, source_index: usize, chunks: usize) -> String {
    let target = chunks * CHUNK_STRIDE;
    let mut rng = Rng::new(seed ^ ((source_index as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15)));
    let mut text = String::with_capacity(target + 64);
    text.push_str(CORPUS_SENTINEL);
    while text.chars().count() < target {
        text.push(' ');
        text.push_str(VOCABULARY[(rng.next() % VOCABULARY.len() as u64) as usize]);
    }
    text.chars().take(target).collect()
}

/// A digest over source, ordinal and text of every chunk. It describes the
/// corpus without containing any of it.
pub fn corpus_digest(chunks: &[Chunk]) -> String {
    let mut hasher = Sha256::new();
    for chunk in chunks {
        hasher.update(chunk.source_id.as_bytes());
        hasher.update([0]);
        hasher.update(chunk.ordinal.to_le_bytes());
        hasher.update([0]);
        hasher.update(chunk.content.as_bytes());
        hasher.update([0]);
    }
    format!("{:x}", hasher.finalize())
}

// ---------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Stages {
    pub connect_us: u64,
    pub read_us: u64,
    pub rank_us: u64,
    pub plan_us: u64,
    pub render_us: u64,
}

/// The three phases a slow turn has to be attributed to. Each one is the sum of
/// the stages it covers, never an independently measured number.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Phases {
    pub prepare_us: u64,
    pub query_us: u64,
    pub render_us: u64,
    pub total_us: u64,
}

impl Phases {
    fn of(stages: &Stages) -> Self {
        let prepare_us = stages.connect_us;
        let query_us = stages.read_us + stages.rank_us;
        let render_us = stages.plan_us + stages.render_us;
        Self {
            prepare_us,
            query_us,
            render_us,
            total_us: prepare_us + query_us + render_us,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Counts {
    /// Chunks handed to ranking.
    pub candidates: usize,
    /// Chunk rows materialized from the `chunks` table for this scope.
    pub rows_read: usize,
    pub ranked: usize,
    pub sent: usize,
    pub rendered_items: usize,
    pub rendered_bytes: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScopeCounts {
    pub selected_sources: usize,
    pub selected_rows: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Sample {
    pub schema: u32,
    pub spec: String,
    pub mode: Mode,
    pub run: usize,
    pub connection_seq: usize,
    pub connection_reused: bool,
    pub stages: Stages,
    pub phases: Phases,
    pub counts: Counts,
    pub scope: ScopeCounts,
    pub top_chunk_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SqliteCounters {
    pub spec: String,
    pub rows_fetched: usize,
    pub vm_steps: i64,
    pub fullscan_steps: i64,
    pub statement_runs: i64,
    pub prepared_statements: usize,
}

/// Nearest-rank distribution, no interpolation: with `n` samples, `p95` is the
/// `ceil(0.95n)`-th smallest. The raw samples are kept next to it, so a reader
/// can always compute something else.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Distribution {
    pub count: usize,
    pub min_us: u64,
    pub p50_us: u64,
    pub p90_us: u64,
    pub p95_us: u64,
    pub max_us: u64,
    pub mean_us: u64,
}

impl Distribution {
    pub fn of(values: &[u64]) -> Self {
        let mut sorted = values.to_vec();
        sorted.sort_unstable();
        let nearest = |percent: f64| -> u64 {
            if sorted.is_empty() {
                return 0;
            }
            let rank = (percent * sorted.len() as f64).ceil() as usize;
            sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
        };
        Self {
            count: sorted.len(),
            min_us: sorted.first().copied().unwrap_or(0),
            p50_us: nearest(0.50),
            p90_us: nearest(0.90),
            p95_us: nearest(0.95),
            max_us: sorted.last().copied().unwrap_or(0),
            mean_us: if sorted.is_empty() {
                0
            } else {
                (sorted.iter().sum::<u64>() as f64 / sorted.len() as f64).round() as u64
            },
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct StageDistributions {
    pub connect_us: Distribution,
    pub read_us: Distribution,
    pub rank_us: Distribution,
    pub plan_us: Distribution,
    pub render_us: Distribution,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct PhaseDistributions {
    pub prepare_us: Distribution,
    pub query_us: Distribution,
    pub render_us: Distribution,
    pub total_us: Distribution,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Series {
    pub spec: String,
    pub mode: Mode,
    pub warmups: usize,
    pub connections_opened: usize,
    pub reader_read_only: bool,
    pub reader_query_only: bool,
    pub samples: Vec<Sample>,
    pub stages: StageDistributions,
    pub phases: PhaseDistributions,
}

fn measure_series(fixture: &Fixture, spec: &Spec, mode: Mode, repeats: usize) -> Result<Series> {
    let mut samples = Vec::with_capacity(repeats);
    let mut connections_opened = 0usize;
    let mut read_only: Option<bool> = None;
    let mut query_only_flag: Option<bool> = None;
    let mut reader: Option<Connection> = None;
    let mut pending_connect_us = 0u64;

    if mode == Mode::Warm {
        let (connection, connect_us) = open_reader(fixture)?;
        connections_opened += 1;
        read_only = Some(connection.is_readonly(MAIN_DB)?);
        query_only_flag = Some(is_query_only(&connection)?);
        pending_connect_us = connect_us;
        reader = Some(connection);
    }

    for run in 0..repeats {
        let connection_seq = if mode == Mode::Cold {
            let (connection, connect_us) = open_reader(fixture)?;
            connections_opened += 1;
            read_only = Some(connection.is_readonly(MAIN_DB)?);
            query_only_flag = Some(is_query_only(&connection)?);
            pending_connect_us = connect_us;
            reader = Some(connection);
            connections_opened
        } else {
            0
        };
        let connection = reader
            .as_ref()
            .ok_or_else(|| ApiError::internal("性能基线缺少读取连接"))?;
        if mode == Mode::Warm && run == 0 {
            // One unmeasured retrieval, so the sample set is steady state and
            // not a mix of first-touch and steady-state reads.
            for _ in 0..WARMUPS {
                fixture.measure(
                    connection,
                    &RunRequest {
                        spec,
                        mode,
                        run,
                        connection_reused: true,
                        connection_seq: 0,
                        connect_us: 0,
                    },
                )?;
            }
        }
        samples.push(fixture.measure(
            connection,
            &RunRequest {
                spec,
                mode,
                run,
                connection_reused: mode == Mode::Warm,
                connection_seq,
                connect_us: if mode == Mode::Cold {
                    pending_connect_us
                } else {
                    0
                },
            },
        )?);
        if mode == Mode::Cold {
            reader = None;
        }
    }

    let stage_values = |pick: fn(&Sample) -> u64| {
        samples.iter().map(pick).collect::<Vec<_>>()
    };
    Ok(Series {
        spec: spec.label.clone(),
        mode,
        warmups: if mode == Mode::Warm { WARMUPS } else { 0 },
        connections_opened,
        reader_read_only: read_only.unwrap_or(false),
        reader_query_only: query_only_flag.unwrap_or(false),
        stages: StageDistributions {
            connect_us: Distribution::of(&stage_values(|s| s.stages.connect_us)),
            read_us: Distribution::of(&stage_values(|s| s.stages.read_us)),
            rank_us: Distribution::of(&stage_values(|s| s.stages.rank_us)),
            plan_us: Distribution::of(&stage_values(|s| s.stages.plan_us)),
            render_us: Distribution::of(&stage_values(|s| s.stages.render_us)),
        },
        phases: PhaseDistributions {
            prepare_us: Distribution::of(&stage_values(|s| s.phases.prepare_us)),
            query_us: Distribution::of(&stage_values(|s| s.phases.query_us)),
            render_us: Distribution::of(&stage_values(|s| s.phases.render_us)),
            total_us: Distribution::of(&stage_values(|s| s.phases.total_us)),
        },
        samples,
    })
}

fn open_reader(fixture: &Fixture) -> Result<(Connection, u64)> {
    let started = Instant::now();
    let connection = fixture.reader()?;
    Ok((connection, micros(started)))
}

fn is_query_only(connection: &Connection) -> Result<bool> {
    Ok(connection.pragma_query_value(None, "query_only", |row| row.get::<_, bool>(0))?)
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Parameters {
    pub repeats: usize,
    pub warmups: usize,
    pub rank_limit: usize,
    pub provider_kind: String,
    pub query_digest: String,
    pub query_chars: usize,
    pub render_budget_chars: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Safety {
    pub needles: usize,
    pub findings: usize,
    pub max_string_chars: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Baseline {
    pub schema: u32,
    pub generated_at: String,
    pub machine: MachineInfo,
    pub fixture: FixtureInfo,
    pub parameters: Parameters,
    pub series: Vec<Series>,
    pub sqlite: Vec<SqliteCounters>,
    pub safety: Safety,
}

impl Baseline {
    /// Runs both scopes cold and warm, then replays each scope under SQLite's
    /// own statement counters.
    pub fn run(fixture: &Fixture, repeats: usize) -> Result<Self> {
        if repeats == 0 {
            return Err(ApiError::validation("性能基线至少需要一次重复"));
        }
        let specs = [fixture.spec_all(), fixture.spec_scoped(SCOPED_SOURCES)];
        let mut series = Vec::with_capacity(specs.len() * 2);
        let mut sqlite = Vec::with_capacity(specs.len());
        for spec in &specs {
            for mode in [Mode::Cold, Mode::Warm] {
                series.push(measure_series(fixture, spec, mode, repeats)?);
            }
        }
        let reader = fixture.reader()?;
        for spec in &specs {
            sqlite.push(fixture.replay(&reader, spec)?);
        }
        let mut report = Self {
            schema: SCHEMA,
            generated_at: now(),
            machine: MachineInfo::detect(),
            fixture: fixture.info.clone(),
            parameters: Parameters {
                repeats,
                warmups: WARMUPS,
                rank_limit: RANK_LIMIT,
                provider_kind: PROVIDER_KIND.to_owned(),
                query_digest: format!("{:x}", Sha256::digest(PERF_QUERY.as_bytes())),
                query_chars: PERF_QUERY.chars().count(),
                render_budget_chars: usize::MAX as u64,
            },
            series,
            sqlite,
            safety: Safety {
                needles: 0,
                findings: 0,
                max_string_chars: 0,
            },
        };
        // The report attests to its own log: the counts below are recomputed by
        // the test from the same lines, and the test also checks that the scan
        // can fail.
        let needles = fixture.needles();
        let lines = report.log_lines()?;
        let values = parsed_lines(&lines);
        report.safety = Safety {
            needles: needles.len(),
            findings: redaction_findings(&lines, &needles).len(),
            max_string_chars: values.iter().map(max_string_chars).max().unwrap_or(0),
        };
        Ok(report)
    }

    pub fn series(&self, spec: &str, mode: Mode) -> Option<&Series> {
        self.series
            .iter()
            .find(|series| series.spec == spec && series.mode == mode)
    }

    pub fn to_json(&self) -> Result<Value> {
        Ok(serde_json::to_value(self)?)
    }

    /// The artifact: JSON Lines, one line per machine/sample/series/replay
    /// summary plus a safety line.
    pub fn log_lines(&self) -> Result<Vec<String>> {
        let mut lines = Vec::with_capacity(self.series.iter().map(|s| s.samples.len()).sum::<usize>() + 8);
        lines.push(serde_json::to_string(&json!({
            "event": EVENTS[0],
            "schema": self.schema,
            "generated_at": self.generated_at,
            "machine": self.machine,
            "fixture": self.fixture,
            "parameters": self.parameters,
        }))?);
        for series in &self.series {
            for sample in &series.samples {
                lines.push(serde_json::to_string(&json!({
                    "event": EVENTS[1],
                    "schema": sample.schema,
                    "spec": sample.spec,
                    "mode": sample.mode,
                    "run": sample.run,
                    "connection_seq": sample.connection_seq,
                    "connection_reused": sample.connection_reused,
                    "stages": sample.stages,
                    "phases": sample.phases,
                    "counts": sample.counts,
                    "scope": sample.scope,
                    "top_chunk_ids": sample.top_chunk_ids,
                }))?);
            }
            lines.push(serde_json::to_string(&json!({
                "event": EVENTS[2],
                "schema": self.schema,
                "spec": series.spec,
                "mode": series.mode,
                "samples": series.samples.len(),
                "warmups": series.warmups,
                "connections_opened": series.connections_opened,
                "reader_read_only": series.reader_read_only,
                "reader_query_only": series.reader_query_only,
                "stages": series.stages,
                "phases": series.phases,
            }))?);
        }
        for counters in &self.sqlite {
            lines.push(serde_json::to_string(&json!({
                "event": EVENTS[3],
                "schema": self.schema,
                "spec": counters.spec,
                "rows_fetched": counters.rows_fetched,
                "vm_steps": counters.vm_steps,
                "fullscan_steps": counters.fullscan_steps,
                "statement_runs": counters.statement_runs,
                "prepared_statements": counters.prepared_statements,
            }))?);
        }
        lines.push(serde_json::to_string(&json!({
            "event": EVENTS[4],
            "schema": self.schema,
            "needles": self.safety.needles,
            "findings": self.safety.findings,
            "max_string_chars": self.safety.max_string_chars,
        }))?);
        Ok(lines)
    }
}

pub fn parsed_lines(lines: &[String]) -> Vec<Value> {
    lines
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect()
}

/// The `retrieval_perf_sample` lines, already parsed.
pub fn sample_lines(lines: &[String]) -> Vec<Value> {
    parsed_lines(lines)
        .into_iter()
        .filter(|value| value["event"] == EVENTS[1])
        .collect()
}

// ---------------------------------------------------------------------------
// Redaction checks
// ---------------------------------------------------------------------------

/// A leaking log line, identified without repeating what leaked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    /// 0-based index into the checked lines.
    pub line: usize,
    /// 0-based index into the needles; needle 0 is the query by construction.
    pub needle: usize,
    pub needle_chars: usize,
}

/// The first needle each line contains, one `Finding` per leaking line, so a
/// line that leaks both the query and a chunk reports the earliest needle
/// instead of a cross product of needles.
pub fn redaction_findings(lines: &[String], needles: &[String]) -> Vec<Finding> {
    let mut findings = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if let Some((needle, text)) = needles
            .iter()
            .enumerate()
            .find(|(_, needle)| !needle.trim().is_empty() && line.contains(needle.as_str()))
        {
            findings.push(Finding {
                line: index,
                needle,
                needle_chars: text.chars().count(),
            });
        }
    }
    findings
}

/// Field paths that hold a string but are not in `allowed`. Array elements are
/// addressed with a trailing `[]`.
pub fn unexpected_string_paths(values: &[Value], allowed: &[&str]) -> Vec<String> {
    let mut found = BTreeSet::new();
    for value in values {
        walk(value, String::new(), allowed, &mut found);
    }
    found.into_iter().collect()
}

fn walk(value: &Value, path: String, allowed: &[&str], found: &mut BTreeSet<String>) {
    match value {
        Value::Object(fields) => {
            for (key, child) in fields {
                let child_path = if path.is_empty() {
                    key.clone()
                } else {
                    format!("{path}.{key}")
                };
                walk(child, child_path, allowed, found);
            }
        }
        Value::Array(items) => {
            let item_path = format!("{path}[]");
            for item in items {
                walk(item, item_path.clone(), allowed, found);
            }
        }
        Value::String(_) => {
            if !allowed.contains(&path.as_str()) {
                found.insert(path);
            }
        }
        _ => {}
    }
}

pub fn max_string_chars(value: &Value) -> usize {
    match value {
        Value::String(text) => text.chars().count(),
        Value::Array(items) => items.iter().map(max_string_chars).max().unwrap_or(0),
        Value::Object(fields) => fields.values().map(max_string_chars).max().unwrap_or(0),
        _ => 0,
    }
}
