//! Notebook-scoped short video creation, editing, rendering and playback.
use super::{
    encode::Orientation,
    service,
    store::{self, EditScene, ShortDetail, ShortSummary},
    tasks,
};
use crate::{
    ApiError, AppState, Result,
    studio_jobs::{self, Reply},
};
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

pub(super) fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("短视频请求字段无效"))
}

pub(super) fn valid_id(id: &str) -> bool {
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

async fn create(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
    Json(value): Json<Value>,
) -> Result<Reply> {
    studio_jobs::submit(
        state,
        notebook.clone(),
        "short_video",
        None,
        value,
        move |state, value, task| tasks::create(state, notebook, value, task),
    )
    .await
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

async fn render(
    State(state): State<AppState>,
    Path((notebook, short_id)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Reply> {
    studio_jobs::submit(
        state,
        notebook.clone(),
        "short_video",
        Some(format!("render:{short_id}")),
        value,
        move |state, value, task| tasks::render(state, notebook, short_id, value, task),
    )
    .await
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
