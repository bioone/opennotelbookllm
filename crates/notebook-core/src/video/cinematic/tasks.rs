use super::routes::{body_as, revision, title, valid_id};
use super::{
    provider::ReferenceImage,
    service::{self, VisualInput},
    store::{self, Kind, Request},
    storyboard,
};
use crate::{ApiError, AppState, Result, studio_jobs::Ticket};
use axum::Json;
use serde::Deserialize;
use serde_json::Value;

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

pub(super) async fn create(
    state: AppState,
    notebook: String,
    value: Value,
    task: Ticket,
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
    crate::video::tasks::check(&state, &task).await?;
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
            .db(move |db| store::create(db, &notebook, &title, generated, &task))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderBody {
    revision: i64,
    speech_provider_id: Option<String>,
}
pub(super) async fn render(
    state: AppState,
    notebook: String,
    project: String,
    value: Value,
    task: Ticket,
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
        task,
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

pub(super) async fn generate(
    state: AppState,
    notebook: String,
    project: String,
    scene: String,
    value: Value,
    task: Ticket,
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
        task,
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

pub(super) async fn upload(
    state: AppState,
    notebook: String,
    project: String,
    scene: String,
    value: Value,
    task: Ticket,
) -> Result<Json<Value>> {
    let body: UploadBody = body_as(value)?;
    let request = Request {
        task,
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
