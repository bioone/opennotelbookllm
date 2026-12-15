//! Bounded research reports (G36, the T11-E slice): a question is summarized
//! against the library first, every unresolved aspect becomes the next search,
//! and at most two supplementary rounds run inside the search budget. The
//! report that is stored says three things a reader can check: each point's
//! evidence (numbered, with the excerpt the model actually saw), the aspects
//! that are still unresolved, and why the run stopped.
//!
//! Discovery here never publishes anything: the pages a round found are
//! listed in the report but stay outside the library until a person reviews
//! and imports them through the existing research inbox. The evidence quotes
//! are the search results' own text, not a reader's visit.
use crate::{ApiError, AppState, Result, id, providers, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;

mod candidates;
mod comparison;
mod comparison_saved;
mod gaps;
mod measurements;
mod publication;
mod runtime;
mod search;
mod snapshot;
mod steps;
mod synthesis;
mod views;

use candidates::{
    approve_report_candidate, read_report_candidate, reject_report_candidate,
    submit_report_candidates,
};
use comparison::{compare_items, comparison_info};
pub(crate) use runtime::{cancel_for_notebook, cancel_job, reconcile_on_startup};
use search::{Recording, Source, recording_pages};
use views::{list_reports, load_report, read_report};

fn two() -> u32 {
    2
}

fn clip(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// The "两轮补证" the acceptance names: two supplementary rounds, at most.
pub(crate) const MAX_ROUNDS: usize = 2;
const MAX_BUDGET: u32 = 3;
const MAX_HITS: usize = 20;
/// Library evidence is the start of the material: enough chunks to summarize
/// against, and no more of any one chunk than a prompt needs.
const MAX_LIBRARY: usize = 8;
const MAX_LIBRARY_CHARS: usize = 1200;
/// What one round may read: the readable results, capped, so two rounds stay a
/// bounded request even when a search answers with twenty pages.
const MAX_READ_PER_ROUND: usize = 4;
const MAX_WEB_CHARS: usize = 2400;
const MAX_BLOCKS: usize = 12;
const MAX_BLOCK_CHARS: usize = 5000;
const MAX_GAPS: usize = 12;
const MAX_GAP_CHARS: usize = 500;

const SYSTEM: &str = "你是研究报告助手。只用给定的材料写研究要点：每条要点必须引用材料编号（citations），\
不得引用材料以外的内容；材料没有回答的方面写进 gaps。材料为空或无法回答时 blocks 返回空数组。\
只返回 JSON，不要解释：{\"blocks\":[{\"text\":\"要点\",\"citations\":[1]}],\"gaps\":[{\"kind\":\"unsupported\",\"text\":\"未解的方面\"}]}。\
gaps 的 kind 只能是 excluded（证据属于别的条件或口径）或 unsupported（没有证据的问题侧面）。";

/// v45 → v46. A new table only: an old workspace keeps every run and candidate
/// it had, and nothing existing changes meaning.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS research_reports(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            question TEXT NOT NULL,
            budget INTEGER NOT NULL,
            searches_used INTEGER NOT NULL,
            rounds INTEGER NOT NULL,
            stop_reason TEXT NOT NULL,
            report_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_research_reports_notebook
            ON research_reports(notebook_id, created_at);
         UPDATE schema_meta SET version=46;",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/comparisons",
            get(comparison_info).post(compare_items),
        )
        .route(
            "/api/notebooks/{notebook_id}/research-reports",
            get(list_reports).post(start_report),
        )
        .route("/api/research-reports/{id}", get(read_report))
        .route(
            "/api/research-reports/{id}/candidates",
            post(submit_report_candidates),
        )
        .route(
            "/api/research-reports/{id}/candidates/{candidate_id}/read",
            post(read_report_candidate),
        )
        .route(
            "/api/research-reports/{id}/candidates/{candidate_id}/approve",
            post(approve_report_candidate),
        )
        .route(
            "/api/research-reports/{id}/candidates/{candidate_id}/reject",
            post(reject_report_candidate),
        )
}

/// v48 → v49. A report exists while it runs, so a run that dies with the app
/// stays findable (and is never silently replayed).
pub(crate) fn migrate_recovery(db: &Connection) -> Result<()> {
    // A rewound workspace may already hold the columns; the migration stays
    // re-runnable like the rest of the upgrade path.
    let present: i64 = db.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('research_reports') WHERE name='status'",
        [],
        |row| row.get(0),
    )?;
    if present == 0 {
        db.execute_batch(
            "ALTER TABLE research_reports ADD COLUMN status TEXT NOT NULL DEFAULT 'completed';
             ALTER TABLE research_reports ADD COLUMN error TEXT;",
        )?;
    }
    db.execute("UPDATE schema_meta SET version=49", [])?;
    Ok(())
}

#[derive(Deserialize)]
struct StartBody {
    question: String,
    /// Older callers wait for the same durable job and receive its report.
    #[serde(default)]
    background: bool,
    client_request_id: Option<String>,
    #[serde(default = "two")]
    budget: u32,
    #[serde(default)]
    provider_id: Option<String>,
    /// A recorded search to play back instead of searching. Absent is how the
    /// application asks, and means the rounds really go to the network.
    #[serde(default)]
    recording: Option<Recording>,
    /// Search here instead of the remembered endpoint; a successful run
    /// remembers the address like the research inbox does.
    #[serde(default)]
    search_base_url: Option<String>,
}

async fn start_report(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<StartBody>,
) -> Result<(StatusCode, Json<Value>)> {
    let key = match body.client_request_id {
        Some(key) if body.background => Some(
            uuid::Uuid::parse_str(&key)
                .map_err(|_| ApiError::validation("client_request_id 必须是 UUID"))?
                .to_string(),
        ),
        Some(_) => return Err(ApiError::validation("仅后台研究支持 client_request_id")),
        None => None,
    };
    let question = body.question.trim().to_owned();
    if question.is_empty() || question.chars().count() > 500 {
        return Err(ApiError::validation("研究问题须为 1 至 500 个字符"));
    }
    if !(1..=MAX_BUDGET).contains(&body.budget) {
        return Err(ApiError::validation("检索预算必须是 1 到 3"));
    }
    let provider_id = body
        .provider_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if provider_id
        .as_deref()
        .is_some_and(|value| value.chars().count() > 100)
    {
        return Err(ApiError::validation("连接编号无效"));
    }
    let source = match &body.recording {
        Some(recording) => Source::Replay {
            queries: recording_pages(recording)?,
        },
        None => Source::Live {
            endpoint: body.search_base_url.clone(),
        },
    };

    // The library's own material and the identity of every record it came from
    // are read in one short snapshot (R3-T03). A record that is unlinked,
    // edited or reparsed after this point is caught by the publish-time
    // recheck; it can no longer be recorded as the expected state before the
    // run starts. No model or network work runs inside this transaction.
    let acquired = state
        .db({
            let notebook_id = notebook_id.clone();
            let question = question.clone();
            move |db| {
                store::notebook(db, &notebook_id)?;
                let tx = db.transaction()?;
                let acquired = snapshot::acquire(&tx, &notebook_id, &question)?;
                tx.commit()?;
                Ok(acquired)
            }
        })
        .await?;
    let evidence = acquired.evidence;
    let expected_stamp = acquired.stamp;
    // The stamp of everything this run read from the library, checked again
    // before the report is stored.
    let library_evidence = evidence.clone();
    let provider = providers::snapshot(&state, provider_id).await?;
    let input = RunInput {
        report_id: id(),
        notebook_id,
        question,
        budget: body.budget,
        provider,
        source,
        evidence,
        library_evidence,
        expected_stamp,
    };
    runtime::submit(state, input, body.background, key).await
}

struct RunInput {
    report_id: String,
    notebook_id: String,
    question: String,
    budget: u32,
    provider: providers::ProviderSnapshot,
    source: Source,
    evidence: Vec<Value>,
    library_evidence: Vec<Value>,
    expected_stamp: Vec<Value>,
}

#[cfg(test)]
mod tests;
