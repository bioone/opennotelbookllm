use crate::{AppState, api};
use axum::{
    Router,
    body::Body,
    http::{Request, Response, StatusCode},
    routing::post,
};
use futures_util::{StreamExt, stream};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::{convert::Infallible, time::Duration};
use tower::ServiceExt;

async fn http(app: &Router, method: &str, path: &str, value: Value) -> (StatusCode, String) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("Authorization", format!("Bearer {}", "x".repeat(40)))
                .header("Content-Type", "application/json")
                .body(Body::from(value.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

#[tokio::test]
async fn deadline_during_a_provider_body_sends_timeout_and_leaves_no_turn() {
    let fixture = Router::new().route("/v1/chat/completions", post(|| async {
        let frame = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ephemeral\"},\"finish_reason\":null}]}\r\n\r\n";
        let body = stream::once(async move { Ok::<_, Infallible>(frame) }).chain(stream::pending());
        Response::builder().header("Content-Type", "text/event-stream").body(Body::from_stream(body)).unwrap()
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, fixture).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let mut state = AppState::open(&dir.path().join("live-chat.db"), "x".repeat(40)).unwrap();
    state.client = reqwest::Client::builder()
        .timeout(Duration::from_millis(500))
        .build()
        .unwrap();
    let app = api::router(state);
    let (_, body) = http(&app, "POST", "/api/notebooks", json!({"name":"Fixture"})).await;
    let book: Value = serde_json::from_str(&body).unwrap();
    let (status, _) = http(&app, "POST", "/api/sources", json!({"notebook_id":book["id"],"kind":"text","title":"Tides","content":"One reading at noon."})).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = http(&app, "POST", "/api/providers", json!({"kind":"openai","name":"Fixture","base_url":format!("http://{address}/v1"),"chat_model":"fixture"})).await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = http(
        &app,
        "POST",
        "/api/sessions",
        json!({"notebook_id":book["id"]}),
    )
    .await;
    let session: Value = serde_json::from_str(&body).unwrap();
    let (status, body) = tokio::time::timeout(
        Duration::from_secs(5),
        http(
            &app,
            "POST",
            "/api/chat/stream",
            json!({"session_id":session["id"],"message":"Test?","mode":"context"}),
        ),
    )
    .await
    .unwrap();
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("\"type\":\"delta\""), "{body}");
    assert!(body.contains("\"code\":\"provider_timeout\""), "{body}");
    assert!(!body.contains("\"type\":\"complete\""), "{body}");
    let (_, history) = http(
        &app,
        "GET",
        &format!("/api/sessions/{}", session["id"].as_str().unwrap()),
        Value::Null,
    )
    .await;
    assert_eq!(
        serde_json::from_str::<Value>(&history).unwrap()["messages"],
        json!([])
    );
    server.abort();
}
