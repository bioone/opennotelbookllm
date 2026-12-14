//! Registered, replayable analysis over one immutable data-table revision.
//!
//! There is no arbitrary code path: only the fixed operation set below runs,
//! every step and its input revision are saved, and a replay re-runs the same
//! steps against the same revision. Formula-looking cells (`=1+1`) are data and
//! are never evaluated.
use crate::{ApiError, AppState, Result, id, now, retrieval};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const MAX_STEPS: usize = 8;
const MAX_ROWS: usize = 200_000;
const MAX_GROUPS: usize = 5_000;
const MAX_CELL_CHARS: usize = 500;
const DEADLINE: Duration = Duration::from_millis(2_000);

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS data_table_analyses(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            table_id TEXT NOT NULL REFERENCES data_tables(id) ON DELETE CASCADE,
            revision_id TEXT NOT NULL,
            steps_json TEXT NOT NULL,
            result_json TEXT NOT NULL,
            input_digest TEXT NOT NULL,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_data_table_analyses_notebook ON data_table_analyses(notebook_id, created_at);",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/data-table-analyses",
            get(list).post(create),
        )
        .route("/api/data-table-analyses/{id}", get(detail))
        .route("/api/data-table-analyses/{id}/replay", post(replay))
}

fn grid(rows_json: &str) -> Result<Vec<Vec<String>>> {
    let rows: Vec<Vec<Value>> = serde_json::from_str(rows_json).map_err(|_| ApiError::internal("数据表版本无法读取"))?;
    if rows.len() > MAX_ROWS {
        return Err(ApiError::validation("数据表超过分析行数上限，请先缩小范围"));
    }
    Ok(rows
        .iter()
        .map(|row| {
            row.iter()
                .map(|cell| {
                    let text = cell["value"].as_str().unwrap_or_default().to_owned();
                    if text.chars().count() > MAX_CELL_CHARS {
                        return Err(ApiError::validation("单元格超过分析字符上限"));
                    }
                    Ok(text)
                })
                .collect::<Result<Vec<_>>>()
        })
        .collect::<Result<Vec<_>>>()?)
}

fn column_index(header: &[String], name: &str) -> Result<usize> {
    header
        .iter()
        .position(|column| column == name)
        .ok_or_else(|| ApiError::validation(format!("分析引用了不存在的列 {name}")))
}

fn cell<'a>(row: &'a [String], index: usize) -> &'a str {
    row.get(index).map(String::as_str).unwrap_or_default()
}

fn number(text: &str) -> Option<f64> {
    text.trim().parse::<f64>().ok()
}

fn compare(value: &str, operator: &str, target: &str) -> Result<bool> {
    Ok(match operator {
        "eq" => value == target,
        "neq" => value != target,
        "contains" => value.contains(target),
        "gt" => number(value).zip(number(target)).is_some_and(|(one, two)| one > two),
        "lt" => number(value).zip(number(target)).is_some_and(|(one, two)| one < two),
        _ => return Err(ApiError::validation("筛选操作符只能是 eq、neq、contains、gt 或 lt")),
    })
}

fn aggregate(rows: &[Vec<String>], index: usize, function: &str) -> Result<(Value, u64)> {
    let mut numbers = Vec::new();
    let mut skipped = 0u64;
    for row in rows {
        let text = cell(row, index);
        match number(text) {
            Some(value) => numbers.push(value),
            None if !text.is_empty() => skipped += 1,
            None => {}
        }
    }
    let value = match function {
        "count" => json!(rows.len() as u64),
        "sum" => json!(numbers.iter().sum::<f64>()),
        "mean" => {
            if numbers.is_empty() {
                Value::Null
            } else {
                json!(numbers.iter().sum::<f64>() / numbers.len() as f64)
            }
        }
        "min" => numbers.iter().copied().reduce(f64::min).map(|value| json!(value)).unwrap_or(Value::Null),
        "max" => numbers.iter().copied().reduce(f64::max).map(|value| json!(value)).unwrap_or(Value::Null),
        _ => return Err(ApiError::validation("聚合函数只能是 count、sum、mean、min 或 max")),
    };
    Ok((value, skipped))
}

fn value_key(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Number(number) => format!("{number:.6}"),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// Run the registered operations. Pure apart from the deadline: the same grid
/// and steps always produce the same numbers.
pub(crate) fn execute(rows: &[Vec<String>], steps: &[Value]) -> Result<Value> {
    if steps.is_empty() || steps.len() > MAX_STEPS {
        return Err(ApiError::validation("分析步骤需要在 1 到 8 步之间"));
    }
    let started = Instant::now();
    let header = rows.first().cloned().unwrap_or_default();
    let mut working: Vec<Vec<String>> = rows.iter().skip(1).cloned().collect();
    let mut grouped: Option<(String, Vec<(String, Vec<Vec<String>>)>)> = None;
    let mut grouped_index: Option<usize> = None;
    let mut aggregates: Option<Vec<Value>> = None;
    let mut aggregate_target: Option<String> = None;
    let mut chart: Option<Value> = None;
    let mut skipped_total = 0u64;

    for (position, step) in steps.iter().enumerate() {
        if started.elapsed() > DEADLINE {
            return Err(ApiError::validation("分析超时，请缩小数据范围或减少步骤"));
        }
        let op = step["op"].as_str().ok_or_else(|| ApiError::validation("分析步骤缺少 op"))?;
        match op {
            "filter" => {
                if position != 0 {
                    return Err(ApiError::validation("筛选必须是第一步"));
                }
                let column = step["column"].as_str().ok_or_else(|| ApiError::validation("筛选缺少 column"))?;
                let operator = step["operator"].as_str().unwrap_or("eq");
                let target = step["value"].as_str().unwrap_or_default();
                let index = column_index(&header, column)?;
                working.retain(|row| compare(cell(row, index), operator, target).unwrap_or(false));
            }
            "group_by" => {
                if grouped.is_some() {
                    return Err(ApiError::validation("一次分析只能分组一次"));
                }
                let column = step["column"].as_str().ok_or_else(|| ApiError::validation("分组缺少 column"))?;
                let index = column_index(&header, column)?;
                let mut groups: Vec<(String, Vec<Vec<String>>)> = Vec::new();
                for row in working.drain(..) {
                    if started.elapsed() > DEADLINE {
                        return Err(ApiError::validation("分析超时，请缩小数据范围或减少步骤"));
                    }
                    let key = cell(&row, index).to_owned();
                    match groups.iter_mut().find(|(existing, _)| *existing == key) {
                        Some((_, rows)) => rows.push(row),
                        None => {
                            if groups.len() >= MAX_GROUPS {
                                return Err(ApiError::validation("分组数量超过上限"));
                            }
                            groups.push((key, vec![row]));
                        }
                    }
                }
                grouped = Some((column.to_owned(), groups));
                grouped_index = Some(index);
            }
            "aggregate" => {
                let column = step["column"].as_str().ok_or_else(|| ApiError::validation("聚合缺少 column"))?;
                let function = step["function"].as_str().unwrap_or("count");
                let index = column_index(&header, column)?;
                aggregate_target = Some(column.to_owned());
                match &grouped {
                    Some((_, groups)) => {
                        let mut values = Vec::new();
                        for (_, group_rows) in groups {
                            let (value, skipped) = aggregate(group_rows, index, function)?;
                            skipped_total += skipped;
                            values.push(value);
                        }
                        aggregates = Some(values);
                    }
                    None => {
                        let (value, skipped) = aggregate(&working, index, function)?;
                        skipped_total += skipped;
                        aggregates = Some(vec![value]);
                    }
                }
            }
            "chart" => {
                let kind = step["kind"].as_str().unwrap_or("bar");
                if !matches!(kind, "bar" | "line") {
                    return Err(ApiError::validation("图表类型只能是 bar 或 line"));
                }
                let Some((column, groups)) = &grouped else {
                    return Err(ApiError::validation("图表需要先分组"));
                };
                let Some(values) = &aggregates else {
                    return Err(ApiError::validation("图表需要先聚合"));
                };
                chart = Some(json!({
                    "kind": kind,
                    "x": column,
                    "labels": groups.iter().map(|(key, _)| key.clone()).collect::<Vec<_>>(),
                    "values": values,
                }));
            }
            _ => return Err(ApiError::validation("不支持的分析操作，只允许注册的 filter、group_by、aggregate、chart")),
        }
    }

    let (columns, output) = match &grouped {
        Some((column, groups)) => (
            vec![column.clone(), "value".to_owned()],
            groups
                .iter()
                .enumerate()
                .map(|(index, (key, _))| {
                    vec![key.clone(), aggregates.as_ref().and_then(|values| values.get(index)).map(value_key).unwrap_or_default()]
                })
                .collect::<Vec<_>>(),
        ),
        None => match (&aggregate_target, &aggregates) {
            (Some(column), Some(values)) => (
                vec![column.clone(), "value".to_owned()],
                vec![vec![column.clone(), values.first().map(value_key).unwrap_or_default()]],
            ),
            _ => (
                header.clone(),
                working.into_iter().map(|row| row.into_iter().map(|value| value_key(&Value::String(value))).collect()).collect(),
            ),
        },
    };
    let mut result = json!({
        "columns": columns,
        "rows": output,
        "grouped": grouped.is_some(),
        "group_column_index": grouped_index,
    });
    if let Some(chart) = chart {
        result["chart"] = chart;
    }
    result["skipped_non_numeric"] = json!(skipped_total);
    Ok(result)
}

fn load_revision(db: &Connection, notebook_id: &str, table_id: &str, revision_id: Option<&str>) -> Result<(String, String)> {
    let revision = match revision_id {
        Some(revision_id) => db
            .query_row(
                "SELECT r.id, r.rows_json FROM data_table_revisions r JOIN data_tables t ON t.id=r.table_id
                 WHERE r.id=?1 AND r.table_id=?2 AND t.notebook_id=?3",
                params![revision_id, table_id, notebook_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?,
        None => db
            .query_row(
                "SELECT r.id, r.rows_json FROM data_tables t JOIN data_table_revisions r ON r.id=t.current_revision_id
                 WHERE t.id=?1 AND t.notebook_id=?2",
                params![table_id, notebook_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?,
    };
    revision.ok_or_else(|| ApiError::missing("数据表版本"))
}

async fn list(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        crate::store::notebook(db, &notebook_id)?;
        let mut stmt = db.prepare(
            "SELECT a.id,a.table_id,a.revision_id,a.input_digest,a.created_at,t.title
             FROM data_table_analyses a JOIN data_tables t ON t.id=a.table_id
             WHERE a.notebook_id=?1 ORDER BY a.created_at DESC,a.id",
        )?;
        Ok(json!(stmt
            .query_map([notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "table_id": row.get::<_, String>(1)?,
                    "revision_id": row.get::<_, String>(2)?,
                    "input_digest": row.get::<_, String>(3)?,
                    "created_at": row.get::<_, String>(4)?,
                    "title": row.get::<_, String>(5)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?))
    }).await?))
}

async fn create(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let table_id = crate::required(&body, "table_id", 100)?;
    let revision_id = body["revision_id"].as_str().map(str::to_owned);
    let steps = body["steps"].as_array().cloned().ok_or_else(|| ApiError::validation("缺少分析步骤 steps"))?;
    let saved = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let (revision_id, rows_json) = load_revision(&tx, &notebook_id, &table_id, revision_id.as_deref())?;
        let rows = grid(&rows_json)?;
        let result = execute(&rows, &steps)?;
        let input_digest = retrieval::hash(&rows_json);
        let analysis_id = id();
        tx.execute(
            "INSERT INTO data_table_analyses(id,notebook_id,table_id,revision_id,steps_json,result_json,input_digest,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![analysis_id, notebook_id, table_id, revision_id, serde_json::to_string(&steps)?, serde_json::to_string(&result)?, input_digest, now()],
        )?;
        tx.commit()?;
        Ok(json!({
            "id": analysis_id,
            "table_id": table_id,
            "revision_id": revision_id,
            "input_digest": input_digest,
            "steps": steps,
            "result": result,
        }))
    }).await?;
    Ok(Json(saved))
}

fn load_analysis(db: &Connection, notebook_id: &str, analysis_id: &str) -> Result<Value> {
    db.query_row(
        "SELECT id,notebook_id,table_id,revision_id,steps_json,result_json,input_digest,created_at
         FROM data_table_analyses WHERE id=?1 AND notebook_id=?2",
        params![analysis_id, notebook_id],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "notebook_id": row.get::<_, String>(1)?,
                "table_id": row.get::<_, String>(2)?,
                "revision_id": row.get::<_, String>(3)?,
                "steps": serde_json::from_str::<Value>(&row.get::<_, String>(4)?).unwrap_or(Value::Null),
                "result": serde_json::from_str::<Value>(&row.get::<_, String>(5)?).unwrap_or(Value::Null),
                "input_digest": row.get::<_, String>(6)?,
                "created_at": row.get::<_, String>(7)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("分析"))
}

async fn detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let notebook_id: Option<String> = db
            .query_row("SELECT notebook_id FROM data_table_analyses WHERE id=?1", [&id], |row| row.get(0))
            .optional()?;
        let notebook_id = notebook_id.ok_or_else(|| ApiError::missing("分析"))?;
        load_analysis(db, &notebook_id, &id)
    }).await?))
}

async fn replay(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let outcome = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored = {
            let notebook_id: Option<String> = tx
                .query_row("SELECT notebook_id FROM data_table_analyses WHERE id=?1", [&id], |row| row.get(0))
                .optional()?;
            let notebook_id = notebook_id.ok_or_else(|| ApiError::missing("分析"))?;
            load_analysis(&tx, &notebook_id, &id)?
        };
        let notebook_id = stored["notebook_id"].as_str().unwrap_or_default();
        let table_id = stored["table_id"].as_str().unwrap_or_default();
        let revision_id = stored["revision_id"].as_str().unwrap_or_default();
        let steps = stored["steps"].as_array().cloned().unwrap_or_default();
        let recorded_digest = stored["input_digest"].as_str().unwrap_or_default().to_owned();
        let (_, rows_json) = load_revision(&tx, notebook_id, table_id, Some(revision_id))
            .map_err(|_| crate::jobs::conflict("分析的输入版本已不可用，无法重放"))?;
        if retrieval::hash(&rows_json) != recorded_digest {
            return Err(crate::jobs::conflict("分析的输入数据已变化，不能按原版本重放"));
        }
        let rows = grid(&rows_json)?;
        let result = execute(&rows, &steps)?;
        let identical = result == stored["result"];
        if !identical {
            return Err(crate::jobs::conflict("重放结果与保存结果不一致"));
        }
        tx.commit()?;
        Ok(json!({
            "id": id,
            "revision_id": revision_id,
            "input_digest": recorded_digest,
            "identical": identical,
            "result": result,
        }))
    }).await?;
    Ok(Json(outcome))
}
