//! Desktop HTTP routes for chapter definitions and progress.
use super::{
    generation,
    model::ActivityKind,
    store::{self, Change, MAX_OVERVIEW_TITLE_CHARS, OverviewDetail, OverviewSummary},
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
            "/api/notebooks/{notebook_id}/learning-overviews",
            get(list).post(create),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-overviews/{overview_id}",
            get(detail),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-overviews/{overview_id}/progress",
            patch(update_progress),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-overviews/{overview_id}/chapters/{chapter_id}/citations/{label}/resolve",
            get(resolve_citation),
        )
}

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("学习概览的请求字段无效"))
}

async fn list(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Vec<OverviewSummary>>> {
    Ok(Json(
        state
            .db_read(move |db| store::checked_list(db, &notebook_id))
            .await?,
    ))
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateBody {
    title: String,
    focus: Option<String>,
    source_ids: Vec<String>,
    provider_id: Option<String>,
    chapter_count: Option<usize>,
}

async fn create(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(value): Json<Value>,
) -> Result<studio_jobs::Reply> {
    studio_jobs::submit(
        state,
        notebook_id.clone(),
        "learning_overview",
        None,
        value,
        move |state, payload, ticket| create_for_job(state, notebook_id, payload, ticket),
    )
    .await
}

async fn create_for_job(
    state: AppState,
    notebook_id: String,
    value: Value,
    ticket: studio_jobs::Ticket,
) -> Result<Json<OverviewDetail>> {
    let body: CreateBody = body_as(value)?;
    let title = body.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > MAX_OVERVIEW_TITLE_CHARS || title.contains('\0')
    {
        return Err(ApiError::validation("学习概览标题须为 1 至 200 个字符"));
    }
    if body
        .focus
        .as_deref()
        .is_some_and(|text| text.chars().count() > 2000 || text.contains('\0'))
    {
        return Err(ApiError::validation("学习重点不能超过 2000 个字符"));
    }
    if body.source_ids.iter().any(|id| !valid_id(id))
        || body.provider_id.as_deref().is_some_and(|id| !valid_id(id))
    {
        return Err(ApiError::validation("所选资料或模型连接 ID 无效"));
    }
    let book = notebook_id.clone();
    state
        .db_read(move |db| store::ensure_capacity(db, &book))
        .await?;
    let generated = generation::prepare(
        &state,
        &notebook_id,
        &title,
        body.focus.as_deref(),
        &body.source_ids,
        body.provider_id,
        body.chapter_count,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::publish(db, &notebook_id, &title, generated, &ticket))
            .await?,
    ))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook_id, overview_id)): Path<(String, String)>,
) -> Result<Json<OverviewDetail>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook_id, &overview_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Visit,
    Complete,
    Attach,
    Detach,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgressBody {
    base_version: i64,
    chapter_id: String,
    action: Action,
    completed: Option<bool>,
    kind: Option<ActivityKind>,
    artifact_id: Option<String>,
}

async fn update_progress(
    State(state): State<AppState>,
    Path((notebook_id, overview_id)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<OverviewDetail>> {
    let body: ProgressBody = body_as(value)?;
    if body.base_version < 1 || !valid_id(&body.chapter_id) {
        return Err(ApiError::validation("基础进度版本或章节 ID 无效"));
    }
    let change = match (body.action, body.completed, body.kind, body.artifact_id) {
        (Action::Visit, None, None, None) => Change::Visit,
        (Action::Complete, Some(completed), None, None) => Change::Complete(completed),
        (Action::Attach, None, Some(kind), Some(id)) if valid_id(&id) => Change::Attach(kind, id),
        (Action::Detach, None, Some(kind), None) => Change::Detach(kind),
        _ => return Err(ApiError::validation("更新操作与所附的章节进度字段不匹配")),
    };
    Ok(Json(
        state
            .db(move |db| {
                store::update(
                    db,
                    &notebook_id,
                    &overview_id,
                    &body.chapter_id,
                    body.base_version,
                    change,
                )
            })
            .await?,
    ))
}

async fn resolve_citation(
    State(state): State<AppState>,
    Path((notebook_id, overview_id, chapter_id, label)): Path<(String, String, String, u64)>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                store::resolve_citation(db, &assets, &notebook_id, &overview_id, &chapter_id, label)
            })
            .await?,
    ))
}
