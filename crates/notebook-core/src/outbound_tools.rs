//! Declared outbound tools with explicit per-workspace grants.
//!
//! The read-only MCP server is a separate existing surface; this module is the
//! outbound-client direction. It runs against an in-process mock executor only
//! (no real outbound transport in this slice), so the recorded audit is the
//! request count: a refused or revoked call never reaches the executor.
use crate::{ApiError, AppState, Result, id, now, required};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, get, post},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};

const TOOLS: [&str; 2] = ["lookup.read", "record.write"];

fn refused(message: &str) -> ApiError {
    ApiError {
        status: StatusCode::FORBIDDEN,
        code: "refused",
        message: message.to_owned(),
    }
}

fn tool_schema(tool: &str) -> Option<(&'static str, &'static [&'static str])> {
    match tool {
        "lookup.read" => Some(("read", &["query"])),
        "record.write" => Some(("write", &["title", "value"])),
        _ => None,
    }
}

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS outbound_tool_grants(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            tool TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('read','write')),
            created_at TEXT NOT NULL,
            revoked_at TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_outbound_tool_grants_notebook ON outbound_tool_grants(notebook_id, tool);
         CREATE TABLE IF NOT EXISTS outbound_tool_calls(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            tool TEXT NOT NULL,
            action TEXT NOT NULL,
            status TEXT NOT NULL,
            detail TEXT NOT NULL,
            at_ms INTEGER NOT NULL,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_outbound_tool_calls_notebook ON outbound_tool_calls(notebook_id, at_ms);",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/outbound-tools", get(tools))
        .route(
            "/api/notebooks/{notebook_id}/outbound-tools/grants",
            get(grants).post(grant),
        )
        .route("/api/outbound-tools/grants/{grant_id}", delete(revoke))
        .route(
            "/api/notebooks/{notebook_id}/outbound-tools/call",
            post(call),
        )
        .route("/api/notebooks/{notebook_id}/outbound-tools/audit", get(audit))
}

async fn tools() -> Json<Value> {
    Json(json!({
        "tools": TOOLS.iter().map(|tool| json!({
            "tool": tool,
            "kind": tool_schema(tool).map(|schema| schema.0).unwrap_or("read"),
        })).collect::<Vec<_>>()
    }))
}

async fn grants(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        crate::store::notebook(db, &notebook_id)?;
        let mut stmt = db.prepare(
            "SELECT id,tool,action,created_at,revoked_at FROM outbound_tool_grants
             WHERE notebook_id=?1 ORDER BY created_at,id",
        )?;
        Ok(json!(stmt
            .query_map([notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "tool": row.get::<_, String>(1)?,
                    "action": row.get::<_, String>(2)?,
                    "created_at": row.get::<_, String>(3)?,
                    "revoked_at": row.get::<_, Option<String>>(4)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?))
    }).await?))
}

async fn grant(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let tool = required(&body, "tool", 60)?;
    let action = body["action"].as_str().unwrap_or("read").to_owned();
    let Some((kind, _)) = tool_schema(&tool) else {
        return Err(ApiError::validation("未声明的外部工具"));
    };
    if !matches!(action.as_str(), "read" | "write") || (kind == "read" && action != "read") {
        return Err(ApiError::validation("授权动作与工具能力不符"));
    }
    let saved = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let grant_id = id();
        tx.execute(
            "INSERT INTO outbound_tool_grants(id,notebook_id,tool,action,created_at,revoked_at) VALUES(?1,?2,?3,?4,?5,NULL)",
            params![grant_id, notebook_id, tool, action, now()],
        )?;
        tx.commit()?;
        Ok(json!({"id": grant_id, "notebook_id": notebook_id, "tool": tool, "action": action}))
    }).await?;
    Ok(Json(saved))
}

async fn revoke(State(state): State<AppState>, Path(grant_id): Path<String>) -> Result<Json<Value>> {
    let revoked = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = tx.execute(
            "UPDATE outbound_tool_grants SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL",
            params![now(), grant_id],
        )?;
        if updated == 0 {
            return Err(ApiError::missing("授权"));
        }
        tx.commit()?;
        Ok(json!({"id": grant_id, "revoked": true}))
    }).await?;
    Ok(Json(revoked))
}

fn note(db: &Connection, notebook_id: &str, tool: &str, action: &str, status: &str, detail: &str) -> Result<()> {
    db.execute(
        "INSERT INTO outbound_tool_calls(id,notebook_id,tool,action,status,detail,at_ms,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id(), notebook_id, tool, action, status, detail, chrono::Utc::now().timestamp_millis(), now()],
    )?;
    Ok(())
}

async fn call(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let tool = required(&body, "tool", 60)?;
    let action = body["action"].as_str().unwrap_or("read").to_owned();
    let args = body["args"].clone();
    let Some((kind, fields)) = tool_schema(&tool) else {
        return Err(ApiError::validation("未声明的外部工具"));
    };
    if !matches!(action.as_str(), "read" | "write_preview" | "write") || (kind == "read" && action != "read") {
        return Err(ApiError::validation("调用动作与工具能力不符"));
    }
    let outcome = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        for field in fields {
            if args[field].as_str().is_none_or(|value| value.trim().is_empty()) {
                note(&tx, &notebook_id, &tool, &action, "invalid", "参数不符合声明的 schema")?;
                tx.commit()?;
                return Err(ApiError::validation("调用参数不符合声明的 schema"));
            }
        }
        let granted = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbound_tool_grants WHERE notebook_id=?1 AND tool=?2 AND revoked_at IS NULL
                AND (action=?3 OR (?3='write_preview' AND action='write')))",
            params![notebook_id, tool, action],
            |row| row.get::<_, bool>(0),
        )?;
        if !granted {
            // Content inside arguments can never grant permission.
            note(&tx, &notebook_id, &tool, &action, "refused", "没有生效的工作区授权")?;
            tx.commit()?;
            return Err(refused("没有生效的外部工具授权"));
        }
        let (status, detail, result) = match action.as_str() {
            "write_preview" => ("preview", "仅生成修改预览，未执行", json!({"preview": {"tool": tool, "change": args}})),
            "read" => ("ok", "读取完成", json!({"data": {"tool": tool, "query": args["query"]}})),
            _ => {
                if args["simulate"].as_str() == Some("unknown_result") {
                    // An unknown write outcome is recorded and never retried automatically.
                    ("unknown_write", "远端结果未知，未自动重试", json!({"status": "unknown", "retried": false}))
                } else {
                    ("ok", "写入完成", json!({"status": "applied", "record": args}))
                }
            }
        };
        note(&tx, &notebook_id, &tool, &action, status, detail)?;
        tx.commit()?;
        Ok(json!({"tool": tool, "action": action, "status": status, "result": result}))
    }).await?;
    Ok(Json(outcome))
}

async fn audit(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        crate::store::notebook(db, &notebook_id)?;
        let mut stmt = db.prepare(
            "SELECT id,tool,action,status,detail,at_ms,created_at FROM outbound_tool_calls
             WHERE notebook_id=?1 ORDER BY at_ms,id",
        )?;
        let rows = stmt
            .query_map([&notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "tool": row.get::<_, String>(1)?,
                    "action": row.get::<_, String>(2)?,
                    "status": row.get::<_, String>(3)?,
                    "detail": row.get::<_, String>(4)?,
                    "at_ms": row.get::<_, i64>(5)?,
                    "created_at": row.get::<_, String>(6)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let executions = rows
            .iter()
            .filter(|row| matches!(row["status"].as_str(), Some("ok") | Some("unknown_write")))
            .count();
        Ok(json!({"executions": executions, "rows": rows}))
    }).await?))
}
