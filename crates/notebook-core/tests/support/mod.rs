//! Shared support for the retrieval tests: an authenticated router client and a
//! local OpenAI-compatible embedding endpoint.
//!
//! Both pieces are deliberately small and fully local. The embedding endpoint
//! speaks the same wire shape a real provider does, so the vector and hybrid
//! paths run end to end without touching the network.
#![allow(dead_code)]

use axum::{
    Json, Router,
    body::Body,
    extract::State,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tower::ServiceExt;

/// The token every test workspace is opened with. The app rejects anything
/// shorter than 32 characters.
pub const TOKEN: &str = "retrieval-arch-test-token-0123456789abcdef";

/// One authenticated request through the real router.
pub async fn call(app: &Router, method: &str, route: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(route)
        .header("Authorization", format!("Bearer {TOKEN}"))
        .header("Content-Type", "application/json")
        .body(Body::from(body.to_string()))
        .expect("a well formed test request");
    let response = app.clone().oneshot(request).await.expect("the router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("the response body is readable")
        .to_bytes();
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, parsed)
}

/// The same call, asserting the local API answered with 200.
pub async fn ok(app: &Router, method: &str, route: &str, body: Value) -> Value {
    let (status, value) = call(app, method, route, body).await;
    assert_eq!(status, StatusCode::OK, "{method} {route} -> {value}");
    value
}

#[derive(Clone)]
struct MockState {
    vector: Arc<Vec<f64>>,
    calls: Arc<AtomicUsize>,
    fail: Arc<AtomicBool>,
}

/// A local `/v1/embeddings` endpoint returning one fixed vector for every input.
///
/// One fixed vector is enough here: only the query is ever embedded, and a test
/// controls the document vectors it inserts itself, so the cosine ranking is
/// decided by the test rather than by the endpoint.
pub struct EmbedMock {
    pub base_url: String,
    state: MockState,
}

impl EmbedMock {
    pub async fn start(vector: Vec<f64>) -> Self {
        let state = MockState {
            vector: Arc::new(vector),
            calls: Arc::new(AtomicUsize::new(0)),
            fail: Arc::new(AtomicBool::new(false)),
        };
        let app = Router::new()
            .route("/v1/embeddings", post(embed))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("an ephemeral local port");
        let port = listener.local_addr().expect("the bound address").port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            state,
        }
    }

    /// Makes the endpoint answer 500, the way a broken local model service does.
    pub fn fail(&self, value: bool) {
        self.state.fail.store(value, Ordering::SeqCst);
    }

    pub fn calls(&self) -> usize {
        self.state.calls.load(Ordering::SeqCst)
    }

    pub fn vector(&self) -> Vec<f64> {
        self.state.vector.as_ref().clone()
    }

    /// The provider body a test posts to `/api/providers`, with the embedding
    /// model the vectors in the workspace were written for.
    pub fn provider(&self, embedding_model: &str) -> Value {
        json!({
            "name": "Local fixture service",
            "kind": "openai",
            "base_url": self.base_url,
            "chat_model": "fixture-chat",
            "embedding_model": embedding_model,
            "is_default": true,
        })
    }
}

async fn embed(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    state.calls.fetch_add(1, Ordering::SeqCst);
    if state.fail.load(Ordering::SeqCst) {
        return (StatusCode::INTERNAL_SERVER_ERROR, "{}").into_response();
    }
    let inputs = body["input"].as_array().cloned().unwrap_or_default();
    let data = inputs
        .iter()
        .enumerate()
        .map(|(index, _)| json!({"index": index, "embedding": state.vector.as_ref()}))
        .collect::<Vec<_>>();
    Json(json!({"data": data})).into_response()
}
