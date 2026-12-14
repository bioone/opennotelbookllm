//! Notebook-scoped infographic creation, editing and source checks.
use super::{
    generation,
    model::{Detail, Orientation, Settings, Style},
    store::{self, CardEdit, GraphicDetail, GraphicSummary, MAX_LANGUAGE_CHARS, MAX_TITLE_CHARS},
};
use crate::{ApiError, AppState, Result, studio_jobs};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/infographics", get(list).post(create))
        .route("/api/notebooks/{notebook_id}/infographics/{graphic_id}", get(detail).patch(edit))
        .route(
            "/api/notebooks/{notebook_id}/infographics/{graphic_id}/cards/{card_id}/citations/{label}/resolve",
            get(resolve_citation),
        )
}

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("信息图请求字段无效"))
}

fn title(value: String) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_TITLE_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(ApiError::validation("信息图标题须为 1 至 200 个字符"));
    }
    Ok(trimmed.to_owned())
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}

async fn list(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
) -> Result<Json<Vec<GraphicSummary>>> {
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
    orientation: Orientation,
    detail: Detail,
    style: Style,
    language: Option<String>,
}

async fn create(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
    Json(value): Json<Value>,
) -> Result<studio_jobs::Reply> {
    studio_jobs::submit(
        state,
        notebook.clone(),
        "infographic",
        None,
        value,
        move |state, payload, ticket| create_for_job(state, notebook, payload, ticket),
    )
    .await
}

async fn create_for_job(
    state: AppState,
    notebook: String,
    value: Value,
    ticket: studio_jobs::Ticket,
) -> Result<Json<GraphicDetail>> {
    let body: CreateBody = body_as(value)?;
    let title = title(body.title)?;
    if body.source_ids.iter().any(|id| !valid_id(id))
        || body.provider_id.as_deref().is_some_and(|id| !valid_id(id))
    {
        return Err(ApiError::validation("所选资料或模型连接 ID 无效"));
    }
    let language = body
        .language
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if language.as_deref().is_some_and(|value| {
        value.chars().count() > MAX_LANGUAGE_CHARS || value.chars().any(char::is_control)
    }) {
        return Err(ApiError::validation("信息图语言须为不超过 80 个字符的文字"));
    }
    let settings = Settings {
        orientation: body.orientation,
        detail: body.detail,
        style: body.style,
        language,
        prompt: body.prompt,
    };
    let book = notebook.clone();
    state
        .db_read(move |db| store::ensure_capacity(db, &book))
        .await?;
    let generated = generation::prepare(
        &state,
        &notebook,
        &title,
        &body.source_ids,
        body.provider_id,
        &settings,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::create(db, &notebook, title, settings, generated, &ticket))
            .await?,
    ))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook, graphic_id)): Path<(String, String)>,
) -> Result<Json<GraphicDetail>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook, &graphic_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditBody {
    revision: i64,
    title: String,
    orientation: Orientation,
    style: Style,
    cards: Vec<CardEdit>,
}

async fn edit(
    State(state): State<AppState>,
    Path((notebook, graphic_id)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<GraphicDetail>> {
    let body: EditBody = body_as(value)?;
    if body.revision < 1 {
        return Err(ApiError::validation("信息图修订编号无效"));
    }
    let title = title(body.title)?;
    Ok(Json(
        state
            .db(move |db| {
                store::edit(
                    db,
                    &notebook,
                    &graphic_id,
                    body.revision,
                    title,
                    body.orientation,
                    body.style,
                    body.cards,
                )
            })
            .await?,
    ))
}

async fn resolve_citation(
    State(state): State<AppState>,
    Path((notebook, graphic_id, card_id, label)): Path<(String, String, String, u64)>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                store::resolve_citation(db, &assets, &notebook, &graphic_id, &card_id, label)
            })
            .await?,
    ))
}
