//! Read, approve and dismiss the stored web candidates of a report.
use super::views::load_report;
use crate::{ApiError, AppState, Result, egress, providers};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::Value;

/// Submit the report's stored pages to the inbox again. Idempotent by report
/// and address, so an old report can be recovered or re-submitted freely.
pub(super) async fn submit_report_candidates(
    State(state): State<AppState>,
    Path(report_id): Path<String>,
) -> Result<Json<Value>> {
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let report_json: String = tx
                .query_row(
                    "SELECT report_json FROM research_reports WHERE id=?1",
                    [&report_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("研究报告"))?;
            let evidence = serde_json::from_str::<Value>(&report_json)?
                .get("evidence")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            crate::research_candidates::store_report_candidates(&tx, &report_id, &evidence)?;
            let detail = load_report(&tx, &report_id)?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

/// Read one candidate: the page is fetched now, under the same policy as any
/// other user-named address. Only then does it have full text.
pub(super) async fn read_report_candidate(
    State(state): State<AppState>,
    Path((report_id, candidate_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let pending = state
        .db_read({
            let report_id = report_id.clone();
            let candidate_id = candidate_id.clone();
            move |db| {
                let state_name: Option<String> = db
                    .query_row(
                        "SELECT state FROM research_candidates WHERE id=?1 AND report_id=?2",
                        params![candidate_id, report_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                match state_name.as_deref() {
                    Some("discovered") => {}
                    Some("read" | "imported" | "rejected") => return Ok(None),
                    Some("unreadable") => {
                        return Err(ApiError::validation("这条候选无法阅读，不能当作已读"));
                    }
                    _ => return Err(ApiError::missing("候选")),
                }
                let url: String = db.query_row(
                    "SELECT canonical_url FROM research_candidates WHERE id=?1",
                    [&candidate_id],
                    |row| row.get(0),
                )?;
                Ok(Some(url))
            }
        })
        .await?;
    if let Some(url) = pending {
        let fetched =
            providers::fetch_web_source(&state, egress::Directed::UserNamedFetch, &url).await?;
        let title = fetched.title.unwrap_or_default();
        let text = fetched.text;
        let detail = state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute(
                    "UPDATE research_candidates SET page_text=?1, state='read',
                        title=CASE WHEN trim(title)='' THEN ?2 ELSE title END
                     WHERE id=?3 AND report_id=?4 AND state='discovered'",
                    params![text, title, candidate_id, report_id],
                )?;
                let detail = load_report(&tx, &report_id)?;
                tx.commit()?;
                Ok(detail)
            })
            .await?;
        return Ok(Json(detail));
    }
    Ok(Json(state.db(move |db| load_report(db, &report_id)).await?))
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Approval {
    expected_body_hash: Option<String>,
}

/// Approve one read candidate: the page that was fetched becomes a source of
/// the report's notebook. An unread or unreadable candidate cannot be imported.
pub(super) async fn approve_report_candidate(
    State(state): State<AppState>,
    Path((report_id, candidate_id)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Result<Json<Value>> {
    // Older desktop clients POST an empty body with application/json.
    let approval = if body.is_empty() {
        Approval::default()
    } else {
        serde_json::from_slice::<Approval>(&body)
            .map_err(|_| ApiError::validation("候选审批参数无效"))?
    };
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (notebook_id, state_name, title, url, page_text): (
                String,
                String,
                String,
                String,
                Option<String>,
            ) = tx
                .query_row(
                    "SELECT r.notebook_id, c.state, c.title, c.canonical_url, c.page_text
                     FROM research_candidates c JOIN research_reports r ON r.id=c.report_id
                     WHERE c.id=?1 AND c.report_id=?2",
                    params![candidate_id, report_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ))
                    },
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("候选"))?;
            match state_name.as_str() {
                "imported" => {
                    if let Some(expected) = approval.expected_body_hash.as_deref() {
                        let text = page_text
                            .as_deref()
                            .ok_or_else(|| crate::jobs::conflict("旧记录缺少审阅快照"))?;
                        crate::research_candidates::check_read_hash(text, Some(expected))?;
                    }
                }
                "read" => {
                    let text = page_text
                        .filter(|text| !text.trim().is_empty())
                        .ok_or_else(|| ApiError::validation("候选正文为空，不能入库"))?;
                    crate::research_candidates::approve_read_candidate(
                        &tx,
                        &notebook_id,
                        &candidate_id,
                        &title,
                        &url,
                        &text,
                        approval.expected_body_hash.as_deref(),
                    )?;
                }
                "rejected" => return Err(crate::jobs::conflict("这条候选已被拒绝")),
                "unreadable" => return Err(ApiError::validation("这条候选无法阅读，不能入库")),
                _ => {
                    return Err(ApiError::validation(
                        "只能导入已经读过的候选；先阅读页面全文再批准",
                    ));
                }
            }
            let detail = load_report(&tx, &report_id)?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

/// Reject one candidate; it stays visible with its reason and is never imported.
pub(super) async fn reject_report_candidate(
    State(state): State<AppState>,
    Path((report_id, candidate_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let state_name: String = tx
                .query_row(
                    "SELECT state FROM research_candidates WHERE id=?1 AND report_id=?2",
                    params![candidate_id, report_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("候选"))?;
            match state_name.as_str() {
                "imported" => return Err(crate::jobs::conflict("这条候选已经入库，不能拒绝")),
                "rejected" => {}
                _ => {
                    tx.execute(
                        "UPDATE research_candidates SET state='rejected' WHERE id=?1",
                        [&candidate_id],
                    )?;
                }
            }
            let detail = load_report(&tx, &report_id)?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}
