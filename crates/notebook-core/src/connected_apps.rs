//! Connected apps (G39, the T22-B slice): an external read-only client is
//! registered with a name, a one-time secret and a minimal scope of notebooks.
//! Every MCP session carries a connector id and the secret; every tool call is
//! checked against the grant and audited. Revocation is read on each call, so a
//! revoked connection is refused immediately instead of at the next restart.
//!
//! The secret is shown once, at registration, and only its SHA-256 is stored.
//! The audit keeps what a person needs to trace a call — tool, bounded
//! arguments digest and summary, outcome, size, time — and never a copy of the
//! workspace content it read.
use crate::{ApiError, AppState, Result, id, now, retrieval, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) const MAX_SCOPE: usize = 50;
const MAX_NAME: usize = 100;
const AUDIT_LIMIT: usize = 100;
const SUMMARY_QUERY_CHARS: usize = 200;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/connectors", get(list_connectors).post(create_connector))
        .route("/api/connectors/{id}", get(connector_detail).delete(revoke_connector))
        .route("/api/connectors/{id}/audit", get(connector_audit))
}

/// v47 → v48. Two new tables only: existing workspaces keep everything and
/// simply have no connected apps yet.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS connected_apps(
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            token_hash TEXT NOT NULL,
            scope_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_used_at TEXT,
            revoked_at TEXT
         );
         CREATE TABLE IF NOT EXISTS connector_audit(
            id TEXT PRIMARY KEY,
            connector_id TEXT NOT NULL REFERENCES connected_apps(id) ON DELETE CASCADE,
            tool TEXT NOT NULL,
            arguments_digest TEXT NOT NULL,
            summary_json TEXT NOT NULL,
            outcome TEXT NOT NULL CHECK(outcome IN ('ok','refused','error')),
            reason TEXT,
            result_bytes INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_connector_audit
            ON connector_audit(connector_id, created_at DESC);
         UPDATE schema_meta SET version=48;",
    )?;
    Ok(())
}

/// What one MCP session may read: the notebooks its connector was granted.
#[derive(Debug)]
pub(crate) struct Grant {
    pub id: String,
    pub notebooks: Vec<String>,
}

impl Grant {
    pub(crate) fn covers(&self, notebook_id: &str) -> bool {
        self.notebooks.iter().any(|id| id == notebook_id)
    }
}

pub(crate) fn token_hash(token: &str) -> String {
    retrieval::hash(token)
}

fn validate_scope(db: &Connection, notebook_ids: &[String]) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    let mut scope = Vec::new();
    for notebook_id in notebook_ids {
        let notebook_id = notebook_id.trim().to_owned();
        if notebook_id.is_empty() || !seen.insert(notebook_id.clone()) {
            continue;
        }
        store::notebook(db, &notebook_id).map_err(|_| ApiError::validation("授权范围里有不存在的笔记本"))?;
        scope.push(notebook_id);
    }
    if scope.is_empty() {
        return Err(ApiError::validation("必须为连接应用选择至少一本笔记本作为授权范围"));
    }
    if scope.len() > MAX_SCOPE {
        return Err(ApiError::validation(format!("一次最多授权 {MAX_SCOPE} 本笔记本")));
    }
    Ok(scope)
}

/// The registration itself, shared by the route and the tests. Returns the
/// connector view and the secret, which is never stored or shown again.
pub(crate) fn create_row(db: &Connection, name: &str, notebook_ids: &[String]) -> Result<(Value, String)> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(ApiError::validation("连接名称须为 1 至 100 个字符"));
    }
    let scope = validate_scope(db, notebook_ids)?;
    let connector_id = id();
    let token = format!("{}{}", id().replace('-', ""), id().replace('-', ""));
    db.execute(
        "INSERT INTO connected_apps(id, name, token_hash, scope_json, created_at) VALUES(?1,?2,?3,?4,?5)",
        params![connector_id, name, token_hash(&token), serde_json::to_string(&scope)?, now()],
    )?;
    Ok((view(db, &connector_id)?, token))
}

pub(crate) fn view(db: &Connection, connector_id: &str) -> Result<Value> {
    let (id, name, scope, created_at, last_used_at, revoked_at): (String, String, String, String, Option<String>, Option<String>) = db
        .query_row(
            "SELECT id, name, scope_json, created_at, last_used_at, revoked_at FROM connected_apps WHERE id=?1",
            [connector_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("连接应用"))?;
    let notebooks: Vec<String> = serde_json::from_str(&scope).unwrap_or_default();
    let audit_count: i64 = db
        .query_row("SELECT count(*) FROM connector_audit WHERE connector_id=?1", [&id], |row| row.get(0))
        .unwrap_or(0);
    Ok(json!({
        "id": id,
        "name": name,
        "notebook_ids": notebooks,
        "created_at": created_at,
        "last_used_at": last_used_at,
        "revoked_at": revoked_at,
        "audit_count": audit_count,
    }))
}

/// The grant a session runs under. Read on every call, so revocation and a
/// deleted connector take effect immediately. The error strings are what the
/// MCP client sees, so they say what to do next.
pub(crate) fn grant(db: &Connection, connector_id: &str, token: &str) -> std::result::Result<Grant, String> {
    let row: Option<(String, String, String, Option<String>)> = db
        .query_row(
            "SELECT id, token_hash, scope_json, revoked_at FROM connected_apps WHERE id=?1",
            [connector_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("读取连接应用失败：{e}"))?;
    let Some((id, hash, scope, revoked_at)) = row else {
        return Err("连接器未注册或已删除；请先在桌面的连接应用里登记并取得令牌".to_owned());
    };
    if revoked_at.is_some() {
        return Err("该连接应用已被撤销，操作被拒绝".to_owned());
    }
    if token_hash(token) != hash {
        return Err("连接令牌无效".to_owned());
    }
    let notebooks: Vec<String> = serde_json::from_str(&scope).unwrap_or_default();
    Ok(Grant { id, notebooks })
}

/// What the audit stores per call: a digest of the exact arguments plus a
/// bounded summary (the ids and a clipped query), never the content that was
/// read. `outcome` is `ok`, `refused` or `error`.
pub(crate) fn record_audit(
    db: &Connection,
    connector_id: &str,
    tool: &str,
    arguments: &Value,
    outcome: &str,
    reason: Option<&str>,
    result_bytes: usize,
) -> Result<()> {
    let mut summary = serde_json::Map::new();
    // A refusal for a connector that does not exist has nothing to attach to:
    // the refusal is still returned, it just has no row to belong to.
    let exists: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM connected_apps WHERE id=?1)", [connector_id], |row| row.get(0))?;
    if !exists {
        return Ok(());
    }
    for key in ["notebook_id", "source_id"] {
        if let Some(value) = arguments.get(key).and_then(Value::as_str) {
            summary.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(query) = arguments.get("query").and_then(Value::as_str) {
        summary.insert("query".to_owned(), json!(query.chars().take(SUMMARY_QUERY_CHARS).collect::<String>()));
    }
    db.execute(
        "INSERT INTO connector_audit(id, connector_id, tool, arguments_digest, summary_json, outcome, reason, result_bytes, created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            id(),
            connector_id,
            tool,
            retrieval::hash(&arguments.to_string()),
            Value::Object(summary).to_string(),
            outcome,
            reason,
            result_bytes as i64,
            now()
        ],
    )?;
    db.execute("UPDATE connected_apps SET last_used_at=?1 WHERE id=?2", params![now(), connector_id])?;
    Ok(())
}

fn audit_view(db: &Connection, connector_id: &str, limit: usize) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id, tool, arguments_digest, summary_json, outcome, reason, result_bytes, created_at
         FROM connector_audit WHERE connector_id=?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![connector_id, limit as i64], |row| {
            let summary: String = row.get(3)?;
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "tool": row.get::<_, String>(1)?,
                "arguments_digest": row.get::<_, String>(2)?,
                "summary": serde_json::from_str::<Value>(&summary).unwrap_or(Value::Null),
                "outcome": row.get::<_, String>(4)?,
                "reason": row.get::<_, Option<String>>(5)?,
                "result_bytes": row.get::<_, i64>(6)?,
                "created_at": row.get::<_, String>(7)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Deserialize)]
struct CreateBody {
    name: String,
    #[serde(default)]
    notebook_ids: Vec<String>,
}

async fn create_connector(State(state): State<AppState>, Json(body): Json<CreateBody>) -> Result<Json<Value>> {
    let (connector, token) = state
        .db(move |db| create_row(db, &body.name, &body.notebook_ids))
        .await?;
    Ok(Json(json!({
        "connector": connector,
        "token": token,
        "token_note": "令牌只显示这一次；它对应的哈希保存在本机，之后的列表和详情都不会再返回它",
    })))
}

async fn list_connectors(State(state): State<AppState>) -> Result<Json<Value>> {
    let connectors = state
        .db(|db| {
            let mut stmt = db.prepare("SELECT id FROM connected_apps ORDER BY created_at DESC, id")?;
            let ids = stmt.query_map([], |row| row.get::<_, String>(0))?.collect::<std::result::Result<Vec<_>, _>>()?;
            ids.iter().map(|id| view(db, id)).collect::<Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(json!(connectors)))
}

async fn connector_detail(State(state): State<AppState>, Path(connector_id): Path<String>) -> Result<Json<Value>> {
    let detail = state
        .db(move |db| {
            let connector = view(db, &connector_id)?;
            let audit = audit_view(db, &connector_id, 20)?;
            Ok(json!({ "connector": connector, "audit": audit }))
        })
        .await?;
    Ok(Json(detail))
}

async fn revoke_connector(State(state): State<AppState>, Path(connector_id): Path<String>) -> Result<Json<Value>> {
    let connector = state
        .db(move |db| {
            view(db, &connector_id)?;
            db.execute(
                "UPDATE connected_apps SET revoked_at=COALESCE(revoked_at, ?1) WHERE id=?2",
                params![now(), connector_id],
            )?;
            view(db, &connector_id)
        })
        .await?;
    Ok(Json(connector))
}

async fn connector_audit(State(state): State<AppState>, Path(connector_id): Path<String>) -> Result<Json<Value>> {
    let audit = state
        .db(move |db| {
            view(db, &connector_id)?;
            audit_view(db, &connector_id, AUDIT_LIMIT)
        })
        .await?;
    Ok(Json(json!(audit)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(db: &Connection, name: &str, ids: &[String]) -> (Value, String) {
        create_row(db, name, ids).unwrap()
    }

    #[test]
    fn the_secret_is_not_the_hash_and_revocation_is_immediate() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = store::create_notebook(&db, "授权本", "").unwrap();
        let id = book["id"].as_str().unwrap().to_owned();
        let (connector, token) = app(&db, "测试连接", &[id.clone()]);
        assert_eq!(connector["notebook_ids"], json!([id]));
        assert!(connector.get("token").is_none());
        assert!(grant(&db, connector["id"].as_str().unwrap(), &token).is_ok());
        assert!(grant(&db, connector["id"].as_str().unwrap(), "wrong").is_err());
        db.execute("UPDATE connected_apps SET revoked_at='now' WHERE id=?1", [connector["id"].as_str().unwrap()]).unwrap();
        let refused = grant(&db, connector["id"].as_str().unwrap(), &token).unwrap_err();
        assert!(refused.contains("撤销"), "{refused}");
    }

    #[test]
    fn the_grant_names_only_existing_notebooks() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        assert!(create_row(&db, "空的", &[]).is_err());
        assert!(create_row(&db, "不存在", &["nope".to_owned()]).is_err());
        assert!(create_row(&db, "", &["x".to_owned()]).is_err());
    }

    #[test]
    fn the_audit_keeps_a_digest_and_a_bounded_summary_only() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = store::create_notebook(&db, "审计本", "").unwrap();
        let id = book["id"].as_str().unwrap().to_owned();
        let (connector, _) = app(&db, "审计连接", &[id.clone()]);
        let connector_id = connector["id"].as_str().unwrap();
        let long = "问".repeat(500);
        record_audit(&db, connector_id, "search_notes", &json!({"notebook_id": id, "query": long}), "ok", None, 42).unwrap();
        record_audit(&db, connector_id, "get_source", &json!({"source_id": "s1"}), "refused", Some("超出授权范围"), 0).unwrap();
        let entries = audit_view(&db, connector_id, 10).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["outcome"], "refused");
        assert_eq!(entries[0]["summary"]["source_id"], "s1");
        assert_eq!(entries[1]["summary"]["query"].as_str().unwrap().chars().count(), SUMMARY_QUERY_CHARS);
        assert_eq!(entries[1]["arguments_digest"].as_str().unwrap().len(), 64);
        assert!(entries.iter().all(|entry| !entry.to_string().contains("问".repeat(500).as_str())));
    }
}
