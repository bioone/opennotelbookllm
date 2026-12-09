//! Notebook-scoped cinematic authoring and media transport.
use super::{
    provider::ReferenceImage,
    service::{self, VisualInput},
    store::{self, Kind, Request, SceneEdit, Summary},
    storyboard,
};
use crate::{ApiError, AppState, Result};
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

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("电影式视频的请求字段无效"))
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}
fn title(value: &str) -> Result<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control)
    {
        return Err(ApiError::validation("电影式视频标题须为 1 至 200 个字符"));
    }
    Ok(trimmed)
}
fn revision(value: i64) -> Result<i64> {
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateBody {
    title: String,
    source_ids: Vec<String>,
    provider_id: Option<String>,
    prompt: Option<String>,
    language: Option<String>,
    scene_count: Option<usize>,
}

async fn create(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: CreateBody = body_as(value)?;
    let title = title(&body.title)?.to_owned();
    if body.source_ids.iter().any(|id| !valid_id(id))
        || body.provider_id.as_deref().is_some_and(|id| !valid_id(id))
    {
        return Err(ApiError::validation("所选资料或模型连接 ID 无效"));
    }
    let book = notebook.clone();
    state
        .db_read(move |db| store::ensure_capacity(db, &book))
        .await?;
    let generated = storyboard::prepare(
        &state,
        &notebook,
        &title,
        &body.source_ids,
        body.provider_id,
        body.prompt.as_deref(),
        body.language.as_deref(),
        body.scene_count,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::create(db, &notebook, &title, generated))
            .await?,
    ))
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

fn default_seconds() -> u32 {
    6
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GenerateBody {
    revision: i64,
    provider_id: String,
    #[serde(default = "default_seconds")]
    seconds: u32,
    reference_image: Option<ReferenceImage>,
}

async fn generate(
    State(state): State<AppState>,
    Path((notebook, project, scene)): Path<(String, String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: GenerateBody = body_as(value)?;
    let revision = revision(body.revision)?;
    if !valid_id(&body.provider_id) {
        return Err(ApiError::validation("镜头模型连接 ID 无效"));
    }
    if body.seconds != default_seconds() {
        return Err(ApiError::validation(
            "当前镜头模型只支持 6 秒，请调整时长后重试",
        ));
    }
    let request = Request {
        notebook,
        project,
        revision,
        kind: Kind::Generate,
        scene: Some(scene),
        model: None,
        seconds: Some(body.seconds),
    };
    Ok(Json(
        service::generate(
            state,
            request,
            VisualInput {
                provider_id: body.provider_id,
                reference: body.reference_image,
            },
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadBody {
    revision: i64,
    video_base64: String,
}

async fn upload(
    State(state): State<AppState>,
    Path((notebook, project, scene)): Path<(String, String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: UploadBody = body_as(value)?;
    let request = Request {
        notebook,
        project,
        revision: revision(body.revision)?,
        kind: Kind::Upload,
        scene: Some(scene),
        model: None,
        seconds: None,
    };
    Ok(Json(
        service::upload(state, request, body.video_base64).await?,
    ))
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderBody {
    revision: i64,
    speech_provider_id: Option<String>,
}
async fn render(
    State(state): State<AppState>,
    Path((notebook, project)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: RenderBody = body_as(value)?;
    let revision = revision(body.revision)?;
    if body
        .speech_provider_id
        .as_deref()
        .is_some_and(|id| !valid_id(id))
    {
        return Err(ApiError::validation("旁白模型连接 ID 无效"));
    }
    let request = Request {
        notebook,
        project,
        revision,
        kind: Kind::Render,
        scene: None,
        model: Some("tts-1".into()),
        seconds: None,
    };
    Ok(Json(
        service::render(state, request, body.speech_provider_id).await?,
    ))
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
