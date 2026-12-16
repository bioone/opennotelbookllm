// Integration entry point for the R4 Phase A/C personalization increments.
//
// The submodules hold the pieces that are not about the HTTP routes: the
// per-notebook memory lease (epoch, entry revisions and the history floor that
// bounds session replay), the deterministic packing of entries into the output
// budget, the R4-T11 profile/revocation bookkeeping and the R4-T16 per-concept
// reading depth. Both documents live in the already-installed `app_settings`
// store: no migration, no schema change.
//
// R4-T11 adds `repo` (scope, signals, item states, dependency edges, the
// revocation ledger and the restore generation) and `revoke` (the single
// injection guard every send entry point goes through). R4-T16 adds `reader`
// (article-scoped depth choices, the preview of what a choice changes, the
// reversible deep/brief direction and the ignored behavioral signals).
// R4-T18 adds `style` (per-genre rules derived from explicit edit intents,
// the reviewable rule surface and the blind control/style comparison).
// R4-T20 adds `nudge` (the off-by-default suggestion document, value vs
// interruption scoring, durable dismiss/snooze, the counters and the local
// weekly review). The suggestion HTTP handlers live in
// `learning::projection` because the learning basis is private to that module;
// everything this module owns is the store and its policy.
pub(crate) mod authorship;
pub(crate) mod diff;
pub(crate) mod lease;
pub(crate) mod packing;
pub(crate) mod nudge;
pub(crate) mod reader;
pub(crate) mod repo;
pub(crate) mod revoke;
pub(crate) mod style;
pub(crate) mod style_jobs;
pub(crate) mod style_review;

use crate::{AppState, Result, store};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post},
};
use rusqlite::TransactionBehavior;
use serde::Deserialize;
use serde_json::{Value, json};

/// Sealing a workspace that was just unpacked from a backup archive is part of
/// the personalization contract, not of the backup format: it is what stops an
/// old archive from resurrecting an item the user revoked after that backup.
pub(crate) use crate::memory::seal_after_restore;

/// R4-T16 routes. They are registered from `api.rs` by the integrator, the
/// same way the article routes are registered from `artifacts.rs`; keeping the
/// handler and its domain module together is what lets the route-parity check
/// see a new route as a deliberate decision.
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/context-preview",
            post(context_preview),
        )
        .route(
            "/api/notebooks/{notebook_id}/reading-depth",
            get(reading_depth)
                .post(apply_reading_depth)
                .delete(reset_reading_depth),
        )
        // R4-T18: the genre-style surface. The handlers live in `style.rs` so
        // the route-parity check sees a deliberate decision for each one.
        .route(
            "/api/notebooks/{notebook_id}/style-rules",
            get(style::list_rules),
        )
        .route(
            "/api/notebooks/{notebook_id}/style-genre",
            post(style::assign_genre),
        )
        .route(
            "/api/notebooks/{notebook_id}/style-rules/{rule_id}/decision",
            post(style::decide_rule),
        )
        .route(
            "/api/notebooks/{notebook_id}/style-reviews",
            get(style_review::list_reviews).post(style_review::create_review),
        )
        .route(
            "/api/notebooks/{notebook_id}/style-reviews/{review_id}",
            get(style_review::get_review),
        )
        .route(
            "/api/notebooks/{notebook_id}/style-reviews/{review_id}/decision",
            post(style_review::decide_review),
        )
}

#[derive(Deserialize)]
struct DepthQuery {
    artifact_id: Option<String>,
    revision_id: Option<String>,
    minutes: Option<i64>,
    mode: Option<String>,
    default_depth: Option<String>,
}

fn query_request(notebook_id: &str, query: &DepthQuery) -> Result<reader::Request> {
    let mut body = serde_json::Map::new();
    if let Some(value) = query.artifact_id.as_ref() {
        body.insert("artifact_id".into(), json!(value));
    }
    if let Some(value) = query.revision_id.as_ref() {
        body.insert("revision_id".into(), json!(value));
    }
    if let Some(value) = query.minutes {
        body.insert("minutes".into(), json!(value));
    }
    if let Some(value) = query.mode.as_ref() {
        body.insert("mode".into(), json!(value));
    }
    if let Some(value) = query.default_depth.as_ref() {
        body.insert("default_depth".into(), json!(value));
    }
    reader::parse_request(notebook_id, &Value::Object(body))
}

/// The read-only preview: what a depth choice changes, which memory entries are
/// used and why, and the request-cost delta — computed but never stored.
async fn context_preview(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let request = reader::parse_request(&notebook_id, &body)?;
    let value = state
        .db_read(move |db| {
            store::notebook(db, &request.notebook_id)?;
            reader::preview(db, &request)
        })
        .await?;
    Ok(Json(value))
}

/// The currently applied plan for one revision (or the notebook-level store if
/// no revision is given).
async fn reading_depth(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Query(query): Query<DepthQuery>,
) -> Result<Json<Value>> {
    let request = query_request(&notebook_id, &query)?;
    let value = state
        .db_read(move |db| {
            store::notebook(db, &request.notebook_id)?;
            reader::current(db, &request)
        })
        .await?;
    Ok(Json(value))
}

/// Apply one direction per concept, or clear all of them with `reset: true`.
/// One transaction stores the direction and its replayable event together.
async fn apply_reading_depth(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let request = reader::parse_request(&notebook_id, &body)?;
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let value = if request.reset {
                reader::reset(&tx, &request.notebook_id)?
            } else {
                reader::apply(&tx, &request)?
            };
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(value))
}

/// Reverse everything: no per-concept direction survives. The event log keeps
/// the act itself, so an undo stays explainable after a restart.
async fn reset_reading_depth(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let value = reader::reset(&tx, &notebook_id)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(value))
}
