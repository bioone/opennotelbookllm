//! Read-only projections for the report list and a single saved report.
use crate::{ApiError, AppState, Result, store};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

pub(super) fn load_report(db: &Connection, report_id: &str) -> Result<Value> {
    let (notebook_id, question, budget, searches_used, _rounds, stop_reason, report_json, created_at, updated_at, status, error): (String, String, i64, i64, i64, String, String, String, String, String, Option<String>) = db
        .query_row(
            "SELECT notebook_id, question, budget, searches_used, rounds, stop_reason, report_json, created_at, updated_at, status, error FROM research_reports WHERE id=?1",
            [report_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?, row.get(9)?, row.get(10)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("研究报告"))?;
    let mut view: Value = serde_json::from_str(&report_json)?;
    if !view.is_object() {
        return Err(ApiError::validation("报告正文受损，无法打开"));
    }
    view["id"] = json!(report_id);
    // Imported snapshots have no local job, even if their payload had a
    // job_id field. Never use that foreign value to cancel a local task.
    let local: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND notebook_id=?2 AND kind=?3)",
        rusqlite::params![report_id, notebook_id, super::runtime::KIND],
        |row| row.get(0),
    )?;
    view["job_id"] = json!(local.then_some(report_id));
    view["notebook_id"] = json!(notebook_id);
    view["question"] = json!(question);
    view["budget"] = json!(budget);
    view["searches_used"] = json!(searches_used);
    view["stop_reason"] = json!(stop_reason);
    view["created_at"] = json!(created_at);
    view["updated_at"] = json!(updated_at);
    view["status"] = json!(status);
    view["error"] = json!(error);
    let mut statement = db.prepare(
        "SELECT id, round, canonical_url, title, excerpt, state, source_id, page_text IS NOT NULL, page_text
         FROM research_candidates WHERE report_id=?1 ORDER BY position",
    )?;
    let candidates = statement
        .query_map([report_id], |row| {
            let mut item = json!({
                "id": row.get::<_, String>(0)?,
                "round": row.get::<_, Option<i64>>(1)?,
                "url": row.get::<_, String>(2)?,
                "title": row.get::<_, String>(3)?,
                "excerpt": row.get::<_, String>(4)?,
                "state": row.get::<_, String>(5)?,
                "source_id": row.get::<_, Option<String>>(6)?,
                // The report stored an excerpt; only a read page has full text.
                "full_text": row.get::<_, bool>(7)?,
            });
            crate::research_candidates::show_snapshot(&mut item, row.get(8)?);
            Ok(item)
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    view["candidates"] = json!(candidates);
    Ok(view)
}

/// What one notebook's reports are, newest first; another notebook's reports
/// never appear here.
pub(super) async fn list_reports(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let reports = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            let mut statement = db.prepare(
                "SELECT id, question, status, budget, searches_used, rounds, stop_reason, error, created_at, updated_at,
                    (SELECT j.id FROM jobs j WHERE j.id=r.id AND j.notebook_id=r.notebook_id AND j.kind=?2)
                 FROM research_reports r WHERE notebook_id=?1 ORDER BY created_at DESC, id DESC",
            )?;
            let rows = statement.query_map(rusqlite::params![notebook_id, super::runtime::KIND], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "question": row.get::<_, String>(1)?,
                    "status": row.get::<_, String>(2)?,
                    "budget": row.get::<_, i64>(3)?,
                    "searches_used": row.get::<_, i64>(4)?,
                    "rounds": row.get::<_, i64>(5)?,
                    "stop_reason": row.get::<_, String>(6)?,
                    "error": row.get::<_, Option<String>>(7)?,
                    "created_at": row.get::<_, String>(8)?,
                    "updated_at": row.get::<_, String>(9)?,
                    "job_id": row.get::<_, Option<String>>(10)?,
                }))
            })?;
            let mut reports = Vec::new();
            for row in rows {
                reports.push(row?);
            }
            Ok(reports)
        })
        .await?;
    Ok(Json(json!({ "reports": reports })))
}

pub(super) async fn read_report(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| load_report(db, &id)).await?))
}
