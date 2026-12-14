//! Durable per-dispatch reservations shared by research and managed Studio jobs.
//! A stopped future leaves an unknown row rather than refunding a possibly
//! delivered request. No prompts, keys, URLs or raw provider responses persist.
use crate::{AppState, Result, now, research_reports};
use axum::{Router, routing::get};
use rusqlite::{Connection, TransactionBehavior, params};
use std::future::Future;

mod meter;
mod speech;
mod studio;
mod views;
pub(crate) use meter::{Meter, reserve_chat, reserve_media, reserve_search};
pub(crate) use speech::preflight_speech;
pub(crate) use studio::migrate_studio;

tokio::task_local! { static ACTIVE_JOB: String; }

pub(crate) async fn track<F: Future>(job: &str, operation: F) -> F::Output {
    ACTIVE_JOB.scope(job.to_owned(), operation).await
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs/{id}/usage", get(views::job))
        .route(
            "/api/notebooks/{id}/usage",
            get(views::notebook).patch(views::set_limit),
        )
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS research_usage_limits(
            notebook_id TEXT PRIMARY KEY REFERENCES notebooks(id) ON DELETE CASCADE,
            request_limit INTEGER NOT NULL CHECK(request_limit >= 0)
         );
         CREATE TABLE IF NOT EXISTS research_usage(
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            step_key TEXT NOT NULL,
            capability TEXT NOT NULL CHECK(capability IN ('chat','search')),
            provider_kind TEXT NOT NULL,
            model TEXT, window_tokens INTEGER, window_source TEXT, output_limit INTEGER,
            status TEXT NOT NULL DEFAULT 'unknown_remote',
            input_tokens INTEGER, output_tokens INTEGER,
            input_estimated INTEGER NOT NULL DEFAULT 0, output_estimated INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL, finished_at TEXT,
            UNIQUE(job_id, step_key)
         );
         CREATE INDEX IF NOT EXISTS idx_research_usage_book ON research_usage(notebook_id);",
    )?;
    Ok(())
}

fn job_limit(budget: u32) -> u32 {
    // First synthesis, then at most one real search + synthesis in each round.
    1 + 2 * budget.min(research_reports::MAX_ROUNDS as u32)
}

struct Dispatch {
    capability: &'static str,
    kind: String,
    model: Option<String>,
    window: Option<usize>,
    window_source: Option<&'static str>,
    output_limit: Option<usize>,
    input_characters: Option<usize>,
}

async fn reserve(state: &AppState, job: String, call: Dispatch) -> Result<i64> {
    state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owner = studio::Owner::load(&tx, &job)?;
        let step = owner.request_key(&tx, &job, call.capability)?;
        if call.capability == "speech" {
            speech::consume(&tx, &job)?;
        }
        let exhausted = tx.query_row(
            "SELECT ?2 IS NOT NULL AND (SELECT COUNT(*) FROM research_usage WHERE job_id=?1) >= ?2",
            params![job, owner.limit],
            |r| r.get::<_, bool>(0),
        )?;
        if exhausted || !speech::fits(&tx, &owner.book, 1)? {
            return Err(speech::exhausted("本笔记本的请求额度已用尽，未发送新请求"));
        }
        tx.execute(
            "INSERT INTO research_usage(notebook_id,job_id,step_key,capability,provider_kind,model,
                window_tokens,window_source,output_limit,started_at,input_characters)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![owner.book,job,step,call.capability,call.kind,call.model,
                call.window.map(|n| n as i64),call.window_source,call.output_limit.map(|n| n as i64),
                now(),call.input_characters.map(|n| n as i64)],
        )?;
        let seq = tx.last_insert_rowid();
        tx.commit()?;
        Ok(seq)
    }).await
}
