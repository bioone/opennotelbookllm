//! T02-B. The egress policy is one decision that every channel leaving the
//! machine has to ask for. The refusal must be a typed error that names the
//! channel, and it must happen before any request exists.
use axum::{
    Router,
    body::Body,
    http::{Request, Response, StatusCode},
    routing::post,
};
use http_body_util::BodyExt;
use open_notebook_core::{AppState, api, egress, providers, store};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tower::ServiceExt;

fn database() -> rusqlite::Connection {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    db
}

#[test]
fn every_channel_refuses_a_remote_destination_with_one_typed_error() {
    let db = database();
    // A LAN address still leaves the device, so the default policy calls it
    // remote. Each channel must say so in the same typed way.
    for channel in egress::Channel::ALL {
        let error = egress::check_egress(&db, channel, "http://192.168.1.20:11434/v1").unwrap_err();
        assert_eq!(error.code, egress::EGRESS_BLOCKED, "{channel:?}");
        assert_eq!(error.status, StatusCode::BAD_REQUEST, "{channel:?}");
        assert!(
            error.message.contains("仅本机"),
            "{channel:?} must explain the policy: {}",
            error.message
        );
    }
}

#[test]
fn loopback_and_the_explicit_allow_pass_for_every_channel() {
    let db = database();
    for base in [
        "http://127.0.0.1:11434/v1",
        "http://localhost:1234/v1",
        "http://[::1]:8080/v1",
    ] {
        for channel in egress::Channel::ALL {
            assert!(
                egress::check_egress(&db, channel, base).is_ok(),
                "{channel:?} must accept {base}"
            );
        }
    }
    egress::set_policy(&db, egress::ALLOW_REMOTE).unwrap();
    for channel in egress::Channel::ALL {
        assert!(
            egress::check_egress(&db, channel, "http://8.8.8.8:1234/v1").is_ok(),
            "{channel:?} must accept an explicit allow"
        );
    }
}

#[test]
fn an_unrecognized_policy_value_is_refused_and_fails_closed() {
    let db = database();
    let error = egress::set_policy(&db, "ALLOW_REMOTE").unwrap_err();
    assert_eq!(error.code, "validation");
    // A value that arrived by another route must never become an implicit
    // allow: anything that is not the exact allow value stays local-only.
    store::set_setting(&db, "audio_egress_policy", "yes").unwrap();
    assert_eq!(egress::policy(&db).unwrap(), egress::LOCAL_ONLY);
    assert!(egress::check_egress(&db, egress::Channel::Chat, "http://8.8.8.8:1234/v1").is_err());
    assert_eq!(egress::set_policy(&db, egress::LOCAL_ONLY).unwrap(), egress::LOCAL_ONLY);
}

async fn http(app: &Router, method: &str, route: &str, value: Value) -> (StatusCode, String) {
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
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

/// The address the operating system would use for an outbound route. A UDP
/// connect only records the peer, so no packet is sent, and the result is not
/// loopback, which is exactly what makes the fixture below count as remote.
fn non_loopback_address() -> String {
    for peer in ["192.0.2.1:9", "198.51.100.1:9", "8.8.8.8:80"] {
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        let Ok(()) = socket.connect(peer) else { continue };
        let address = socket.local_addr().unwrap().ip();
        if !address.is_loopback() {
            return address.to_string();
        }
    }
    panic!("this machine needs a non-loopback address to simulate a remote destination")
}

#[tokio::test]
async fn provider_channels_refuse_a_remote_destination_before_any_request_is_sent() {
    let chat_hits = Arc::new(AtomicUsize::new(0));
    let embed_hits = Arc::new(AtomicUsize::new(0));
    let speech_hits = Arc::new(AtomicUsize::new(0));
    let other_hits = Arc::new(AtomicUsize::new(0));
    let fixture = Router::new()
        .route(
            "/v1/chat/completions",
            post({
                let hits = chat_hits.clone();
                move || {
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        axum::Json(json!({
                            "choices": [{"message": {"role": "assistant", "content": "remote answer"}}],
                            "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/embeddings",
            post({
                let hits = embed_hits.clone();
                move || {
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        axum::Json(json!({"data": [{"index": 0, "embedding": [0.5, 0.25, 0.4]}]}))
                    }
                }
            }),
        )
        .route(
            "/v1/audio/speech",
            post({
                let hits = speech_hits.clone();
                move || {
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        Response::builder()
                            .header("content-type", "audio/mpeg")
                            .body(Body::from(vec![b'I'; 40]))
                            .unwrap()
                    }
                }
            }),
        )
        .fallback({
            let hits = other_hits.clone();
            move || {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::NOT_FOUND, axum::Json(json!({})))
                }
            }
        });
    let listener = tokio::net::TcpListener::bind("0.0.0.0:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move { axum::serve(listener, fixture).await.unwrap() });

    let directory = tempfile::tempdir().unwrap();
    let state = AppState::open(&directory.path().join("core.db"), "x".repeat(40)).unwrap();
    let app = api::router(state.clone());
    let base_url = format!("http://{}:{port}/v1", non_loopback_address());
    let (status, body) = http(
        &app,
        "POST",
        "/api/providers",
        json!({
            "name": "Remote fixture", "kind": "openai", "base_url": base_url,
            "chat_model": "fixture-chat", "embedding_model": "fixture-embed", "is_default": true,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider = providers::snapshot(&state, None).await.unwrap();
    let message = [json!({"role": "user", "content": "核对亲和力"})];

    for (channel, error) in [
        ("chat", providers::chat(&state, &provider, "system", &message).await.unwrap_err()),
        ("embed", providers::embed(&state, &provider, &["正文".to_owned()]).await.unwrap_err()),
        (
            "speech",
            providers::synthesize_speech(&state, &provider, "台词", "alloy").await.unwrap_err(),
        ),
        (
            "transcription",
            providers::transcribe_audio(&state, &provider, &[0u8; 32]).await.unwrap_err(),
        ),
    ] {
        assert_eq!(error.code, egress::EGRESS_BLOCKED, "{channel}");
        assert_eq!(error.status, StatusCode::BAD_REQUEST, "{channel}");
    }
    assert_eq!(
        (chat_hits.load(Ordering::SeqCst), embed_hits.load(Ordering::SeqCst), speech_hits.load(Ordering::SeqCst)),
        (0, 0, 0),
        "a local-only policy must send no request to a remote destination"
    );

    // The same calls must still work, exactly once each, after the allow.
    state
        .db(|db| egress::set_policy(db, egress::ALLOW_REMOTE).map(|_| ()))
        .await
        .unwrap();
    assert_eq!(providers::chat(&state, &provider, "system", &message).await.unwrap().0, "remote answer");
    assert_eq!(providers::embed(&state, &provider, &["正文".to_owned()]).await.unwrap().len(), 1);
    assert_eq!(providers::synthesize_speech(&state, &provider, "台词", "alloy").await.unwrap().len(), 40);
    assert_eq!(
        (chat_hits.load(Ordering::SeqCst), embed_hits.load(Ordering::SeqCst), speech_hits.load(Ordering::SeqCst)),
        (1, 1, 1)
    );
    assert_eq!(other_hits.load(Ordering::SeqCst), 0);
    server.abort();
}
