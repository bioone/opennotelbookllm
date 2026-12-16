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
use serde::Serialize;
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

// R4-T06: the chart is a rendering of the stored `series_v2` point list that
// the analysis returned. When the stored result has no series (legacy
// `result_json`) or its compatibility `chart` field disagrees with the series,
// the page keeps the original table and withholds the graph instead of
// guessing. The geometry constants below are the shared test vector with the
// desktop renderer (`apps/desktop/src/data-tables/series.ts`).
const CHART_WIDTH: f64 = 520.0;
const CHART_HEIGHT: f64 = 200.0;
const CHART_LEFT: f64 = 40.0;
const CHART_RIGHT: f64 = 20.0;
const CHART_TOP: f64 = 12.0;
const CHART_BOTTOM: f64 = 28.0;

/// Shared with the article projection (`articles/spec.rs`): the same parsed
/// series decides whether a chart is legal there as well.
#[derive(Serialize)]
pub(crate) struct RenderPoint {
    pub(crate) key: String,
    pub(crate) value: Option<f64>,
}

#[derive(Serialize)]
pub(crate) struct RenderSeries {
    pub(crate) kind: String,
    pub(crate) x: String,
    pub(crate) aggregate: Option<String>,
    pub(crate) points: Vec<RenderPoint>,
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|value| value.is_finite())
}

/// Read the one materialized series. Anything ambiguous (wrong version, a
/// point whose `missing` flag contradicts its value, a non-finite number)
/// returns `None` so the caller falls back to the original table.
pub(crate) fn read_series(data: &Value) -> Option<RenderSeries> {
    let series = data.get("series_v2")?;
    if series["version"].as_u64() != Some(2) {
        return None;
    }
    let kind = series["kind"].as_str()?.to_owned();
    if !matches!(kind.as_str(), "bar" | "line" | "table") {
        return None;
    }
    let x = series["x"].as_str()?.to_owned();
    let aggregate = series["aggregate"].as_str().map(str::to_owned);
    let mut points = Vec::new();
    for point in series["points"].as_array()? {
        let key = point["key"].as_str()?.to_owned();
        let missing = point["missing"].as_bool()?;
        let value = match point.get("value") {
            None | Some(Value::Null) => None,
            Some(value) => Some(finite(value)?),
        };
        if missing != value.is_none() {
            return None;
        }
        points.push(RenderPoint { key, value });
    }
    Some(RenderSeries { kind, x, aggregate, points })
}

/// The compatibility `chart` field must be the series point by point; a stale
/// or half-updated chart is never drawn next to a different table.
pub(crate) fn chart_matches_series(data: &Value, series: &RenderSeries) -> bool {
    let Some(chart) = data.get("chart").filter(|chart| !chart.is_null()) else {
        return false;
    };
    if chart["kind"].as_str() != Some(series.kind.as_str()) || chart["x"].as_str() != Some(series.x.as_str()) {
        return false;
    }
    let (Some(labels), Some(values)) = (chart["labels"].as_array(), chart["values"].as_array()) else {
        return false;
    };
    labels.len() == series.points.len()
        && values.len() == series.points.len()
        && labels.iter().zip(&series.points).all(|(label, point)| label.as_str() == Some(point.key.as_str()))
        && values.iter().zip(&series.points).all(|(value, point)| match (finite(value), point.value) {
            (None, None) => true,
            (Some(one), Some(two)) => (one - two).abs() < 1e-9,
            _ => false,
        })
}

pub(crate) fn chart_svg(series: &RenderSeries) -> String {
    let total = series.points.len();
    let defined = series.points.iter().filter(|point| point.value.is_some()).count();
    if defined == 0 {
        return "<p class=\"chart-empty\" data-series-empty=\"true\">所有分组的数值都缺失，图表无法绘制；数据表仍保留全部键。</p>".to_owned();
    }
    let plot_width = CHART_WIDTH - CHART_LEFT - CHART_RIGHT;
    let plot_height = CHART_HEIGHT - CHART_TOP - CHART_BOTTOM;
    let mut min = 0.0_f64;
    let mut max = 0.0_f64;
    for value in series.points.iter().filter_map(|point| point.value) {
        min = min.min(value);
        max = max.max(value);
    }
    if min == max {
        max = min + 1.0;
    }
    let y = |value: f64| CHART_TOP + (max - value) / (max - min) * plot_height;
    let zero_y = y(0.0);
    let slot = plot_width / total as f64;
    let x = |index: usize| {
        if series.kind == "line" {
            if total <= 1 { CHART_LEFT + plot_width / 2.0 } else { CHART_LEFT + index as f64 * plot_width / (total - 1) as f64 }
        } else {
            CHART_LEFT + (index as f64 + 0.5) * slot
        }
    };
    let mut svg = format!(
        "<svg role=\"img\" aria-label=\"分组数值图\" viewBox=\"0 0 {CHART_WIDTH} {CHART_HEIGHT}\" width=\"{CHART_WIDTH}\" height=\"{CHART_HEIGHT}\">"
    );
    svg.push_str(&format!(
        "<line class=\"zero-axis\" data-zero-axis=\"true\" x1=\"{CHART_LEFT:.1}\" y1=\"{zero_y:.1}\" x2=\"{:.1}\" y2=\"{zero_y:.1}\"></line>",
        CHART_WIDTH - CHART_RIGHT
    ));
    if series.kind == "line" {
        for index in 0..total.saturating_sub(1) {
            let (Some(first), Some(second)) = (series.points[index].value, series.points[index + 1].value) else {
                continue;
            };
            svg.push_str(&format!(
                "<line class=\"series-segment\" data-from=\"{index}\" data-to=\"{}\" x1=\"{:.1}\" y1=\"{:.1}\" x2=\"{:.1}\" y2=\"{:.1}\"></line>",
                index + 1,
                x(index),
                y(first),
                x(index + 1),
                y(second)
            ));
        }
    }
    for (index, point) in series.points.iter().enumerate() {
        match (series.kind.as_str(), point.value) {
            ("bar", Some(value)) => svg.push_str(&format!(
                "<rect class=\"series-bar\" data-point=\"{index}\" data-point-key=\"{}\" data-value=\"{value}\" data-missing=\"false\" x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\"></rect>",
                escape(&point.key),
                x(index) - slot * 0.3,
                y(value).min(zero_y),
                slot * 0.6,
                (y(value) - zero_y).abs()
            )),
            ("bar", None) => svg.push_str(&format!(
                "<rect class=\"series-bar series-bar-missing\" data-point=\"{index}\" data-point-key=\"{}\" data-missing=\"true\" x=\"{:.1}\" y=\"{zero_y:.1}\" width=\"{:.1}\" height=\"0.0\"></rect>",
                escape(&point.key),
                x(index) - slot * 0.3,
                slot * 0.6
            )),
            (_, Some(value)) => svg.push_str(&format!(
                "<circle class=\"series-point\" data-point=\"{index}\" data-point-key=\"{}\" data-value=\"{value}\" data-missing=\"false\" cx=\"{:.1}\" cy=\"{:.1}\" r=\"3\"></circle>",
                escape(&point.key),
                x(index),
                y(value)
            )),
            (_, None) => svg.push_str(&format!(
                "<circle class=\"series-missing\" data-point=\"{index}\" data-point-key=\"{}\" data-missing=\"true\" cx=\"{:.1}\" cy=\"{zero_y:.1}\" r=\"3\"></circle>",
                escape(&point.key),
                x(index)
            )),
        }
    }
    for (index, point) in series.points.iter().enumerate() {
        svg.push_str(&format!(
            "<text class=\"series-label\" data-point=\"{index}\" data-point-key=\"{}\" x=\"{:.1}\" y=\"{:.1}\" text-anchor=\"middle\" font-size=\"11\">{}</text>",
            escape(&point.key),
            x(index),
            CHART_HEIGHT - 10.0,
            escape(&point.key)
        ));
    }
    svg.push_str("</svg>");
    let kind_name = if series.kind == "line" { "折线图" } else { "柱状图" };
    let aggregate = series.aggregate.as_deref().unwrap_or("未声明");
    format!(
        "<p class=\"chart-caption\" data-chart-kind=\"{}\" data-aggregate=\"{}\" data-valid-count=\"{defined}\" data-missing-count=\"{}\">{} · 按「{}」分组 · {} · 有效 {defined} / {total}</p>{svg}",
        escape(&series.kind),
        escape(aggregate),
        total - defined,
        kind_name,
        escape(&series.x),
        escape(aggregate)
    )
}

fn chart_html(data: &Value) -> String {
    match read_series(data) {
        Some(series) if series.kind != "table" && chart_matches_series(data, &series) => chart_svg(&series),
        _ if data.get("chart").is_some_and(|chart| !chart.is_null()) => {
            "<p class=\"chart-fallback\" data-chart-fallback=\"true\">此成果基于旧版或语义不明的分析结果，已按保守策略只显示原始数据表。</p>".to_owned()
        }
        _ => String::new(),
    }
}

/// One fixed template. Data is escaped and the page has no script, no fetch and
/// no external reference; `<details>` provides the interactive disclosure.
fn render(template: &str, title: &str, data: &Value) -> Result<String> {
    if !TEMPLATES.contains(&template) {
        return Err(ApiError::validation("未知的成果模板"));
    }
    let columns = data["columns"].as_array().cloned().unwrap_or_default();
    let rows = data["rows"].as_array().cloned().unwrap_or_default();
    let chart = chart_html(data);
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
