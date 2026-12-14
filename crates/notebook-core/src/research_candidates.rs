//! Web discovery.
//!
//! A run's candidates come from a real search over the network: the configured
//! search endpoint is queried over HTTP, and what it answers becomes the list a
//! user reviews. That request carries the research question off this machine, so
//! it passes the egress policy first, and under the shipped local-only policy it
//! is refused with the same typed `egress_blocked` error every other channel
//! produces — before any request is built.
//!
//! The same entry point can also play back a recorded search, which is how the
//! automated tests stay deterministic and offline. A run stores which of the two
//! it was, so a searched run can never be reported as a replayed one.
//!
//! Only a candidate the user has read and approved is published through the
//! existing web-source identity. Rejected and unread addresses never become
//! sources.
use crate::{ApiError, AppState, Result, egress, id, jobs, now, providers, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

mod publish;
pub(crate) use publish::{approve_read_candidate, check_read_hash, show_snapshot};

const MAX_QUERIES: usize = 3;
const MAX_HITS: usize = 20;
/// Where a live run's endpoint is remembered between runs.
const SEARCH_ENDPOINT_SETTING: &str = "research_search_endpoint";
/// A run's stored digest begins with how its candidates were obtained, so which
/// of the two it was survives a restart. Rows written before this existed carry
/// the recording hash alone, and those runs really were replays, so a digest
/// without the live prefix is read as `replay`.
const LIVE_ORIGIN: &str = "live";
const REPLAY_ORIGIN: &str = "replay";
/// How a recorded run names the thing its candidates came from.
const REPLAY_PROVIDER: &str = "recording";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/research-runs", post(start_run))
        .route("/api/research-runs/{id}", get(run_detail))
        .route("/api/research-runs/{id}/candidates/{candidate_id}/read", post(read_candidate))
        .route("/api/research-runs/{id}/decide", post(decide_run))
}

/// v49 → v50. A candidate may belong to a report instead of a run, and a
/// report candidate remembers the round it was read in. The table is rebuilt
/// because `run_id` must become optional; existing rows keep everything.
pub(crate) fn migrate_report_candidates(tx: &Connection) -> Result<()> {
    let present: i64 = tx.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('research_candidates') WHERE name='report_id'",
        [],
        |row| row.get(0),
    )?;
    if present == 0 {
        tx.execute_batch(
            "DROP TABLE IF EXISTS research_candidates_v19;
             ALTER TABLE research_candidates RENAME TO research_candidates_v19;
             CREATE TABLE research_candidates(
                id TEXT PRIMARY KEY,
                run_id TEXT REFERENCES research_runs(id) ON DELETE CASCADE,
                report_id TEXT REFERENCES research_reports(id) ON DELETE CASCADE,
                round INTEGER,
                position INTEGER NOT NULL,
                canonical_url TEXT NOT NULL,
                title TEXT NOT NULL,
                excerpt TEXT NOT NULL,
                page_text TEXT,
                state TEXT NOT NULL CHECK(state IN ('discovered','read','rejected','imported','unreadable')),
                source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                UNIQUE(run_id, canonical_url),
                UNIQUE(report_id, canonical_url)
             );
             INSERT INTO research_candidates(id, run_id, report_id, round, position, canonical_url, title, excerpt, page_text, state, source_id)
                SELECT id, run_id, NULL, NULL, position, canonical_url, title, excerpt, page_text, state, source_id
                FROM research_candidates_v19;
             DROP TABLE research_candidates_v19;
             CREATE INDEX IF NOT EXISTS idx_research_candidates_run ON research_candidates(run_id, position);
             CREATE INDEX IF NOT EXISTS idx_research_candidates_report ON research_candidates(report_id, position);",
        )?;
    }
    tx.execute("UPDATE schema_meta SET version=50", [])?;
    Ok(())
}

/// Registers every stored web evidence item of a report as an inbox candidate
/// of that report. Idempotent by report and address; a candidate starts
/// unread, with the report's excerpt only — never as its full text.
pub(crate) fn store_report_candidates(
    tx: &Connection,
    report_id: &str,
    evidence: &[Value],
) -> Result<usize> {
    let mut stored = 0;
    for (position, item) in evidence.iter().enumerate() {
        if item["kind"] != "web" {
            continue;
        }
        let Some(url) = item["url"].as_str().filter(|url| !url.trim().is_empty()) else { continue };
        let title = item["title"].as_str().unwrap_or_default();
        if title.trim().is_empty() {
            continue;
        }
        let excerpt = item["excerpt"].as_str().unwrap_or_default();
        let round = item.get("round").and_then(Value::as_i64);
        stored += tx.execute(
            "INSERT OR IGNORE INTO research_candidates(id, run_id, report_id, round, position, canonical_url, title, excerpt, page_text, state)
             VALUES(?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, NULL, 'discovered')",
            params![id(), report_id, round, position as i64, url, title, excerpt],
        )?;
    }
    Ok(stored)
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    // The digest column holds `<origin>:<provider>:<hash>`, or the bare hash for
    // rows written before a run could search. It is the run's provenance as much
    // as its de-duplication key.
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS research_runs(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            query TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('fast','deep')),
            budget INTEGER NOT NULL,
            queries_used INTEGER NOT NULL,
            queries_available INTEGER NOT NULL,
            status TEXT NOT NULL,
            recording_digest TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_research_runs_replay
            ON research_runs(notebook_id, query, recording_digest, created_at);
         CREATE TABLE IF NOT EXISTS research_candidates(
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            canonical_url TEXT NOT NULL,
            title TEXT NOT NULL,
            excerpt TEXT NOT NULL,
            page_text TEXT,
            state TEXT NOT NULL CHECK(state IN ('discovered','read','rejected','imported','unreadable')),
            source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
            UNIQUE(run_id, canonical_url)
         );
         CREATE INDEX IF NOT EXISTS idx_research_candidates_run
            ON research_candidates(run_id, position);
         UPDATE schema_meta SET version=19;",
    )?;
    Ok(())
}

#[derive(Deserialize)]
struct RecordingHit {
    url: String,
    title: String,
    excerpt: String,
    #[serde(default = "yes")]
    readable: bool,
    #[serde(default)]
    text: String,
}

#[derive(Deserialize)]
struct RecordingQuery {
    q: String,
    hits: Vec<RecordingHit>,
}

#[derive(Deserialize)]
struct Recording {
    id: String,
    queries: Vec<RecordingQuery>,
}

#[derive(Deserialize)]
struct StartBody {
    query: String,
    #[serde(default = "fast")]
    mode: String,
    #[serde(default = "one")]
    budget: u32,
    /// A recorded search to play back instead of searching. Absent, which is how
    /// the application asks, means this run really goes to the network.
    #[serde(default)]
    recording: Option<Recording>,
    /// Search here instead of the remembered endpoint. A caller that supplies it
    /// is choosing the endpoint deliberately, so a successful run remembers it.
    #[serde(default)]
    search_base_url: Option<String>,
}

#[derive(Deserialize)]
struct DecisionBody {
    approved: Vec<String>,
    rejected: Vec<String>,
    expected_body_hashes: Option<HashMap<String, String>>,
}

fn yes() -> bool { true }
fn fast() -> String { "fast".into() }
fn one() -> u32 { 1 }

struct SelectedHit {
    url: String,
    title: String,
    excerpt: String,
    readable: bool,
    text: String,
}

/// Everything a run needs before it is written, whichever way its candidates
/// were obtained.
struct PreparedRun {
    digest: String,
    hits: Vec<SelectedHit>,
    queries_used: i64,
    queries_available: i64,
    status: &'static str,
}

fn recording_digest(recording: &Value) -> String {
    crate::retrieval::hash(&recording.to_string())
}

/// Which of the two sources a stored run used, read back from its digest.
fn provenance(digest: &str) -> (&'static str, &'static str) {
    if digest.starts_with(LIVE_ORIGIN) {
        (LIVE_ORIGIN, providers::SEARCH_PROVIDER_KIND)
    } else {
        (REPLAY_ORIGIN, REPLAY_PROVIDER)
    }
}

fn take_queries<'a>(recording: &'a Recording, mode: &str, budget: usize) -> Result<(Vec<&'a RecordingQuery>, bool)> {
    if recording.queries.is_empty() || recording.queries.len() > MAX_QUERIES {
        return Err(ApiError::validation("录制检索必须包含 1 到 3 次查询"));
    }
    let wanted = if mode == "fast" { 1 } else { budget };
    let used = wanted.min(recording.queries.len());
    let stopped = used < recording.queries.len();
    Ok((recording.queries.iter().take(used).collect(), stopped))
}

fn normalize_hit(hit: &RecordingHit) -> Result<SelectedHit> {
    let url = store::normalize_web_url(&hit.url)?;
    providers::validate_web_url(&url::Url::parse(&url).map_err(|_| ApiError::validation("网页地址无效"))?)?;
    if egress::is_local_destination(&url) {
        return Err(ApiError::validation("录制检索不能指向本机地址"));
    }
    if hit.title.trim().is_empty() || hit.title.chars().count() > 500 || hit.excerpt.chars().count() > 2_000 || hit.text.chars().count() > 100_000 {
        return Err(ApiError::validation("候选标题、摘要或正文超出限制"));
    }
    if hit.readable && hit.text.trim().is_empty() {
        return Err(ApiError::validation("可阅读的候选必须带有录制到的正文"));
    }
    Ok(SelectedHit {
        url,
        title: hit.title.trim().to_owned(),
        excerpt: hit.excerpt.trim().to_owned(),
        readable: hit.readable,
        text: hit.text.clone(),
    })
}

/// A hit that came back from a real search. Whether it can be read is decided by
/// what the endpoint actually returned, never assumed: a page without text is a
/// candidate that cannot be imported.
fn normalize_search_hit(hit: &providers::SearchHit) -> Result<SelectedHit> {
    let url = store::normalize_web_url(&hit.url)?;
    providers::validate_web_url(&url::Url::parse(&url).map_err(|_| ApiError::validation("网页地址无效"))?)?;
    if hit.title.trim().is_empty() || hit.title.chars().count() > 500 || hit.excerpt.chars().count() > 2_000 || hit.text.chars().count() > 100_000 {
        return Err(ApiError::validation("检索源返回的候选标题、摘要或正文超出限制"));
    }
    Ok(SelectedHit {
        url,
        title: hit.title.trim().to_owned(),
        excerpt: hit.excerpt.trim().to_owned(),
        readable: !hit.text.trim().is_empty(),
        text: hit.text.clone(),
    })
}

/// The endpoint this run will search, in the order a user expects: what the
/// request asked for, else what a previous run remembered, else the built-in
/// public endpoint. A stored value that is not a usable address is an error
/// rather than a silent fallback: quietly searching somewhere else would be a
/// different destination than the one that was saved.
pub(crate) async fn search_endpoint(state: &AppState, requested: Option<String>) -> Result<String> {
    let configured = match requested {
        Some(value) => Some(value),
        None => state.db_read(|db| store::get_setting(db, SEARCH_ENDPOINT_SETTING)).await?,
    };
    match configured.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty()) {
        Some(value) => providers::validate_base_url(&value).map_err(|_| {
            ApiError::validation("检索源地址必须是不含账户、密码、查询参数或片段的 http(s) 地址")
        }),
        None => Ok(providers::DEFAULT_SEARCH_ENDPOINT.to_owned()),
    }
}

pub(crate) async fn remember_search_endpoint(state: &AppState, endpoint: &str) -> Result<()> {
    let value = endpoint.to_owned();
    state
        .db(move |db| store::set_setting(db, SEARCH_ENDPOINT_SETTING, &value))
        .await
}

/// A played-back recording. Unchanged from the deterministic path this module
/// started with, so every existing fixture keeps its meaning.
fn prepare_replay(recording: &Recording, mode: &str, budget: u32) -> Result<PreparedRun> {
    if recording.id.trim().is_empty() || recording.id.len() > 120 {
        return Err(ApiError::validation("录制编号无效"));
    }
    for item in &recording.queries {
        if item.q.trim().is_empty() || item.hits.len() > MAX_HITS {
            return Err(ApiError::validation("每次录制查询需要问题，且不超过 20 条结果"));
        }
    }
    let (selected, stopped) = take_queries(recording, mode, budget as usize)?;
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    for query_item in selected {
        for hit in &query_item.hits {
            let normalized = normalize_hit(hit)?;
            if seen.insert(normalized.url.clone()) {
                hits.push(normalized);
            }
        }
    }
    let digest = format!("{REPLAY_ORIGIN}:{}", recording_digest(&json!({ "id": recording.id, "queries": recording.queries.iter().map(|item| json!({ "q": item.q, "hits": item.hits.iter().map(|hit| json!({ "url": hit.url, "title": hit.title, "excerpt": hit.excerpt, "readable": hit.readable, "text": hit.text })).collect::<Vec<_>>() })).collect::<Vec<_>>() })));
    let available = recording.queries.len() as i64;
    let used = if mode == "fast" { 1 } else { (budget as usize).min(recording.queries.len()) as i64 };
    let status = if hits.is_empty() { "partial" } else if stopped { "stopped_budget" } else { "review" };
    Ok(PreparedRun {
        digest,
        hits,
        queries_used: used,
        queries_available: available,
        status,
    })
}

/// A real search. One query is issued — the research question itself. Planning
/// several queries for a `deep` run needs a planner this build does not have, so
/// the budget is reported as the allowance it was, not as work that happened.
async fn prepare_live(
    state: &AppState,
    query: &str,
    budget: u32,
    requested: Option<String>,
) -> Result<PreparedRun> {
    let remember = requested
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty());
    let endpoint = search_endpoint(state, requested).await?;
    // The policy is asked inside `search_web`, before a request is built: under a
    // local-only policy a remote endpoint yields a typed refusal and no request.
    let found = providers::search_web(state, &endpoint, query, MAX_HITS).await?;
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    for hit in &found {
        let normalized = normalize_search_hit(hit)?;
        if seen.insert(normalized.url.clone()) {
            hits.push(normalized);
        }
    }
    if remember {
        // Only a search that actually ran may change where the next one goes.
        remember_search_endpoint(state, &endpoint).await?;
    }
    // A repeated search may return different text at the same addresses.
    // Reusing the earlier run in that case would hide the new review entirely.
    let snapshots = hits
        .iter()
        .map(|hit| (&hit.url, &hit.title, &hit.excerpt, crate::retrieval::hash(&hit.text)))
        .collect::<Vec<_>>();
    let digest = format!(
        "{LIVE_ORIGIN}:{}:{}",
        providers::SEARCH_PROVIDER_KIND,
        crate::retrieval::hash(
            &json!({ "provider": endpoint, "query": query, "snapshots": snapshots }).to_string()
        )
    );
    Ok(PreparedRun {
        digest,
        status: if hits.is_empty() { "partial" } else { "review" },
        hits,
        queries_used: 1,
        queries_available: budget as i64,
    })
}

fn load_run(db: &Connection, run_id: &str) -> Result<Value> {
    let (notebook_id, query, mode, budget, queries_used, queries_available, status, digest): (
        String, String, String, i64, i64, i64, String, String,
    ) = db.query_row(
        "SELECT notebook_id, query, mode, budget, queries_used, queries_available, status, recording_digest FROM research_runs WHERE id=?1",
        [run_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("研究"))?;
    let (origin, provider) = provenance(&digest);
    let mut stmt = db.prepare(
        "SELECT id, canonical_url, title, excerpt, state, source_id, page_text FROM research_candidates WHERE run_id=?1 ORDER BY position",
    )?;
    let candidates = stmt.query_map([run_id], |row| {
        let mut item = json!({
            "id": row.get::<_, String>(0)?,
            "url": row.get::<_, String>(1)?,
            "title": row.get::<_, String>(2)?,
            "excerpt": row.get::<_, String>(3)?,
            "state": row.get::<_, String>(4)?,
            "source_id": row.get::<_, Option<String>>(5)?,
        });
        show_snapshot(&mut item, row.get(6)?);
        Ok(item)
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    let imported = candidates.iter().filter(|item| item["state"] == "imported").count();
    Ok(json!({
        "id": run_id,
        "notebook_id": notebook_id,
        "query": query,
        "mode": mode,
        "budget": budget,
        "queries_used": queries_used,
        "queries_available": queries_available,
        "status": status,
        "origin": origin,
        "provider": provider,
        "counts": { "candidates": candidates.len(), "approved": imported, "imported": imported },
        "candidates": candidates,
    }))
}

async fn start_run(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<StartBody>,
) -> Result<Json<Value>> {
    let query = body.query.trim().to_owned();
    if query.is_empty() || query.chars().count() > 500 {
        return Err(ApiError::validation("研究问题须为 1 至 500 个字符"));
    }
    if !matches!(body.mode.as_str(), "fast" | "deep") {
        return Err(ApiError::validation("研究模式必须是 fast 或 deep"));
    }
    if !(1..=MAX_QUERIES as u32).contains(&body.budget) {
        return Err(ApiError::validation("查询预算必须是 1 到 3"));
    }
    let PreparedRun { digest, hits, queries_used, queries_available, status } = match &body.recording {
        Some(recording) => prepare_replay(recording, &body.mode, body.budget)?,
        None => prepare_live(&state, &query, body.budget, body.search_base_url.clone()).await?,
    };
    let mode = body.mode.clone();
    let budget = body.budget;
    let detail = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        store::notebook(&tx, &notebook_id)?;
        let existing: Option<String> = tx.query_row(
            "SELECT id FROM research_runs WHERE notebook_id=?1 AND query=?2 AND mode=?3 AND budget=?4 AND recording_digest=?5 ORDER BY created_at LIMIT 1",
            params![notebook_id, query, mode, budget, digest],
            |row| row.get(0),
        ).optional()?;
        if let Some(existing) = existing {
            let detail = load_run(&tx, &existing)?;
            tx.commit()?;
            return Ok(detail);
        }
        let run_id = id();
        let ts = now();
        tx.execute(
            "INSERT INTO research_runs(id, notebook_id, query, mode, budget, queries_used, queries_available, status, recording_digest, created_at, updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10)",
            params![run_id, notebook_id, query, mode, budget, queries_used, queries_available, status, digest, ts],
        )?;
        for (position, hit) in hits.iter().enumerate() {
            let state_name = if hit.readable { "discovered" } else { "unreadable" };
            tx.execute(
                "INSERT INTO research_candidates(id, run_id, position, canonical_url, title, excerpt, page_text, state)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                params![id(), run_id, position as i64, hit.url, hit.title, hit.excerpt, if hit.readable { Some(hit.text.as_str()) } else { None }, state_name],
            )?;
        }
        let detail = load_run(&tx, &run_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn run_detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| load_run(db, &id)).await?))
}

async fn read_candidate(
    State(state): State<AppState>,
    Path((run_id, candidate_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let detail = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let state_name: Option<String> = tx.query_row(
            "SELECT state FROM research_candidates WHERE id=?1 AND run_id=?2",
            params![candidate_id, run_id],
            |row| row.get(0),
        ).optional()?;
        match state_name.as_deref() {
            Some("discovered") => {
                tx.execute("UPDATE research_candidates SET state='read' WHERE id=?1", [&candidate_id])?;
            }
            Some("read" | "imported" | "rejected") => {}
            Some("unreadable") => return Err(ApiError::validation("这条候选无法阅读，不能当作已读")),
            _ => return Err(ApiError::missing("候选")),
        }
        let detail = load_run(&tx, &run_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn decide_run(
    State(state): State<AppState>,
    Path(run_id): Path<String>,
    Json(body): Json<DecisionBody>,
) -> Result<Json<Value>> {
    let approved: HashSet<String> = body.approved.into_iter().collect();
    let rejected: HashSet<String> = body.rejected.into_iter().collect();
    let hashes = body.expected_body_hashes;
    if approved.intersection(&rejected).next().is_some() {
        return Err(ApiError::validation("同一条候选不能既批准又拒绝"));
    }
    if hashes.as_ref().is_some_and(|map| {
        map.len() != approved.len() || approved.iter().any(|id| !map.contains_key(id))
    }) {
        return Err(ApiError::validation("正文摘要必须与批准的候选一一对应"));
    }
    let detail = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (notebook_id, status): (String, String) = tx.query_row(
            "SELECT notebook_id, status FROM research_runs WHERE id=?1",
            [&run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?.ok_or_else(|| ApiError::missing("研究"))?;
        if status == "decided" {
            let detail = load_run(&tx, &run_id)?;
            let current_imported: HashSet<String> = detail["candidates"].as_array().unwrap_or(&Vec::new()).iter().filter(|item| item["state"] == "imported").filter_map(|item| item["id"].as_str().map(str::to_owned)).collect();
            let current_rejected: HashSet<String> = detail["candidates"].as_array().unwrap_or(&Vec::new()).iter().filter(|item| item["state"] == "rejected").filter_map(|item| item["id"].as_str().map(str::to_owned)).collect();
            if current_imported != approved || current_rejected != rejected {
                return Err(jobs::conflict("这次研究已经做出不同的审阅决定"));
            }
            if let Some(hashes) = &hashes {
                for item in detail["candidates"].as_array().into_iter().flatten() {
                    if let Some(expected) = item["id"].as_str().and_then(|id| hashes.get(id))
                        && item["body_hash"].as_str() != Some(expected.as_str())
                    {
                        return Err(jobs::conflict("这次研究已批准的正文与请求不一致"));
                    }
                }
            }
            tx.commit()?;
            return Ok(detail);
        }
        let mut stmt = tx.prepare("SELECT id, state, title, canonical_url, page_text FROM research_candidates WHERE run_id=?1 ORDER BY position")?;
        let rows = stmt.query_map([&run_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, Option<String>>(4)?)))?.collect::<std::result::Result<Vec<_>, _>>()?;
        drop(stmt);
        let ids: HashSet<String> = rows.iter().map(|row| row.0.clone()).collect();
        if approved.union(&rejected).any(|id| !ids.contains(id)) || approved.len() + rejected.len() != ids.len() {
            return Err(ApiError::validation("批准和拒绝必须恰好覆盖每一条候选"));
        }
        for (candidate_id, state_name, title, url, page_text) in &rows {
            if rejected.contains(candidate_id) {
                if state_name == "unreadable" || state_name == "discovered" || state_name == "read" {
                    tx.execute("UPDATE research_candidates SET state='rejected' WHERE id=?1", [candidate_id])?;
                }
                continue;
            }
            if state_name != "read" {
                return Err(ApiError::validation("只能导入已经读过的候选；无法阅读或尚未打开的地址不会入库"));
            }
            let expected = hashes.as_ref().and_then(|map| map.get(candidate_id)).map(String::as_str);
            approve_read_candidate(
                &tx, &notebook_id, candidate_id, title, url, page_text.as_deref().unwrap_or_default(), expected,
            )?;
        }
        tx.execute("UPDATE research_runs SET status='decided', updated_at=?1 WHERE id=?2", params![now(), run_id])?;
        let detail = load_run(&tx, &run_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}
