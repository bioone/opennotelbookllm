//! Desktop HTTP entry points and export transport for Studio data tables.
use super::{
    cells::{Edit, NewTable, SourceRange, validate_edit_count},
    revisions::{self, CitationResolution, TableDetail, TableSummary},
    xlsx,
};
use crate::{ApiError, AppState, Result};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, patch, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::Deserialize;
use serde_json::{Value, json};

const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/data-tables",
            get(list_tables).post(create_table),
        )
        .route(
            "/api/notebooks/{notebook_id}/data-tables/{table_id}",
            get(current_detail),
        )
        .route(
            "/api/notebooks/{notebook_id}/data-tables/{table_id}/cells",
            patch(edit_cells),
        )
        .route(
            "/api/notebooks/{notebook_id}/data-tables/{table_id}/restore",
            post(restore_revision),
        )
        .route(
            "/api/notebooks/{notebook_id}/data-tables/{table_id}/revisions/{revision_id}",
            get(revision_detail),
        )
        .route(
            "/api/notebooks/{notebook_id}/data-tables/{table_id}/revisions/{revision_id}/cells/{row}/{column}/resolve",
            get(resolve_cell),
        )
        .route(
            "/api/notebooks/{notebook_id}/data-tables/{table_id}/revisions/{revision_id}/xlsx",
            get(export_xlsx),
        )
}

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("数据表请求字段无效"))
}

async fn list_tables(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Vec<TableSummary>>> {
    Ok(Json(
        state
            .db_read(move |db| revisions::checked_list(db, &notebook_id))
            .await?,
    ))
}

async fn current_detail(
    State(state): State<AppState>,
    Path((notebook_id, table_id)): Path<(String, String)>,
) -> Result<Json<TableDetail>> {
    read_detail(state, notebook_id, table_id, None).await
}

async fn revision_detail(
    State(state): State<AppState>,
    Path((notebook_id, table_id, revision_id)): Path<(String, String, String)>,
) -> Result<Json<TableDetail>> {
    read_detail(state, notebook_id, table_id, Some(revision_id)).await
}

async fn read_detail(
    state: AppState,
    notebook_id: String,
    table_id: String,
    revision_id: Option<String>,
) -> Result<Json<TableDetail>> {
    Ok(Json(
        state
            .db_read(move |db| {
                revisions::detail(db, &notebook_id, &table_id, revision_id.as_deref())
            })
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateBody {
    title: String,
    ranges: Vec<SourceRange>,
}

async fn create_table(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<TableDetail>> {
    let body: CreateBody = body_as(body)?;
    let table = NewTable::prepare(body.title, body.ranges)?;
    Ok(Json(
        state
            .db(move |db| revisions::create(db, &notebook_id, table))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditBody {
    base_revision_id: String,
    edits: Vec<Edit>,
}

async fn edit_cells(
    State(state): State<AppState>,
    Path((notebook_id, table_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<TableDetail>> {
    let body: EditBody = body_as(body)?;
    validate_edit_count(&body.edits)?;
    Ok(Json(
        state
            .db(move |db| {
                revisions::edit(
                    db,
                    &notebook_id,
                    &table_id,
                    &body.base_revision_id,
                    body.edits,
                )
            })
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RestoreBody {
    base_revision_id: String,
    revision_id: String,
}

async fn restore_revision(
    State(state): State<AppState>,
    Path((notebook_id, table_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<TableDetail>> {
    let body: RestoreBody = body_as(body)?;
    Ok(Json(
        state
            .db(move |db| {
                revisions::restore(
                    db,
                    &notebook_id,
                    &table_id,
                    &body.base_revision_id,
                    &body.revision_id,
                )
            })
            .await?,
    ))
}

async fn resolve_cell(
    State(state): State<AppState>,
    Path((notebook_id, table_id, revision_id, row, column)): Path<(
        String,
        String,
        String,
        usize,
        usize,
    )>,
) -> Result<Json<CitationResolution>> {
    Ok(Json(
        state
            .db_read(move |db| {
                revisions::resolve(db, &notebook_id, &table_id, &revision_id, row, column)
            })
            .await?,
    ))
}

async fn export_xlsx(
    State(state): State<AppState>,
    Path((notebook_id, table_id, revision_id)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    let (title, rows) = state
        .db_read(move |db| revisions::rows_for_export(db, &notebook_id, &table_id, &revision_id))
        .await?;
    let file_name: String = title
        .chars()
        .take(120)
        .map(|ch| {
            if ch.is_control() || "\\/:*?\"<>|".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let base64 =
        tokio::task::spawn_blocking(move || Ok::<_, ApiError>(BASE64.encode(xlsx::write(&rows)?)))
            .await
            .map_err(|_| ApiError::internal("数据表工作簿导出中断"))??;
    Ok(Json(
        json!({"file_name": format!("{file_name}.xlsx"), "mime_type": XLSX_MIME, "base64": base64}),
    ))
}
