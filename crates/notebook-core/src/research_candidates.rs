//! Recorded web discovery. Search results come from a saved recording, and only a
//! candidate the user has read and approved is published through the existing
//! web-source identity. Rejected and unread addresses never become sources.
use crate::{ApiError, AppState, Result, egress, id, jobs, now, providers, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_QUERIES: usize = 3;
const MAX_HITS: usize = 20;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/research-runs", post(start_run))
        .route("/api/research-runs/{id}", get(run_detail))
        .route("/api/research-runs/{id}/candidates/{candidate_id}/read", post(read_candidate))
        .route("/api/research-runs/{id}/decide", post(decide_run))
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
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
    recording: Recording,
}

#[derive(Deserialize)]
struct DecisionBody {
    approved: Vec<String>,
    rejected: Vec<String>,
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

fn recording_digest(recording: &Value) -> String {
    crate::retrieval::hash(&recording.to_string())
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

fn load_run(db: &Connection, run_id: &str) -> Result<Value> {
    let (notebook_id, query, mode, budget, queries_used, queries_available, status): (
        String, String, String, i64, i64, i64, String,
    ) = db.query_row(
        "SELECT notebook_id, query, mode, budget, queries_used, queries_available, status FROM research_runs WHERE id=?1",
        [run_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("研究"))?;
    let mut stmt = db.prepare(
        "SELECT id, canonical_url, title, excerpt, state, source_id FROM research_candidates WHERE run_id=?1 ORDER BY position",
    )?;
    let candidates = stmt.query_map([run_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "url": row.get::<_, String>(1)?,
            "title": row.get::<_, String>(2)?,
            "excerpt": row.get::<_, String>(3)?,
            "state": row.get::<_, String>(4)?,
            "source_id": row.get::<_, Option<String>>(5)?,
        }))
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
    if body.recording.id.trim().is_empty() || body.recording.id.len() > 120 {
        return Err(ApiError::validation("录制编号无效"));
    }
    for item in &body.recording.queries {
        if item.q.trim().is_empty() || item.hits.len() > MAX_HITS {
            return Err(ApiError::validation("每次录制查询需要问题，且不超过 20 条结果"));
        }
    }
    let (selected, stopped) = take_queries(&body.recording, &body.mode, body.budget as usize)?;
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
    let digest = recording_digest(&json!({ "id": body.recording.id, "queries": body.recording.queries.iter().map(|item| json!({ "q": item.q, "hits": item.hits.iter().map(|hit| json!({ "url": hit.url, "title": hit.title, "excerpt": hit.excerpt, "readable": hit.readable, "text": hit.text })).collect::<Vec<_>>() })).collect::<Vec<_>>() }));
    let available = body.recording.queries.len() as i64;
    let used = if body.mode == "fast" { 1 } else { (body.budget as usize).min(body.recording.queries.len()) as i64 };
    let status = if hits.is_empty() { "partial" } else if stopped { "stopped_budget" } else { "review" };
    let detail = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        store::notebook(&tx, &notebook_id)?;
        let existing: Option<String> = tx.query_row(
            "SELECT id FROM research_runs WHERE notebook_id=?1 AND query=?2 AND mode=?3 AND budget=?4 AND recording_digest=?5 ORDER BY created_at LIMIT 1",
            params![notebook_id, query, body.mode, body.budget, digest],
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
            params![run_id, notebook_id, query, body.mode, body.budget, used, available, status, digest, ts],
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
    if approved.intersection(&rejected).next().is_some() {
        return Err(ApiError::validation("同一条候选不能既批准又拒绝"));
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
            let text = page_text.clone().unwrap_or_default();
            let identity = store::SourceIdentity::web_url(url)?;
            let (source, _created) = store::insert_library_source_with_identity(
                &tx, Some(&notebook_id), title, "web", vec![store::Page { page: None, text }], Some(url.clone()), identity,
            )?;
            let source_id = source["id"].as_str().ok_or_else(|| ApiError::internal("已保存的资料缺少 ID"))?.to_owned();
            tx.execute("UPDATE research_candidates SET state='imported', source_id=?1 WHERE id=?2", params![source_id, candidate_id])?;
        }
        tx.execute("UPDATE research_runs SET status='decided', updated_at=?1 WHERE id=?2", params![now(), run_id])?;
        let detail = load_run(&tx, &run_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}
