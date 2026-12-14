use super::studio::Owner;
use crate::{ApiError, AppState, Result, store};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

fn summary(db: &Connection, book: &str, job: Option<&str>, limit: Option<u32>) -> Result<Value> {
    // Separate indexed predicates keep a job lookup independent of notebook size.
    let (predicate, key) = match job {
        Some(id) => ("job_id", id),
        None => ("notebook_id", book),
    };
    let reserved: i64 = db.query_row(
        &format!(
            "SELECT COALESCE(SUM(remaining),0) FROM research_usage_holds WHERE {predicate}=?1"
        ),
        [key],
        |row| row.get(0),
    )?;
    let sql = format!(
        "SELECT COUNT(*), COUNT(*) FILTER (WHERE capability='chat'),
           COUNT(*) FILTER (WHERE capability='search'), SUM(input_tokens), SUM(output_tokens),
           COUNT(*) FILTER (WHERE input_estimated OR output_estimated),
           COUNT(*) FILTER (WHERE status!='completed' OR
             (capability NOT IN ('search','speech') AND (input_tokens IS NULL OR output_tokens IS NULL))),
           COUNT(*) FILTER (WHERE capability='vision'), COUNT(*) FILTER (WHERE capability='image'),
           COUNT(*) FILTER (WHERE capability='video'), COUNT(*) FILTER (WHERE capability='speech'),
           SUM(input_characters)
         FROM research_usage WHERE {predicate}=?1"
    );
    let mut value = db.query_row(&sql, [key], |r| {
        Ok(json!({
            "notebook_id":book, "job_id":job, "request_limit":limit,
            "request_count":r.get::<_,i64>(0)?, "chat_requests":r.get::<_,i64>(1)?,
            "search_requests":r.get::<_,i64>(2)?, "input_tokens":r.get::<_,Option<i64>>(3)?,
            "output_tokens":r.get::<_,Option<i64>>(4)?, "estimated":r.get::<_,i64>(5)? > 0,
            "unknown_requests":r.get::<_,i64>(6)?, "cost":null, "requests":[],
            "vision_requests":r.get::<_,i64>(7)?, "image_requests":r.get::<_,i64>(8)?,
            "video_requests":r.get::<_,i64>(9)?, "speech_requests":r.get::<_,i64>(10)?,
            "input_characters":r.get::<_,Option<i64>>(11)?,
            "reserved_requests":reserved,
        }))
    })?;
    if let Some(job) = job {
        let mut stmt = db.prepare(
            "SELECT u.step_key,u.capability,u.provider_kind,u.model,u.window_tokens,u.window_source,
                u.output_limit,u.input_tokens,u.output_tokens,u.input_estimated,u.output_estimated,
                u.started_at,u.finished_at,
                CASE WHEN u.status='unknown_remote' AND j.status='running' THEN 'pending' ELSE u.status END,
                u.input_characters
             FROM research_usage u JOIN jobs j ON j.id=u.job_id WHERE u.job_id=?1 ORDER BY u.seq",
        )?;
        value["requests"] = Value::Array(stmt.query_map([job], |r| {
            let capability: String = r.get(1)?;
            let input: Option<i64> = r.get(7)?;
            let output: Option<i64> = r.get(8)?;
            let input_estimated: bool = r.get(9)?;
            let output_estimated: bool = r.get(10)?;
            let source = if matches!(capability.as_str(), "search" | "speech") {
                "not_applicable"
            } else if input.is_none() || output.is_none() {
                "unknown"
            } else if input_estimated && output_estimated {
                "estimated"
            } else if input_estimated || output_estimated {
                "mixed"
            } else {
                "provider"
            };
            Ok(json!({
                "step_key":r.get::<_,String>(0)?, "capability":capability, "provider_kind":r.get::<_,String>(2)?,
                "model":r.get::<_,Option<String>>(3)?, "window_tokens":r.get::<_,Option<i64>>(4)?,
                "window_source":r.get::<_,Option<String>>(5)?, "output_limit":r.get::<_,Option<i64>>(6)?,
                "input_tokens":input, "output_tokens":output, "input_estimated":input_estimated,
                "output_estimated":output_estimated, "usage_source":source, "cost":null,
                "started_at":r.get::<_,String>(11)?, "finished_at":r.get::<_,Option<String>>(12)?,
                "status":r.get::<_,String>(13)?,
                "input_characters":r.get::<_,Option<i64>>(14)?,
            }))
        })?.collect::<rusqlite::Result<Vec<_>>>()?);
    }
    Ok(value)
}

pub(super) async fn job(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let owner = Owner::load(&tx, &id)?;
            let usage = summary(&tx, &owner.book, Some(&id), owner.limit)?;
            tx.commit()?;
            Ok(Json(usage))
        })
        .await
}

pub(super) async fn notebook(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            store::notebook(&tx, &id)?;
            let limit = tx
                .query_row(
                    "SELECT request_limit FROM research_usage_limits WHERE notebook_id=?1",
                    [&id],
                    |r| r.get(0),
                )
                .optional()?;
            let usage = summary(&tx, &id, None, limit)?;
            tx.commit()?;
            Ok(Json(usage))
        })
        .await
}

pub(super) async fn set_limit(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let invalid = || ApiError::validation("请求上限须为 0 到 1000000 之间的整数，或留空解除上限");
    let object = body
        .as_object()
        .filter(|o| o.len() == 1)
        .ok_or_else(invalid)?;
    let limit = match object.get("request_limit") {
        Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|n| *n <= 1_000_000)
                .ok_or_else(invalid)? as u32,
        ),
        None => return Err(invalid()),
    };
    state
        .db(move |db| {
            let tx = db.transaction()?;
            store::notebook(&tx, &id)?;
            if let Some(number) = limit {
                tx.execute(
                    "INSERT INTO research_usage_limits(notebook_id,request_limit) VALUES(?1,?2)
                ON CONFLICT(notebook_id) DO UPDATE SET request_limit=excluded.request_limit",
                    params![id, number],
                )?;
            } else {
                tx.execute(
                    "DELETE FROM research_usage_limits WHERE notebook_id=?1",
                    [&id],
                )?;
            }
            let usage = summary(&tx, &id, None, limit)?;
            tx.commit()?;
            Ok(Json(usage))
        })
        .await
}
