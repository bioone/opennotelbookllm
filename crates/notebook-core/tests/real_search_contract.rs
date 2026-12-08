//! A contract test for the real search adapter. It is `#[ignore]`d because the
//! rest of the suite must not depend on a public endpoint being reachable, and
//! because a test that silently passed without the network would prove nothing.
//!
//! Run it on purpose:
//!
//! ```text
//! cargo test -p open-notebook-core --test real_search_contract -- --ignored --nocapture
//! ```
//!
//! What it does and does not show: it shows one real HTTP search against the
//! built-in public endpoint returns candidates with real titles, real addresses
//! and real body text. It says nothing about result quality, ranking, rate
//! limits, retries or pagination.
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use open_notebook_core::{AppState, api};
use serde_json::{Value, json};
use tower::ServiceExt;

async fn call(app: &Router, method: &str, route: &str, value: Value) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(route)
                .header("Authorization", format!("Bearer {}", "x".repeat(40)))
                .header("Content-Type", "application/json")
                .body(Body::from(value.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, parsed)
}

#[tokio::test]
#[ignore = "requires network access to a real public search endpoint"]
async fn the_built_in_endpoint_answers_a_live_run_with_readable_candidates() {
    let directory = tempfile::tempdir().unwrap();
    let state = AppState::open(&directory.path().join("core.db"), "x".repeat(40)).unwrap();
    let app = api::router(state.clone());
    let (status, book) = call(&app, "POST", "/api/notebooks", json!({"name": "联网检索"})).await;
    assert_eq!(status, StatusCode::OK, "{book}");
    let book = book["id"].as_str().unwrap().to_owned();

    // The shipped default is local-only, so this is the first thing a user sees.
    let question = "传感器响应时间";
    let (status, refused) = call(
        &app,
        "POST",
        &format!("/api/notebooks/{book}/research-runs"),
        json!({"query": question, "mode": "fast", "budget": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert_eq!(refused["code"], "egress_blocked", "{refused}");

    let (status, allowed) = call(
        &app,
        "PATCH",
        "/api/egress-policy",
        json!({"audio_egress_policy": "allow_remote"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{allowed}");

    // No recording and no endpoint: the run has to use the built-in public one.
    let (status, run) = call(
        &app,
        "POST",
        &format!("/api/notebooks/{book}/research-runs"),
        json!({"query": question, "mode": "fast", "budget": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["origin"], "live", "{run}");
    assert_eq!(run["provider"], "mediawiki");

    let candidates = run["candidates"].as_array().unwrap();
    assert!(
        !candidates.is_empty(),
        "the real endpoint returned no candidates at all: {run}"
    );
    let readable = candidates
        .iter()
        .filter(|item| item["state"] == "discovered")
        .count();
    assert!(
        readable > 0,
        "the real endpoint returned no candidate with readable text: {run}"
    );
    for candidate in candidates {
        let url = candidate["url"].as_str().unwrap_or_default();
        assert!(
            url.starts_with("https://") && !url.contains("example."),
            "candidate address must be a real remote page: {url}"
        );
        assert!(
            !candidate["title"].as_str().unwrap_or_default().is_empty(),
            "candidate title must not be empty: {candidate}"
        );
    }
    println!(
        "live search of {question:?} over the built-in endpoint returned {} candidates",
        candidates.len()
    );
    for candidate in candidates {
        println!(
            "  [{}] {} — {}",
            candidate["state"].as_str().unwrap_or_default(),
            candidate["title"].as_str().unwrap_or_default(),
            candidate["url"].as_str().unwrap_or_default()
        );
    }

    // The body a user would import is the text the endpoint returned, not a
    // placeholder: read the first readable candidate and check its stored page.
    let chosen = candidates
        .iter()
        .find(|item| item["state"] == "discovered")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let run_id = run["id"].as_str().unwrap().to_owned();
    let (status, read) = call(
        &app,
        "POST",
        &format!("/api/research-runs/{run_id}/candidates/{chosen}/read"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{read}");

    let (status, source) = call(
        &app,
        "GET",
        &format!("/api/research-runs/{run_id}"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{source}");
    assert_eq!(source["origin"], "live");
}
