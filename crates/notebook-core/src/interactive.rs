//! Offline interactive artifacts built from a saved analysis.
//!
//! The renderer is a fixed template set: every value is escaped, the page
//! carries a strict CSP with no script or network surface, and interactive
//! disclosure uses `<details>` rather than JavaScript. Creating an artifact
//! reads a saved analysis only — it never calls a provider, and there is no
//! publish route.
use crate::{ApiError, AppState, Result, id, now, required};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

const TEMPLATES: [&str; 1] = ["chart_table_v1"];

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS interactive_artifacts(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            template TEXT NOT NULL,
            analysis_id TEXT NOT NULL,
            data_json TEXT NOT NULL,
            html TEXT NOT NULL,
            input_digest TEXT NOT NULL,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_interactive_artifacts_notebook ON interactive_artifacts(notebook_id, created_at);",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/interactive-artifacts",
            get(list).post(create),
        )
        .route("/api/interactive-artifacts/{id}", get(detail))
        .route("/api/interactive-artifacts/{id}/export", get(export))
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn table_html(columns: &[Value], rows: &[Value]) -> String {
    let head = columns
        .iter()
        .map(|column| format!("<th>{}</th>", escape(column.as_str().unwrap_or_default())))
        .collect::<String>();
    let body = rows
        .iter()
        .map(|row| {
            let cells = row
                .as_array()
                .into_iter()
                .flatten()
                .map(|cell| format!("<td>{}</td>", escape(cell.as_str().unwrap_or_default())))
                .collect::<String>();
            format!("<tr>{cells}</tr>")
        })
        .collect::<String>();
    format!("<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>")
}

fn chart_html(chart: &Value) -> String {
    let labels = chart["labels"].as_array().cloned().unwrap_or_default();
    let values = chart["values"].as_array().cloned().unwrap_or_default();
    let numbers = values.iter().filter_map(Value::as_f64).collect::<Vec<_>>();
    let max = numbers.iter().map(|value| value.abs()).fold(1.0, f64::max);
    let width = 520.0;
    let height = 200.0;
    let slot = if labels.is_empty() { width } else { width / labels.len() as f64 };
    let mut bars = String::new();
    for (index, label) in labels.iter().enumerate() {
        let value = numbers.get(index).copied().unwrap_or(0.0);
        let bar_height = (value.abs() / max) * (height - 40.0);
        let x = index as f64 * slot + slot * 0.2;
        let y = height - 30.0 - bar_height;
        bars.push_str(&format!(
            "<rect x=\"{x:.1}\" y=\"{y:.1}\" width=\"{:.1}\" height=\"{bar_height:.1}\" fill=\"#3b6ea5\"></rect><text x=\"{:.1}\" y=\"{:.1}\" text-anchor=\"middle\" font-size=\"11\">{}</text>",
            slot * 0.6,
            x + slot * 0.3,
            height - 12.0,
            escape(label.as_str().unwrap_or_default()),
        ));
    }
    format!(
        "<svg role=\"img\" aria-label=\"分组数值图\" viewBox=\"0 0 {width} {height}\" width=\"{width}\" height=\"{height}\">{bars}</svg>"
    )
}

/// One fixed template. Data is escaped and the page has no script, no fetch and
/// no external reference; `<details>` provides the interactive disclosure.
fn render(template: &str, title: &str, data: &Value) -> Result<String> {
    if !TEMPLATES.contains(&template) {
        return Err(ApiError::validation("未知的成果模板"));
    }
    let columns = data["columns"].as_array().cloned().unwrap_or_default();
    let rows = data["rows"].as_array().cloned().unwrap_or_default();
    let chart = chart_html(data.get("chart").unwrap_or(&Value::Null));
    let safe_title = escape(title);
    Ok(format!(
        "<!DOCTYPE html><html lang=\"zh\"><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\"><title>{safe_title}</title><style>body{{font-family:system-ui,sans-serif;margin:24px;color:#1c2733}}table{{border-collapse:collapse;margin-top:12px}}th,td{{border:1px solid #c8d2dc;padding:4px 8px;font-size:13px}}th{{background:#eef3f8}}details{{margin-top:16px}}</style></head><body><h1>{safe_title}</h1><p>离线成果 · 模板 {template}</p>{chart}<details><summary>数据表</summary>{table}</details></body></html>",
        table = table_html(&columns, &rows),
    ))
}

fn load_artifact(db: &Connection, notebook_id: &str, artifact_id: &str) -> Result<Value> {
    db.query_row(
        "SELECT id,notebook_id,title,template,analysis_id,data_json,html,input_digest,created_at
         FROM interactive_artifacts WHERE id=?1 AND notebook_id=?2",
        params![artifact_id, notebook_id],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "notebook_id": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "template": row.get::<_, String>(3)?,
                "analysis_id": row.get::<_, String>(4)?,
                "data": serde_json::from_str::<Value>(&row.get::<_, String>(5)?).unwrap_or(Value::Null),
                "html": row.get::<_, String>(6)?,
                "input_digest": row.get::<_, String>(7)?,
                "created_at": row.get::<_, String>(8)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("交互成果"))
}

async fn list(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        crate::store::notebook(db, &notebook_id)?;
        let mut stmt = db.prepare(
            "SELECT id,title,template,analysis_id,input_digest,created_at FROM interactive_artifacts
             WHERE notebook_id=?1 ORDER BY created_at DESC,id",
        )?;
        Ok(json!(stmt
            .query_map([notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "template": row.get::<_, String>(2)?,
                    "analysis_id": row.get::<_, String>(3)?,
                    "input_digest": row.get::<_, String>(4)?,
                    "created_at": row.get::<_, String>(5)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?))
    }).await?))
}

async fn create(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let title = required(&body, "title", 200)?;
    let analysis_id = required(&body, "analysis_id", 100)?;
    let template = body["template"].as_str().unwrap_or("chart_table_v1").to_owned();
    if !TEMPLATES.contains(&template.as_str()) {
        return Err(ApiError::validation("未知的成果模板"));
    }
    let artifact = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let analysis = tx
            .query_row(
                "SELECT a.result_json,a.input_digest FROM data_table_analyses a
                 WHERE a.id=?1 AND a.notebook_id=?2",
                params![analysis_id, notebook_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?
            .ok_or_else(|| ApiError::missing("分析"))?;
        let data: Value = serde_json::from_str(&analysis.0).map_err(|_| ApiError::internal("分析结果无法读取"))?;
        let html = render(&template, &title, &data)?;
        let artifact_id = id();
        tx.execute(
            "INSERT INTO interactive_artifacts(id,notebook_id,title,template,analysis_id,data_json,html,input_digest,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![artifact_id, notebook_id, title, template, analysis_id, analysis.0, html, analysis.1, now()],
        )?;
        let artifact = load_artifact(&tx, &notebook_id, &artifact_id)?;
        tx.commit()?;
        Ok(artifact)
    }).await?;
    Ok(Json(artifact))
}

async fn detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let notebook_id: Option<String> = db
            .query_row("SELECT notebook_id FROM interactive_artifacts WHERE id=?1", [&id], |row| row.get(0))
            .optional()?;
        let notebook_id = notebook_id.ok_or_else(|| ApiError::missing("交互成果"))?;
        load_artifact(db, &notebook_id, &id)
    }).await?))
}

async fn export(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let artifact = state.db_read(move |db| {
        let notebook_id: Option<String> = db
            .query_row("SELECT notebook_id FROM interactive_artifacts WHERE id=?1", [&id], |row| row.get(0))
            .optional()?;
        let notebook_id = notebook_id.ok_or_else(|| ApiError::missing("交互成果"))?;
        load_artifact(db, &notebook_id, &id)
    }).await?;
    let html = artifact["html"].as_str().unwrap_or_default();
    Ok(Json(json!({
        "filename": format!("{}.html", artifact["title"].as_str().unwrap_or("artifact")),
        "media_type": "text/html",
        "base64": BASE64.encode(html.as_bytes()),
        "input_digest": artifact["input_digest"],
    })))
}
