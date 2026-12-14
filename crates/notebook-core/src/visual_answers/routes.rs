//! Scoped routes for visual originals, captures and answer history.
use super::{
    service::{self, Question},
    store::{self, Detail, Summary},
};
use crate::{ApiError, AppState, Result};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    routing::get,
};
use serde_json::Value;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/visual-answers", get(history))
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/visual-answers",
            get(source_history)
                .post(ask)
                .layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/visual-original",
            get(original),
        )
        .route(
            "/api/notebooks/{notebook_id}/visual-answers/{answer_id}",
            get(detail),
        )
        .route(
            "/api/notebooks/{notebook_id}/visual-answers/{answer_id}/evidence",
            get(evidence),
        )
}

async fn history(
    State(state): State<AppState>,
    Path(notebook): Path<String>,
) -> Result<Json<Vec<Summary>>> {
    Ok(Json(
        state
            .db_read(move |db| store::list_for_notebook(db, &notebook))
            .await?,
    ))
}

async fn source_history(
    State(state): State<AppState>,
    Path((notebook, source)): Path<(String, String)>,
) -> Result<Json<Vec<Summary>>> {
    Ok(Json(
        state
            .db_read(move |db| store::list(db, &notebook, Some(&source)))
            .await?,
    ))
}

async fn ask(
    State(state): State<AppState>,
    Path((notebook, source)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<crate::studio_jobs::Reply> {
    crate::studio_jobs::submit(
        state,
        notebook.clone(),
        "visual_answer",
        Some(source.clone()),
        value,
        move |state, payload, ticket| async move {
            let body: Question = serde_json::from_value(payload)
                .map_err(|_| ApiError::validation("图像问答的请求字段无效"))?;
            Ok(Json(service::ask(state, notebook, source, body, ticket).await?))
        },
    )
    .await
}

async fn original(
    State(state): State<AppState>,
    Path((notebook, source)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(service::original(state, notebook, source).await?))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook, answer)): Path<(String, String)>,
) -> Result<Json<Detail>> {
    Ok(Json(
        state
            .db_read(move |db| store::detail(db, &notebook, &answer))
            .await?,
    ))
}

async fn evidence(
    State(state): State<AppState>,
    Path((notebook, answer)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(service::evidence(state, notebook, answer).await?))
}
