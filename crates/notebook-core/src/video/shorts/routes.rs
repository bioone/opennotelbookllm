//! Notebook-scoped short video creation, editing, rendering and playback.
use super::{
    encode::Orientation,
    generation, service,
    store::{self, EditScene, ShortDetail, ShortSummary},
};
use crate::{ApiError, AppState, Result};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/short-videos",
            get(list).post(create),
        )
        .route(
            "/api/notebooks/{notebook_id}/short-videos/{id}",
            get(detail).patch(edit),
        )
        .route(
            "/api/notebooks/{notebook_id}/short-videos/{id}/render",
            post(render),
        )
        .route(
            "/api/notebooks/{notebook_id}/short-videos/{id}/media",
            get(media),
        )
        .route(
            "/api/notebooks/{notebook_id}/short-videos/{id}/scenes/{scene_id}/citations/{label}/resolve",
            get(resolve_citation),
        )
}

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("短视频请求字段无效"))
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}

async fn list(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
) -> Result<Json<Vec<ShortSummary>>> {
    Ok(Json(
        state
            .db_read(move |db| store::checked_list(db, &notebook))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateBody {
    title: String,
    source_ids: Vec<String>,
    prompt: Option<String>,
    orientation: Orientation,
    provider_id: Option<String>,
    scene_count: Option<usize>,
    slide_deck_id: Option<String>,
    #[serde(default)]
    slide_page_ids: Vec<String>,
}

async fn create(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
    Json(value): Json<Value>,
) -> Result<Json<ShortDetail>> {
    let body: CreateBody = body_as(value)?;
    let title = body.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 200 || title.contains('\0') {
        return Err(ApiError::validation("短视频标题须为 1 至 200 个字符"));
    }
    if body
        .prompt
        .as_deref()
        .is_some_and(|text| text.chars().count() > 2_000 || text.contains('\0'))
    {
        return Err(ApiError::validation("短视频重点不能超过 2000 个字符"));
    }
    if body
        .source_ids
        .iter()
        .chain(&body.slide_page_ids)
        .any(|id| !valid_id(id))
        || body.provider_id.as_deref().is_some_and(|id| !valid_id(id))
        || body
            .slide_deck_id
            .as_deref()
            .is_some_and(|id| !valid_id(id))
    {
        return Err(ApiError::validation("所选资料、幻灯片或模型连接 ID 无效"));
    }
    let book = notebook.clone();
    state
        .db_read(move |db| store::ensure_capacity(db, &book))
        .await?;
    let generated = generation::prepare(
        &state,
        &notebook,
        &title,
        body.prompt.as_deref(),
        &body.source_ids,
        body.provider_id,
        body.scene_count,
        body.slide_deck_id.as_deref(),
        &body.slide_page_ids,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::create(db, &notebook, &title, body.orientation, generated))
            .await?,
    ))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook, short_id)): Path<(String, String)>,
) -> Result<Json<ShortDetail>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook, &short_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditBody {
    revision: i64,
    orientation: Orientation,
    scenes: Vec<EditScene>,
}

async fn edit(
    State(state): State<AppState>,
    Path((notebook, short_id)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<ShortDetail>> {
    let body: EditBody = body_as(value)?;
    if body.revision < 1 {
        return Err(ApiError::validation("短片修订编号无效"));
    }
    Ok(Json(
        state
            .db(move |db| {
                store::edit(
                    db,
                    &notebook,
                    &short_id,
                    body.revision,
                    body.orientation,
                    body.scenes,
                )
            })
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderBody {
    revision: i64,
}

async fn render(
    State(state): State<AppState>,
    Path((notebook, short_id)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<ShortDetail>> {
    let body: RenderBody = body_as(value)?;
    if body.revision < 1 {
        return Err(ApiError::validation("短片修订编号无效"));
    }
    Ok(Json(
        service::render(state, notebook, short_id, body.revision).await?,
    ))
}

async fn media(
    State(state): State<AppState>,
    Path((notebook, short_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(service::media(state, notebook, short_id).await?))
}

async fn resolve_citation(
    State(state): State<AppState>,
    Path((notebook, short_id, scene_id, label)): Path<(String, String, String, u64)>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                store::resolve_citation(db, &assets, &notebook, &short_id, &scene_id, label)
            })
            .await?,
    ))
}
