use super::routes::{body_as, valid_id};
use super::{
    encode::Orientation,
    generation, service,
    store::{self, ShortDetail},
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
    prompt: Option<String>,
    orientation: Orientation,
    provider_id: Option<String>,
    scene_count: Option<usize>,
    slide_deck_id: Option<String>,
    #[serde(default)]
    slide_page_ids: Vec<String>,
}

pub(super) async fn create(
    state: AppState,
    notebook: String,
    value: Value,
    task: Ticket,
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
    crate::video::tasks::check(&state, &task).await?;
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
            .db(move |db| store::create(db, &notebook, &title, body.orientation, generated, &task))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderBody {
    revision: i64,
}

pub(super) async fn render(
    state: AppState,
    notebook: String,
    short_id: String,
    value: Value,
    task: Ticket,
) -> Result<Json<ShortDetail>> {
    let body: RenderBody = body_as(value)?;
    if body.revision < 1 {
        return Err(ApiError::validation("短片修订编号无效"));
    }
    Ok(Json(
        service::render(state, notebook, short_id, body.revision, task).await?,
    ))
}
