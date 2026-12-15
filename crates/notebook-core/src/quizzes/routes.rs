//! Desktop HTTP entry points. Private question definitions never enter a response.
use super::{
    generation,
    model::{Answer, Kind},
    store::{self, AttemptDetail, MAX_QUIZ_TITLE_CHARS, QuizDetail, QuizSummary, SaveMode},
    wrong,
};
use crate::{ApiError, AppState, Result, studio_jobs};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post, put},
};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/quizzes", get(list).post(create))
        .route("/api/notebooks/{notebook_id}/quizzes/{quiz_id}", get(detail))
        .route("/api/notebooks/{notebook_id}/quizzes/{quiz_id}/regenerate", post(regenerate))
        .route("/api/notebooks/{notebook_id}/quizzes/{quiz_id}/attempts", post(start_attempt))
        .route(
            "/api/notebooks/{notebook_id}/wrong-answers",
            get(wrong_answers),
        )
        .route(
            "/api/notebooks/{notebook_id}/wrong-answers/{attempt_id}/questions/{question_id}/note",
            put(save_wrong_note),
        )
        .route(
            "/api/notebooks/{notebook_id}/quizzes/{quiz_id}/attempts/{attempt_id}",
            get(attempt_detail).patch(save_draft),
        )
        .route(
            "/api/notebooks/{notebook_id}/quizzes/{quiz_id}/attempts/{attempt_id}/submit",
            post(submit),
        )
        .route(
            "/api/notebooks/{notebook_id}/quizzes/{quiz_id}/attempts/{attempt_id}/help",
            post(record_help),
        )
        .route(
            "/api/notebooks/{notebook_id}/quizzes/{quiz_id}/attempts/{attempt_id}/questions/{question_id}/citations/{label}/resolve",
            get(resolve_citation),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HelpBody {
    question_id: String,
    kind: String,
}

/// Record that a hint or the answer was revealed for one question of one
/// attempt. Evidence binding later trusts only these server-side records, never
/// client state.
async fn record_help(
    State(state): State<AppState>,
    Path((notebook_id, quiz_id, attempt_id)): Path<(String, String, String)>,
    Json(body): Json<HelpBody>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db(move |db| {
                store::record_help(
                    db,
                    &notebook_id,
                    &quiz_id,
                    &attempt_id,
                    &body.question_id,
                    &body.kind,
                )
            })
            .await?,
    ))
}

fn body_as<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| ApiError::validation("测验的请求字段无效"))
}

async fn list(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Vec<QuizSummary>>> {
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
    focus: Option<String>,
    source_ids: Vec<String>,
    provider_id: Option<String>,
    kinds: Vec<Kind>,
    question_count: Option<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegenerateBody {
    base_revision: i64,
    focus: Option<String>,
    source_ids: Vec<String>,
    provider_id: Option<String>,
    kinds: Vec<Kind>,
    question_count: Option<usize>,
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 100 && !id.contains('\0')
}

fn validate_ids(source_ids: &[String], provider_id: Option<&str>) -> Result<()> {
    if source_ids.iter().any(|id| !valid_id(id)) {
        return Err(ApiError::validation("所选资料 ID 无效"));
    }
    if provider_id.is_some_and(|id| !valid_id(id)) {
        return Err(ApiError::validation("模型连接 ID 无效"));
    }
    Ok(())
}

async fn create(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<studio_jobs::Reply> {
    studio_jobs::submit(
        state,
        notebook_id.clone(),
        "quiz",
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
) -> Result<Json<QuizDetail>> {
    let body: CreateBody = body_as(body)?;
    let title = body.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > MAX_QUIZ_TITLE_CHARS || title.contains('\0') {
        return Err(ApiError::validation("测验标题须为 1 至 200 个字符"));
    }
    validate_ids(&body.source_ids, body.provider_id.as_deref())?;
    let book = notebook_id.clone();
    state
        .db_read(move |db| store::ensure_capacity(db, &book))
        .await?;
    let generated = generation::prepare(
        &state,
        &notebook_id,
        (&title, body.focus.as_deref()),
        &body.source_ids,
        body.provider_id,
        body.kinds,
        body.question_count,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::create(db, &notebook_id, &title, generated, &ticket))
            .await?,
    ))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook_id, quiz_id)): Path<(String, String)>,
) -> Result<Json<QuizDetail>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook_id, &quiz_id))
            .await?,
    ))
}

async fn regenerate(
    State(state): State<AppState>,
    Path((notebook_id, quiz_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<studio_jobs::Reply> {
    studio_jobs::submit(
        state,
        notebook_id.clone(),
        "quiz",
        Some(quiz_id.clone()),
        body,
        move |state, payload, ticket| {
            regenerate_for_job(state, notebook_id, quiz_id, payload, ticket)
        },
    )
    .await
}

async fn regenerate_for_job(
    state: AppState,
    notebook_id: String,
    quiz_id: String,
    body: Value,
    ticket: studio_jobs::Ticket,
) -> Result<Json<QuizDetail>> {
    let body: RegenerateBody = body_as(body)?;
    if body.base_revision < 1 {
        return Err(ApiError::validation("基础测验修订编号无效"));
    }
    validate_ids(&body.source_ids, body.provider_id.as_deref())?;
    let (book, quiz, base) = (notebook_id.clone(), quiz_id.clone(), body.base_revision);
    let title = state
        .db_read(move |db| Ok(store::regeneration_base(db, &book, &quiz, base)?.title))
        .await?;
    let generated = generation::prepare(
        &state,
        &notebook_id,
        (&title, body.focus.as_deref()),
        &body.source_ids,
        body.provider_id,
        body.kinds,
        body.question_count,
    )
    .await?;
    Ok(Json(
        state
            .db(move |db| store::regenerate(db, &notebook_id, &quiz_id, base, generated, &ticket))
            .await?,
    ))
}

async fn start_attempt(
    State(state): State<AppState>,
    Path((notebook_id, quiz_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> Result<Json<AttemptDetail>> {
    let body: StartBody = match body {
        Some(Json(value)) => body_as(value)?,
        // The original route had no body; a client that sends none still starts
        // an ordinary attempt.
        None => StartBody::default(),
    };
    let practice = body
        .re_practice
        .map(|practice| (practice.attempt_id, practice.question_ids));
    Ok(Json(
        state
            .db(move |db| store::start_attempt(db, &notebook_id, &quiz_id, practice))
            .await?,
    ))
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct StartBody {
    #[serde(default)]
    re_practice: Option<RePracticeBody>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RePracticeBody {
    attempt_id: String,
    question_ids: Vec<String>,
}

async fn wrong_answers(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| wrong::list(db, &notebook_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoteBody {
    note: String,
}

async fn save_wrong_note(
    State(state): State<AppState>,
    Path((notebook_id, attempt_id, question_id)): Path<(String, String, String)>,
    Json(value): Json<Value>,
) -> Result<Json<Value>> {
    let body: NoteBody = body_as(value)?;
    Ok(Json(
        state
            .db(move |db| {
                wrong::write_note(
                    db,
                    &notebook_id,
                    &attempt_id,
                    &question_id,
                    &body.note,
                )
            })
            .await?,
    ))
}

async fn attempt_detail(
    State(state): State<AppState>,
    Path((notebook_id, quiz_id, attempt_id)): Path<(String, String, String)>,
) -> Result<Json<AttemptDetail>> {
    Ok(Json(
        state
            .db_read(move |db| store::attempt_detail(db, &notebook_id, &quiz_id, &attempt_id))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveBody {
    base_version: i64,
    answers: Vec<Answer>,
}

async fn save_draft(
    State(state): State<AppState>,
    Path(ids): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<AttemptDetail>> {
    save_answers(state, ids, body, SaveMode::Draft).await
}

async fn submit(
    State(state): State<AppState>,
    Path(ids): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<AttemptDetail>> {
    save_answers(state, ids, body, SaveMode::Submit).await
}

async fn save_answers(
    state: AppState,
    (notebook_id, quiz_id, attempt_id): (String, String, String),
    value: Value,
    mode: SaveMode,
) -> Result<Json<AttemptDetail>> {
    let body: SaveBody = body_as(value)?;
    if body.base_version < 1 {
        return Err(ApiError::validation("基础作答版本无效"));
    }
    Ok(Json(
        state
            .db(move |db| {
                store::save_answers(
                    db,
                    &notebook_id,
                    &quiz_id,
                    &attempt_id,
                    body.base_version,
                    body.answers,
                    mode,
                )
            })
            .await?,
    ))
}

async fn resolve_citation(
    State(state): State<AppState>,
    Path((notebook_id, quiz_id, attempt_id, question_id, label)): Path<(
        String,
        String,
        String,
        String,
        u64,
    )>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                store::resolve_citation(
                    db,
                    &assets,
                    &notebook_id,
                    &quiz_id,
                    &attempt_id,
                    &question_id,
                    label,
                )
            })
            .await?,
    ))
}
