//! Notebook-scoped desktop HTTP entry points for mind maps.
use super::{
    generation,
    store::{self, MAX_MAP_TITLE_CHARS, MapDetail, MapSummary},
    tree::MAX_NODE_TITLE_CHARS,
};
use crate::{ApiError, AppState, Result, studio_jobs};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, patch},
};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/mind-maps",
            get(list).post(create),
        )
        .route("/api/notebooks/{notebook_id}/mind-maps/{map_id}", get(detail))
        .route(
            "/api/notebooks/{notebook_id}/mind-maps/{map_id}/nodes/{node_id}",
            patch(rename_node),
        )
        .route(
            "/api/notebooks/{notebook_id}/mind-maps/{map_id}/nodes/{node_id}/citations/{label}/resolve",
            get(resolve_citation),
        )
}

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("思维导图的请求字段无效"))
}

async fn list(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Vec<MapSummary>>> {
    Ok(Json(
        state
            .db_read(move |db| store::checked_list(db, &notebook_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateBody {
    title: String,
    source_ids: Vec<String>,
    provider_id: Option<String>,
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}

async fn create(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<studio_jobs::Reply> {
    studio_jobs::submit(
        state,
        notebook_id.clone(),
        "mind_map",
        None,
        body,
        move |state, payload, ticket| create_for_job(state, notebook_id, payload, ticket),
    )
    .await
}

async fn create_for_job(
    state: AppState,
    notebook_id: String,
    body: Value,
    ticket: studio_jobs::Ticket,
) -> Result<Json<MapDetail>> {
    let body: CreateBody = body_as(body)?;
    let title = body.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > MAX_MAP_TITLE_CHARS || title.contains('\0') {
        return Err(ApiError::validation("思维导图标题须为 1 至 200 个字符"));
    }
    if body.source_ids.iter().any(|id| !valid_id(id)) {
        return Err(ApiError::validation("所选资料 ID 无效"));
    }
    if body.provider_id.as_deref().is_some_and(|id| !valid_id(id)) {
        return Err(ApiError::validation("模型连接 ID 无效"));
    }
    let book = notebook_id.clone();
    state
        .db_read(move |db| store::ensure_capacity(db, &book))
        .await?;
    let generated = generation::prepare(
        &state,
        &notebook_id,
        &title,
        &body.source_ids,
        body.provider_id,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::publish(db, &notebook_id, title, generated, &ticket))
            .await?,
    ))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook_id, map_id)): Path<(String, String)>,
) -> Result<Json<MapDetail>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook_id, &map_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditBody {
    base_revision: i64,
    title: String,
}

async fn rename_node(
    State(state): State<AppState>,
    Path((notebook_id, map_id, node_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<MapDetail>> {
    let body: EditBody = body_as(body)?;
    let title = body.title.trim().to_owned();
    if body.base_revision < 1
        || title.is_empty()
        || title.chars().count() > MAX_NODE_TITLE_CHARS
        || title.contains('\0')
    {
        return Err(ApiError::validation("节点标题和基础修订编号无效"));
    }
    Ok(Json(
        state
            .db(move |db| {
                store::rename_node(
                    db,
                    &notebook_id,
                    &map_id,
                    &node_id,
                    body.base_revision,
                    title,
                )
            })
            .await?,
    ))
}

async fn resolve_citation(
    State(state): State<AppState>,
    Path((notebook_id, map_id, node_id, label)): Path<(String, String, String, u64)>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                store::resolve_citation(db, &assets, &notebook_id, &map_id, &node_id, label)
            })
            .await?,
    ))
}
