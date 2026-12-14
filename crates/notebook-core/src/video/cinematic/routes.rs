//! Notebook-scoped cinematic authoring and media transport.
use super::{
    service,
    store::{self, SceneEdit, Summary},
    tasks,
};
use crate::{
    ApiError, AppState, Result,
    studio_jobs::{self, Reply},
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/cinematic-videos", get(list).post(create))
        .route("/api/notebooks/{notebook_id}/cinematic-videos/{id}", get(detail).patch(edit))
        .route(
            "/api/notebooks/{notebook_id}/cinematic-videos/{id}/scenes/{scene_id}/generate",
            post(generate).layer(DefaultBodyLimit::max(3 * 1024 * 1024)),
        )
        .route(
            "/api/notebooks/{notebook_id}/cinematic-videos/{id}/scenes/{scene_id}/upload",
            post(upload).layer(DefaultBodyLimit::max(22 * 1024 * 1024)),
        )
        .route(
            "/api/notebooks/{notebook_id}/cinematic-videos/{id}/scenes/{scene_id}/approve",
            post(approve),
        )
        .route(
            "/api/notebooks/{notebook_id}/cinematic-videos/{id}/scenes/{scene_id}/media",
            get(clip_media),
        )
        .route(
            "/api/notebooks/{notebook_id}/cinematic-videos/{id}/scenes/{scene_id}/citations/{label}/resolve",
            get(citation),
        )
        .route("/api/notebooks/{notebook_id}/cinematic-videos/{id}/render", post(render))
        .route("/api/notebooks/{notebook_id}/cinematic-videos/{id}/media", get(film_media))
        .route("/api/notebooks/{notebook_id}/cinematic-videos/{id}/cancel", post(cancel))
}

pub(super) fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("电影式视频的请求字段无效"))
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}
pub(super) fn title(value: &str) -> Result<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control)
    {
        return Err(ApiError::validation("电影式视频标题须为 1 至 200 个字符"));
    }
    Ok(trimmed)
}
pub(super) fn revision(value: i64) -> Result<i64> {
    if value < 1 {
        return Err(ApiError::validation("电影式视频修订编号无效"));
    }
    Ok(value)
}

async fn list(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
) -> Result<Json<Vec<Summary>>> {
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
        "cinematic_video",
        None,
        value,
        move |state, value, task| tasks::create(state, notebook, value, task),
    )
    .await
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook, project)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook, &project))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditBody {
    revision: i64,
    title: String,
    scenes: Vec<SceneEdit>,
}

async fn edit(
    State(state): State<AppState>,
    Path((notebook, project)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: EditBody = body_as(value)?;
    let (revision, title) = (revision(body.revision)?, title(&body.title)?.to_owned());
    Ok(Json(
        state
            .db(move |db| store::edit(db, &notebook, &project, revision, title, body.scenes))
            .await?,
    ))
}

async fn generate(
    State(state): State<AppState>,
    Path((notebook, project, scene)): Path<(String, String, String)>,
    Json(value): Json<Value>,
) -> Result<Reply> {
    studio_jobs::submit(
        state,
        notebook.clone(),
        "cinematic_video",
        Some(format!("generate:{project}:{scene}")),
        value,
        move |state, value, task| tasks::generate(state, notebook, project, scene, value, task),
    )
    .await
}

async fn upload(
    State(state): State<AppState>,
    Path((notebook, project, scene)): Path<(String, String, String)>,
    Json(value): Json<Value>,
) -> Result<Reply> {
    studio_jobs::submit(
        state,
        notebook.clone(),
        "cinematic_video",
        Some(format!("upload:{project}:{scene}")),
        value,
        move |state, value, task| tasks::upload(state, notebook, project, scene, value, task),
    )
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApproveBody {
    revision: i64,
    clip_id: String,
    approved: Option<bool>,
}
async fn approve(
    State(state): State<AppState>,
    Path((notebook, project, scene)): Path<(String, String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: ApproveBody = body_as(value)?;
    let revision = revision(body.revision)?;
    if !super::valid_media_id(&body.clip_id) {
        return Err(ApiError::validation("分镜镜头标识无效"));
    }
    Ok(Json(
        service::approve(
            state,
            notebook,
            project,
            scene,
            revision,
            body.clip_id,
            body.approved.unwrap_or(true),
        )
        .await?,
    ))
}

async fn clip_media(
    State(state): State<AppState>,
    Path((notebook, project, scene)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        service::media(state, notebook, project, Some(scene)).await?,
    ))
}

async fn citation(
    State(state): State<AppState>,
    Path((notebook, project, scene, label)): Path<(String, String, String, u64)>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                store::resolve_citation(db, &assets, &notebook, &project, &scene, label)
            })
            .await?,
    ))
}

async fn render(
    State(state): State<AppState>,
    Path((notebook, project)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Reply> {
    studio_jobs::submit(
        state,
        notebook.clone(),
        "cinematic_video",
        Some(format!("render:{project}")),
        value,
        move |state, value, task| tasks::render(state, notebook, project, value, task),
    )
    .await
}

async fn film_media(
    State(state): State<AppState>,
    Path((notebook, project)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(service::media(state, notebook, project, None).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelBody {
    revision: i64,
}
async fn cancel(
    State(state): State<AppState>,
    Path((notebook, project)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: CancelBody = body_as(value)?;
    let revision = revision(body.revision)?;
    let detail = state
        .db(move |db| store::cancel(db, &notebook, &project, revision))
        .await?;
    state.job_cancellations.send_modify(|_| {});
    Ok(Json(detail))
}
